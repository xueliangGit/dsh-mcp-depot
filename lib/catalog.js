/**
 * 自助 MCP 市场：从远程目录（registry）拉取可安装的服务条目。
 *
 * 设计要点：
 *   - **目录是纯数据**：只认 `https://`/`http://` 的 JSON，结构兼容两代格式
 *     （`{connectors:[]}` / `{items:[]}` / 顶层数组），因此用户把自己的目录挂在
 *     GitHub raw、jsDelivr、内网静态服务上都能直接用。
 *   - **失败不致命**：某个源拉不通只记在 `sources[].error` 上，其它源照常返回；
 *     上次成功的结果留在本地缓存里，离线也能看到列表。
 *   - **不信任远程内容**：所有字段都做长度收敛与协议白名单校验（serverName 必须
 *     匹配 `[A-Za-z0-9_-]{1,32}`、transport 必须是 mcp-client 支持的两者之一），
 *     落成条目之前还要再走一遍 `normalizeRecord`。
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { dshHome } from './store.js';
import { DEFAULT_REGISTRY_URLS } from './registry-defaults.js';
import { TRANSPORTS } from './config.js';
import { ManagerError, isPlainObject, SERVER_NAME, truncate } from './util.js';

export const CATALOG_VERSION = 1;
const FETCH_TIMEOUT_MS = 20_000;
const ENTRY_LIMIT = 800;
const TEXT_LIMIT = 400;
const DESC_LIMIT = 2000;
const TAG_LIMIT = 12;
const TAG_LENGTH = 24;
const PROMPT_VARIABLE_LIMIT = 12;

/** 缓存路径（离线兜底用）。 */
export function defaultCatalogPath(config = {}) {
  if (typeof config.catalogPath === 'string' && config.catalogPath !== '') return config.catalogPath;
  return join(dshHome(), 'mcp-hub', 'catalog-cache.json');
}

function clamp(text, limit = TEXT_LIMIT) {
  if (typeof text !== 'string') return undefined;
  const value = text.trim();
  if (value === '') return undefined;
  return value.length > limit ? value.slice(0, limit) : value;
}

function clampUrl(raw) {
  const url = clamp(raw, 2000);
  if (url === undefined) return undefined;
  return /^https?:\/\//i.test(url) ? url : undefined;
}

/** 目录项里只保留 http(s) 的图标地址（避免 file:// / data: 之类）。 */
function iconOf(raw) {
  const icon = clampUrl(raw);
  return icon;
}

function tagsOf(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，\s]+/) : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const tag = clamp(item, TAG_LENGTH);
    if (tag === undefined) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= TAG_LIMIT) break;
  }
  return out;
}

/** 目录里的 `servers[]` 描述：只保留 mcp-client 认识的字段。 */
function normalizeServerDescriptor(raw) {
  if (!isPlainObject(raw)) return undefined;
  const serverKey = clamp(raw.serverKey, 64);
  const serverName = clamp(raw.serverName, 32);
  const url = clampUrl(raw.url);
  const command = clamp(raw.command, 512);
  let transport = clamp(raw.transport, 32)?.toLowerCase();
  if (transport === 'http') transport = 'streamable-http';
  if (transport === undefined) transport = url !== undefined ? 'streamable-http' : 'stdio';
  if (!TRANSPORTS.includes(transport)) return undefined;
  if (transport === 'streamable-http' && url === undefined) return undefined;
  if (transport === 'stdio' && command === undefined) return undefined;
  const headers = {};
  if (isPlainObject(raw.headers)) {
    for (const [key, value] of Object.entries(raw.headers)) {
      const header = clamp(key, 80);
      const content = clamp(value, 2000);
      if (header === undefined || content === undefined) continue;
      headers[header] = content;
    }
  }
  const args = Array.isArray(raw.args) ? raw.args.map((item) => clamp(item, 500)).filter((item) => item !== undefined) : undefined;
  return {
    ...(serverKey !== undefined ? { serverKey } : {}),
    ...(serverName !== undefined ? { serverName } : {}),
    transport,
    ...(url !== undefined ? { url } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined && args.length > 0 ? { args } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
  };
}

/** 安装时需要用户补的变量（例如 `${QCC_TOKEN}`）。 */
function promptVariablesOf(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const key = clamp(item.key, 60);
    if (key === undefined) continue;
    out.push({
      key,
      label: clamp(item.label, 80) ?? key,
      ...(clamp(item.placeholder, 120) !== undefined ? { placeholder: clamp(item.placeholder, 120) } : {}),
      ...(clamp(item.default, 200) !== undefined ? { default: clamp(item.default, 200) } : {}),
      ...(typeof item.required === 'boolean' ? { required: item.required } : {}),
      ...(typeof item.secret === 'boolean' ? { secret: item.secret } : {}),
    });
    if (out.length >= PROMPT_VARIABLE_LIMIT) break;
  }
  return out;
}

