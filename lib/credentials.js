/**
 * 手动授权凭据存储。
 *
 * 为什么要单独存：凭据不能进 `connections-*.json`——那份文件会被导出成 patch 片段、
 * 也会出现在列表/对话的配置回显里。凭据单独放在：
 *
 *   <DSH_HOME>/mcp-hub/credentials-<profile>.json   （目录 0700 / 文件 0600）
 *
 * 支持的两种形态（覆盖绝大多数 MCP 服务的手动授权）：
 *
 *   { kind: 'header', header: 'Authorization', scheme: 'Bearer ', value: 'xxx' }
 *   { kind: 'env',    name: 'API_KEY', value: 'xxx' }
 *
 * 注意：这是「手动授权」。OAuth2 授权码 / PKCE 那种点一下跳浏览器的流程不在本模块，
 * 需要服务端注册 client 与本地回调端口，当前版本不做。
 */
import { chmod, copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { isPlainObject, ManagerError, slug } from './util.js';
import { currentProfileName, dshHome } from './store.js';

export const CREDENTIALS_VERSION = 1;
export const CREDENTIAL_KINDS = ['header', 'env'];
export const MAX_SECRET_LENGTH = 4096;

const HEADER_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** 默认凭据文件路径（按 profile 隔离）。 */
export function defaultCredentialsPath(config = {}) {
  if (typeof config.credentialsPath === 'string' && config.credentialsPath !== '') return config.credentialsPath;
  return join(dshHome(), 'mcp-hub', `credentials-${slug(currentProfileName())}.json`);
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
  const value = typeof raw.value === 'string' ? raw.value.trim().replace(/^["']|["']$/g, '') : '';
  if (value === '') throw new ManagerError('credential-invalid', '凭据值不能为空');
  if (value.length > MAX_SECRET_LENGTH) {
    throw new ManagerError('credential-invalid', `凭据值过长（${value.length} 字符，上限 ${MAX_SECRET_LENGTH}）`);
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

/** 把凭据展开成可以直接合并进 mcp-client config 的片段。 */
export function credentialHeaders(credential) {
  if (!isPlainObject(credential) || credential.kind !== 'header') return undefined;
  const prefix = typeof credential.scheme === 'string' ? credential.scheme : '';
  return { [credential.header]: `${prefix}${credential.value}` };
}

/** 对外展示用视图（不含凭据值）。 */
export function credentialView(credential) {
  if (!isPlainObject(credential)) return { configured: false };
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