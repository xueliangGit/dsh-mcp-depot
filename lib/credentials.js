/**
 * 手动授权凭据存储。
 *
 * 为什么要单独存：凭据不能进 `connections-*.json`——那份文件会被导出成 patch 片段、
 * 也会出现在列表/对话的配置回显里。凭据单独放在：
 *
 *   <DSH_HOME>/mcp-depot/credentials-<profile>.json   （目录 0700 / 文件 0600）
 *
 * 支持的三种形态：
 *
 *   { kind: 'header', header: 'Authorization', scheme: 'Bearer ', value: 'xxx' }
 *   { kind: 'env',    name: 'API_KEY', value: 'xxx' }
 *   { kind: 'oauth',  value: '<access_token>', refreshToken, expiresAt, tokenEndpoint, clientId, ... }
 *
 * 第三种由 lib/oauth.js 的一键授权流程写入；三种在注入时走同一条路径（config.applyCredential）。
 */
import { chmod, copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { isPlainObject, ManagerError, slug } from './util.js';
import { currentProfileName, dshHome, migrateLegacyCredentials } from './store.js';

export const CREDENTIALS_VERSION = 1;
export const CREDENTIAL_KINDS = ['header', 'env', 'oauth'];
export const MAX_SECRET_LENGTH = 4096;

const HEADER_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** 默认凭据文件路径（按 profile 隔离）。 */
export function defaultCredentialsPath(config = {}) {
  if (typeof config.credentialsPath === 'string' && config.credentialsPath !== '') return config.credentialsPath;
  return join(dshHome(), 'mcp-depot', `credentials-${slug(currentProfileName())}.json`);
}

export function emptyCredentials() {
  return { version: CREDENTIALS_VERSION, updatedAt: 0, servers: {} };
}

/**
 * 只保留末 4 位，其余打成圆点。长度很短时全部打码。
 *
 * @param {unknown} value - 原始凭据。
 * @returns {string} 可安全展示的文本。
 */
export function maskSecret(value) {
  const text = typeof value === 'string' ? value : '';
  if (text === '') return '';
  if (text.length <= 8) return '•'.repeat(Math.max(4, text.length));
  return `${'•'.repeat(6)}${text.slice(-4)}`;
}

/**
 * 校验并归一化一条凭据。字段白名单之外的内容一律丢弃。
 *
 * @param {unknown} raw - 用户输入。
 * @returns {{kind: string, header?: string, scheme?: string, name?: string, value: string}}
 */
export function normalizeCredential(raw) {
  if (!isPlainObject(raw)) throw new ManagerError('credential-invalid', '凭据必须是对象');
  const kind = typeof raw.kind === 'string' ? raw.kind : 'header';
  if (!CREDENTIAL_KINDS.includes(kind)) {
    throw new ManagerError('credential-invalid', `不支持的凭据类型 “${kind}”，只能是 ${CREDENTIAL_KINDS.join(' / ')}`);
  }
  const rawValue = typeof raw.value === 'string' ? raw.value : typeof raw.accessToken === 'string' ? raw.accessToken : '';
  const value = rawValue.trim().replace(/^["']|["']$/g, '');
  if (value === '') throw new ManagerError('credential-invalid', '凭据值不能为空');
  if (value.length > MAX_SECRET_LENGTH) {
    throw new ManagerError('credential-invalid', `凭据值过长（${value.length} 字符，上限 ${MAX_SECRET_LENGTH}）`);
  }
  if (kind === 'oauth') {
    const expiresAt = Number(raw.expiresAt);
    return {
      kind,
      value,
      tokenType: typeof raw.tokenType === 'string' && raw.tokenType !== '' ? raw.tokenType : 'Bearer',
      refreshToken: textOrUndefined(raw.refreshToken),
      expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : undefined,
      tokenEndpoint: urlOrUndefined(raw.tokenEndpoint),
      clientId: textOrUndefined(raw.clientId),
      clientSecret: textOrUndefined(raw.clientSecret),
      authMethod: textOrUndefined(raw.authMethod),
      issuer: textOrUndefined(raw.issuer),
      scope: textOrUndefined(raw.scope),
      resource: textOrUndefined(raw.resource),
    };
  }
  if (kind === 'header') {
    const header = typeof raw.header === 'string' && raw.header.trim() !== '' ? raw.header.trim() : 'Authorization';
    if (!HEADER_NAME.test(header)) {
      throw new ManagerError('credential-invalid', `请求头名 “${header}” 不合法（只能是字母、数字、连字符）`);
    }
    const scheme = typeof raw.scheme === 'string' ? raw.scheme : '';
    if (scheme.length > 32) throw new ManagerError('credential-invalid', '认证方案前缀过长（上限 32 字符）');
    return { kind, header, scheme, value };
  }
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!ENV_NAME.test(name)) {
    throw new ManagerError('credential-invalid', `环境变量名 “${name}” 不合法（字母开头，只能含字母数字下划线）`);
  }
  return { kind, name, value };
}

function textOrUndefined(value) {
  return typeof value === 'string' && value !== '' ? value.slice(0, MAX_SECRET_LENGTH) : undefined;
}

function urlOrUndefined(value) {
  if (typeof value !== 'string' || value === '') return undefined;
  try {
    new URL(value);
    return value;
  } catch {
    return undefined;
  }
}

/** 把凭据展开成可以直接合并进 mcp-client config 的片段。 */
export function credentialHeaders(credential) {
  if (!isPlainObject(credential) || typeof credential.value !== 'string' || credential.value === '') return undefined;
  if (credential.kind === 'oauth') {
    const type = typeof credential.tokenType === 'string' && credential.tokenType !== '' ? credential.tokenType : 'Bearer';
    return { Authorization: `${type} ${credential.value}` };
  }
  if (credential.kind !== 'header') return undefined;
  const prefix = typeof credential.scheme === 'string' ? credential.scheme : '';
  return { [credential.header]: `${prefix}${credential.value}` };
}

/** 提前续期窗口：离到期不足 5 分钟就算「快过期」，后台开始续期。 */
export const REFRESH_LEAD_MS = 5 * 60 * 1000;

/**
 * 凭据新鲜度（纯函数）：续期调度与 UI 共用同一套判定。
 *
 * state:
 *   none      还没有保存凭据；
 *   static    header/env 凭据，没有过期概念；
 *   fresh     OAuth 且离到期还早（服务端没给 expires_in 时也按 fresh 处理）；
 *   expiring  已进入提前续期窗口；
 *   expired   已过期。
 *
 * `refreshable` 表示能否自动续期（OAuth + 有 refresh_token）。
 *
 * @param {object|undefined} credential - 凭据对象。
 * @param {object} [options]
 * @param {number} [options.leadMs] - 提前续期窗口（默认 0：只看是否已过期）。
 * @param {number} [options.now] - 当前时间戳（便于测试）。
 * @returns {{state: string, expiresAt?: number, expiresInMs?: number, refreshable?: boolean}}
 */
export function credentialFreshness(credential, options = {}) {
  const { leadMs = 0, now = Date.now() } = options;
  if (!isPlainObject(credential)) return { state: 'none' };
  if (credential.kind !== 'oauth') return { state: 'static' };
  const refreshable = typeof credential.refreshToken === 'string' && credential.refreshToken !== '';
  const expiresAt = Number(credential.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return { state: 'fresh', refreshable };
  const expiresInMs = expiresAt - now;
  const state = expiresInMs <= 0 ? 'expired' : expiresInMs <= leadMs ? 'expiring' : 'fresh';
  return { state, expiresAt, expiresInMs, refreshable };
}

/** 对外展示用视图（不含凭据值）。 */
export function credentialView(credential) {
  if (!isPlainObject(credential)) return { configured: false };
  if (credential.kind === 'oauth') {
    return {
      configured: true,
      kind: 'oauth',
      masked: maskSecret(credential.value),
      expiresAt: credential.expiresAt ?? 0,
      scope: credential.scope,
      issuer: credential.issuer,
      refreshable: typeof credential.refreshToken === 'string' && credential.refreshToken !== '',
      updatedAt: credential.updatedAt ?? 0,
    };
  }
  return {
    configured: true,
    kind: credential.kind,
    header: credential.header,
    scheme: credential.scheme,
    name: credential.name,
    masked: maskSecret(credential.value),
    updatedAt: credential.updatedAt ?? 0,
  };
}

function readShape(data, path) {
  if (!isPlainObject(data)) throw new ManagerError('credentials-invalid', `凭据文件 ${path} 不是 JSON 对象`);
  const servers = data.servers;
  if (servers !== undefined && !isPlainObject(servers)) {
    throw new ManagerError('credentials-invalid', `凭据文件 ${path} 的 servers 字段必须是对象`);
  }
  return servers ?? {};
}

/**
 * 凭据存储。语义与 ConnectionStore 一致：0600、原子写、覆盖前留 .bak、损坏不覆盖原文件。
 */
export class CredentialStore {
  /**
   * @param {object} options
   * @param {string} options.path - 凭据文件路径。
   * @param {object} [options.logger] - 日志器。
   */
  constructor({ path, logger }) {
    this.path = path;
    this.logger = logger;
    this.data = emptyCredentials();
    this.loadError = undefined;
    this.mutating = Promise.resolve();
  }

  async load() {
    this.loadError = undefined;
    await migrateLegacyCredentials(this.path);
    let text;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.data = emptyCredentials();
        return this.data;
      }
      this.loadError = new ManagerError('credentials-read-failed', `无法读取凭据文件：${error?.message ?? error}`);
      this.data = emptyCredentials();
      return this.data;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      // 损坏时不覆盖：保留原文件供人工修复，只在内存里用空视图
      this.loadError = new ManagerError('credentials-invalid', `凭据文件不是合法 JSON：${error?.message ?? error}`);
      this.data = emptyCredentials();
      return this.data;
    }
    const servers = readShape(parsed, this.path);
    const next = emptyCredentials();
    for (const [serverName, raw] of Object.entries(servers)) {
      try {
        const credential = normalizeCredential(raw);
        next.servers[serverName] = {
          ...credential,
          createdAt: Number.isFinite(raw?.createdAt) ? raw.createdAt : 0,
          updatedAt: Number.isFinite(raw?.updatedAt) ? raw.updatedAt : 0,
        };
      } catch (error) {
        this.logger?.warn?.(`[mcp-hub] 凭据 ${serverName} 无效，已忽略：${error.message ?? error}`);
      }
    }
    this.data = next;
    return this.data;
  }

  has(serverName) {
    return isPlainObject(this.data.servers[serverName]);
  }

  /** 取原始凭据（含明文，仅用于注入 loader config，不要吐给 UI）。 */
  get(serverName) {
    return this.data.servers[serverName];
  }

  /** 取展示视图（不含明文）。 */
  view(serverName) {
    return credentialView(this.data.servers[serverName]);
  }

  list() {
    const out = {};
    for (const serverName of Object.keys(this.data.servers)) out[serverName] = credentialView(this.data.servers[serverName]);
    return out;
  }

  async set(serverName, input) {
    const credential = normalizeCredential(input);
    return this.mutate((draft) => {
      const previous = draft.servers[serverName];
      draft.servers[serverName] = {
        ...credential,
        createdAt: previous?.createdAt ?? Date.now(),
        updatedAt: Date.now(),
      };
      return credentialView(draft.servers[serverName]);
    });
  }

  /**
   * 局部更新已有凭据（OAuth 续期时只改 token 字段，保留 client 信息与创建时间）。
   *
   * @param {string} serverName - 服务名。
   * @param {object} partial - 要覆盖的字段。
   * @returns {Promise<object>} 展示视图。
   */
  async patch(serverName, partial) {
    const previous = this.data.servers[serverName];
    if (!isPlainObject(previous)) throw new ManagerError('credential-missing', `服务 “${serverName}” 还没有保存凭据`);
    const credential = normalizeCredential({ ...previous, ...partial });
    return this.mutate((draft) => {
      draft.servers[serverName] = {
        ...credential,
        createdAt: previous.createdAt ?? Date.now(),
        updatedAt: Date.now(),
      };
      return credentialView(draft.servers[serverName]);
    });
  }

  async clear(serverName) {
    return this.mutate((draft) => {
      if (!isPlainObject(draft.servers[serverName])) return { removed: false };
      delete draft.servers[serverName];
      return { removed: true };
    });
  }

  async mutate(fn) {
    const run = this.mutating.then(async () => {
      const draft = JSON.parse(JSON.stringify(this.data));
      const result = await fn(draft);
      draft.version = CREDENTIALS_VERSION;
      draft.updatedAt = Date.now();
      this.data = draft;
      await this.save();
      return result;
    });
    this.mutating = run.catch(() => {});
    return run;
  }

  async save() {
    const dir = dirname(this.path);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700).catch(() => {});
    const body = `${JSON.stringify(this.data, null, 2)}\n`;
    const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, body, { mode: 0o600 });
    try {
      await copyFile(this.path, `${this.path}.bak`);
    } catch {
      /* 首次写入没有旧文件 */
    }
    await rename(tmp, this.path);
    await chmod(this.path, 0o600).catch(() => {});
    return this.path;
  }

  async destroy() {
    try {
      await chmod(`${this.path}.bak`, 0o600);
    } catch {
      /* ignore */
    }
  }

  get fileName() {
    return basename(this.path);
  }
}