/**
 * 把一个目录项收敛成内部结构。
 *
 * @param {unknown} raw 目录里的原始条目
 * @param {string} [sourceId] 来自哪个源（源 url 的稳定 id）
 */
export function normalizeCatalogEntry(raw, sourceId) {
  if (!isPlainObject(raw)) return undefined;
  const id = clamp(raw.id ?? raw.name ?? raw.serverKey, 96);
  if (id === undefined) return undefined;
  const servers = (Array.isArray(raw.servers) ? raw.servers : [])
    .map((item) => normalizeServerDescriptor(item))
    .filter((item) => item !== undefined);
  if (servers.length === 0) return undefined;
  // serverName 必须合法，否则装不进去；一个都不合法就整条丢弃。
  const usable = servers.filter((item) => item.serverName === undefined || SERVER_NAME.test(item.serverName));
  if (usable.length === 0) return undefined;
  const auth = isPlainObject(raw.auth)
    ? {
        ...(clamp(raw.auth.mode, 32) !== undefined ? { mode: clamp(raw.auth.mode, 32) } : {}),
        ...(clamp(raw.auth.issuer, 500) !== undefined ? { issuer: clamp(raw.auth.issuer, 500) } : {}),
        ...(clamp(raw.auth.scope, 200) !== undefined ? { scope: clamp(raw.auth.scope, 200) } : {}),
        ...(clamp(raw.auth.clientName, 120) !== undefined ? { clientName: clamp(raw.auth.clientName, 120) } : {}),
      }
    : undefined;
  return {
    id,
    name: clamp(raw.name, 80) ?? id,
    ...(clamp(raw.vendor, 60) !== undefined ? { vendor: clamp(raw.vendor, 60) } : {}),
    ...(iconOf(raw.icon) !== undefined ? { icon: iconOf(raw.icon) } : {}),
    ...(clamp(raw.category, 40) !== undefined ? { category: clamp(raw.category, 40) } : {}),
    ...(clamp(raw.summary, TEXT_LIMIT) !== undefined ? { summary: clamp(raw.summary, TEXT_LIMIT) } : {}),
    ...(clamp(raw.description, DESC_LIMIT) !== undefined ? { description: clamp(raw.description, DESC_LIMIT) } : {}),
    ...(tagsOf(raw.tags).length > 0 ? { tags: tagsOf(raw.tags) } : {}),
    ...(typeof raw.published === 'boolean' ? { published: raw.published } : {}),
    ...(typeof raw.featured === 'boolean' ? { featured: raw.featured } : {}),
    ...(clampUrl(raw.homepage) !== undefined ? { homepage: clampUrl(raw.homepage) } : {}),
    ...(promptVariablesOf(raw.promptVariables).length > 0 ? { promptVariables: promptVariablesOf(raw.promptVariables) } : {}),
    ...(auth !== undefined ? { auth } : {}),
    servers: usable,
    ...(sourceId !== undefined ? { sourceId } : {}),
  };
}

/** 从任意形态的目录 JSON 里取出条目数组。 */
export function extractEntries(payload) {
  if (Array.isArray(payload)) return payload;
  if (!isPlainObject(payload)) return [];
  for (const key of ['connectors', 'items', 'servers', 'entries', 'data']) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  return [];
}

function registryIdFromUrl(url) {
  const clean = String(url).replace(/^https?:\/\//i, '');
  return truncate(clean.replace(/[^A-Za-z0-9._-]+/g, '-'), 64);
}

/** 合并「默认源 + 用户自定义源」，后者同名/同 url 时覆盖前者。 */
export function resolveRegistries({ config = {}, ui = {} } = {}) {
  const configured = Array.isArray(config.registryUrls) && config.registryUrls.length > 0
    ? config.registryUrls.map((item) => (typeof item === 'string' ? { url: item } : item))
    : DEFAULT_REGISTRY_URLS;
  const custom = Array.isArray(ui.registries) ? ui.registries : [];
  const merged = [];
  const seen = new Set();
  for (const item of [...configured, ...custom]) {
    const url = typeof item === 'string' ? item : item?.url;
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) continue;
    if (seen.has(url)) continue;
    seen.add(url);
    const enabled = isPlainObject(item) && typeof item.enabled === 'boolean' ? item.enabled : true;
    if (!enabled) continue;
    merged.push({
      id: (isPlainObject(item) && typeof item.id === 'string' && item.id !== '') ? item.id : registryIdFromUrl(url),
      url,
      ...(isPlainObject(item) && typeof item.label === 'string' && item.label !== '' ? { label: item.label } : {}),
      custom: custom.some((entry) => entry?.url === url),
    });
  }
  return merged;
}

/**
 * 市场目录客户端。
 *
 * @param {object} options
 * @param {object} [options.config] 插件配置（registryUrls / catalogPath）
 * @param {object} [options.prefs] PrefsStore 实例（读取 ui.registries）
 * @param {object} [options.logger]
 */
export function createCatalog({ config = {}, prefs, logger } = {}) {
  const cachePath = defaultCatalogPath(config);
  let cache; // { version, sources: { [url]: { fetchedAt, entries } } }
  let cacheLoaded = false;

  async function loadCache() {
    if (cacheLoaded) return cache;
    cacheLoaded = true;
    try {
      const text = await readFile(cachePath, 'utf8');
      const parsed = JSON.parse(text);
      if (isPlainObject(parsed) && isPlainObject(parsed.sources)) {
        cache = { version: CATALOG_VERSION, sources: parsed.sources };
      }
    } catch {
      /* 首次运行 / 缓存损坏都按空处理 */
    }
    return cache;
  }

  async function saveCache(next) {
    cache = next;
    const dir = dirname(cachePath);
    await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
    const body = `${JSON.stringify(next, null, 2)}\n`;
    const temp = join(dir, `.catalog.${randomBytes(6).toString('hex')}.tmp`);
    await writeFile(temp, body, { mode: 0o600 });
    await rename(temp, cachePath);
    await chmod(cachePath, 0o600).catch(() => {});
  }

  async function fetchRegistry(registry) {
    const response = await fetch(registry.url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new ManagerError('catalog-http', `目录返回 ${response.status} ${response.statusText}`);
    }
    const payload = await response.json();
    return extractEntries(payload)
      .map((item) => normalizeCatalogEntry(item, registry.id))
      .filter((item) => item !== undefined)
      .filter((item) => item.published !== false);
  }

  const catalog = {
    get cachePath() {
      return cachePath;
    },

    /** 当前生效的目录源列表。 */
    sources() {
      const ui = prefs?.snapshot?.().ui ?? {};
      return resolveRegistries({ config, ui });
    },

    /**
     * 已安装服务 → 目录条目（用于市场视图里显示「已安装」）。
     *
     * 只看 prefs 里的 `market` 标记会留下幽灵：在清单里把服务删掉以后，
     * 那条标记还在，市场页会一直显示「已安装」。所以调用方应把「现在还活着的
     * serverName」传进来（`live`），对不上的标记直接当残留忽略。
     *
     * @param {object} [options]
     * @param {Set<string>} [options.live] 现存服务的 serverName 集合；不传则不做这层校验。
     */
    async installed(options = {}) {
      const live = options.live instanceof Set ? options.live : undefined;
      const ui = prefs?.snapshot?.().ui ?? {};
      const registries = resolveRegistries({ config, ui });
      const byId = new Map(registries.map((item) => [item.id, item]));
      const snapshot = prefs?.snapshot?.() ?? { servers: {} };
      const out = new Map();
      for (const [serverName, prefsEntry] of Object.entries(snapshot.servers ?? {})) {
        const market = prefsEntry?.market;
        if (!isPlainObject(market) || typeof market.id !== 'string') continue;
        if (live !== undefined && !live.has(serverName)) continue;
        out.set(market.id, {
          catalogId: market.id,
          serverName,
          sourceId: market.sourceId,
          sourceLabel: byId.get(market.sourceId)?.label ?? market.sourceId,
          installedAt: market.installedAt,
        });
      }
      return out;
    },

    /**
     * 拉取全部目录。
     *
     * @param {object} [options]
     * @param {boolean} [options.refresh] 忽略缓存强制重拉
     * @returns {Promise<{entries:object[], sources:object[], fromCache:boolean}>}
     */
    async list({ refresh = false } = {}) {
      const registries = catalog.sources();
      const cached = await loadCache();
      const nextSources = { ...(cached?.sources ?? {}) };
      const sources = [];
      const entries = [];
      const seen = new Set();

      for (const registry of registries) {
        const previous = nextSources[registry.url];
        const entry = {
          id: registry.id,
          url: registry.url,
          ...(registry.label !== undefined ? { label: registry.label } : {}),
          custom: registry.custom === true,
        };
        let list;
        let fromCache = false;
        if (!refresh) {
          if (Array.isArray(previous?.entries)) {
            list = previous.entries;
            fromCache = true;
          }
        }
        if (list === undefined) {
          try {
            list = await fetchRegistry(registry);
            nextSources[registry.url] = { fetchedAt: Date.now(), entries: list };
          } catch (error) {
            logger?.warn?.(`[mcp-hub] 目录源 ${registry.url} 拉取失败：${error.message}`);
            if (Array.isArray(previous?.entries)) {
              list = previous.entries;
              fromCache = true;
              entry.error = error.message;
            } else {
              entry.error = error.message;
              entry.count = 0;
              entry.fetchedAt = previous?.fetchedAt;
              sources.push(entry);
              continue;
            }
          }
        }
        entry.count = list.length;
        entry.fetchedAt = nextSources[registry.url]?.fetchedAt;
        if (fromCache) entry.fromCache = true;
        sources.push(entry);
        for (const item of list) {
          if (seen.has(`${item.sourceId}:${item.id}`)) continue;
          seen.add(`${item.sourceId}:${item.id}`);
          entries.push(item);
          if (entries.length >= ENTRY_LIMIT) break;
        }
      }

      try {
        await saveCache({ version: CATALOG_VERSION, sources: nextSources });
      } catch (error) {
        logger?.warn?.(`[mcp-hub] 目录缓存写入失败：${error.message}`);
      }

      return {
        entries,
        sources,
        fromCache: sources.some((item) => item.fromCache === true),
      };
    },

    /** 按 `sourceId:id` 或裸 id 查一个目录条目（走缓存，不联网）。 */
    async find(id) {
      const { entries } = await catalog.list();
      return entries.find((item) => `${item.sourceId}:${item.id}` === id) ?? entries.find((item) => item.id === id);
    },
  };

  return catalog;
}