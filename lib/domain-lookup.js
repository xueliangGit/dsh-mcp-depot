/**
 * 域名归属查询：这个域名属于哪家公司 / 哪个服务商。
 *
 * 插件不内置任何产品表，靠公开的注册局数据回答「这个域名是谁的」，
 * 从而给服务自动打上「厂商」标签、按厂商归组。
 *
 * 三个数据源互补，缺一不可：
 *
 *   1. **RDAP** —— 官方协议，返回 JSON。直连**注册局**（`.com` → `rdap.verisign.com`），
 *      不用 `rdap.org` 这类聚合站：聚合站对非浏览器 UA 会返回 Cloudflare 403。
 *      常见 TLD 的注册局地址内置在 `RDAP_BASES` 里，其余按 IANA bootstrap 现取。
 *      gTLD 多半只披露**注册商**；`.cn` 等 ccTLD 不在 bootstrap 里，只能走 WHOIS。
 *   2. **WHOIS**（43 端口，`.cn` 走 `whois.cnnic.cn`）—— ccTLD 唯一可靠来源。
 *      CNNIC 会给出**持有者**（如「畅捷通信息技术股份有限公司」）。
 *   3. **TLS 证书** —— 服务端证书的 `O=` 字段就是运营主体，对 gTLD 特别准
 *      （`O=Microsoft Corporation`），但要求目标域名当前可达（由 probe 模块使用）。
 *
 * 隐私保护是常态：gTLD 的持有者普遍 `REDACTED FOR PRIVACY`，此时 `owner` 为空、
 * 只剩 `registrar`。两者**分开返回**，不互相顶替——`microsoft.com` 的 registrar 是
 * MarkMonitor，如果拿它当持有者，一堆大公司都会被标成「MarkMonitor」。
 * gTLD 想要真实运营主体，用 TLS 证书的 `O=` 字段补（由 probe 模块在生产中使用）。
 *
 * 所有解析函数都是纯函数，便于测试；网络访问只在 `createDomainLookup` 里。
 */

import { isPlainObject } from './util.js';

/** 隐私保护 / 占位文本：这些不算「查到了」。 */
const REDACTED =
  /redacted|privacy|not disclosed|withheld|gdpr|data ?protected|dnstination|whois ?guard|whois ?privacy|domains by proxy|identity protect/i;

/** 泛称（不是公司名）：`Domain Administrator` 这类填了等于没填。 */
const GENERIC_OWNER = /^(domain\s+)?(administrator|admin|owner|registrant|contact|hostmaster)$/i;

/** 不透明占位（隐私服务的随机串，如 `f7b9…-DONUTS`）：不是公司名。 */
const OPAQUE_OWNER = /^[0-9a-f]{12,}([-_ ].*)?$/i;

/** 公司名后缀：用于把「XX Co., Ltd.」洗成「XX」这种短名。 */
const COMPANY_SUFFIX = /\s*(,?\s*(co|company|inc|ltd|llc|llp|limited|corp|corporation|gmbh|s\.?a\.?s?|b\.?v\.?|pte|pty|holdings?|group)\.?\s*)+$/i;

/** 单次查询超时（毫秒）。 */
const QUERY_TIMEOUT_MS = 8000;

/** IANA bootstrap 比较慢（实测 10s 量级），单独给一个更宽的超时。 */
const BOOTSTRAP_TIMEOUT_MS = 20000;

/**
 * 常见 TLD 的注册局 RDAP 入口。
 *
 * 这不含任何产品信息，只是「哪个 TLD 归哪个注册局管」的基础设施常量，
 * 和下面的 `WHOIS_SERVERS` 同性质。没有列到的 TLD 会去 IANA bootstrap 查。
 */
const RDAP_BASES = Object.freeze({
  com: 'https://rdap.verisign.com/com/v1/',
  net: 'https://rdap.verisign.com/net/v1/',
  org: 'https://rdap.publicinterestregistry.org/rdap/',
  io: 'https://rdap.identitydigital.services/rdap/',
  ai: 'https://rdap.identitydigital.services/rdap/',
  info: 'https://rdap.identitydigital.services/rdap/',
  app: 'https://pubapi.registry.google/rdap/',
  dev: 'https://pubapi.registry.google/rdap/',
  xyz: 'https://rdap.centralnic.com/xyz/',
});

/** IANA 的 RDAP bootstrap（TLD → 注册局地址）。 */
const BOOTSTRAP_URL = 'https://data.iana.org/rdap/dns.json';

/** 域名 → 归属名的缓存上限。 */
const CACHE_LIMIT = 256;

/**
 * 清洗实体名：去掉隐私占位与公司后缀，得到可读的公司名。
 *
 * @param {unknown} raw - 原始实体名。
 * @returns {string} 清洗后的名字；不可用时返回空字符串。
 */
export function ownerFromEntityName(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim().replace(/\s+/g, ' ');
  if (text === '') return '';
  if (REDACTED.test(text)) return '';
  // 「Alibaba Cloud Computing (Beijing) Co., Ltd.」→「Alibaba Cloud Computing」
  // 括号可能在中间（地名/分支），也可能用全角括号，所以两种都去掉。
  text = text
    .replace(/\s*\([^)]*\)/g, ' ')
    .replace(/\s*（[^）]*）/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  text = text.replace(COMPANY_SUFFIX, '').trim();
  text = text.replace(/[,.，、\s]+$/, '').trim();
  if (text === '' || REDACTED.test(text) || GENERIC_OWNER.test(text) || OPAQUE_OWNER.test(text)) return '';
  return text;
}

/**
 * 从 TLS 证书 subject 里取运营主体。
 *
 * 证书的 `O=` 才是运营主体，但不少站点把 `O` / `CN` 填成域名本身
 * （`O=github.com`、`O=*.chanjet.com`）——那不是公司名，要排除。
 *
 * @param {object} subject - 证书 subject（`{ O, CN, ... }`）。
 * @returns {string} 公司名；不可用返回空字符串。
 */
export function ownerFromCertSubject(subject) {
  if (!isPlainObject(subject)) return '';
  const org = typeof subject.O === 'string' ? subject.O.trim() : '';
  const cn = typeof subject.CN === 'string' ? subject.CN.trim() : '';
  for (const raw of [org, cn]) {
    if (raw === '') continue;
    // 通配符证书：O 写的是 *.example.com
    if (raw.startsWith('*.')) continue;
    // 填的是域名本身（而不是公司名）：含点且没有空格
    if (raw.includes('.') && !raw.includes(' ')) continue;
    const name = ownerFromEntityName(raw);
    if (name !== '') return name;
  }
  return '';
}

/**
 * 从 RDAP 响应里取归属信息。
 *
 * 只把 **registrant** 当作「域名归谁」，registrant 被隐私保护时 `owner` 留空。
 * 绝不拿 registrar 顶替 owner：`microsoft.com` / `github.com` 的 registrant 都是
 * 隐藏的，registrar 却是 MarkMonitor——拿它当持有者会把一堆大公司全标成
 * 「MarkMonitor」，比不标更糟。registrar 单独返回，用来回答「这域名挂在哪家服务商」。
 *
 * @param {object|null} payload - RDAP JSON。
 * @returns {{owner: string, registrar: string}} 取不到的字段为空字符串。
 */
export function parseRdapEntities(payload) {
  const entities = Array.isArray(payload?.entities) ? payload.entities : [];
  let owner = '';
  let registrar = '';
  for (const entity of entities) {
    const roles = Array.isArray(entity?.roles) ? entity.roles : [];
    const name = entityName(entity);
    if (name === '') continue;
    if (roles.includes('registrant') && owner === '') owner = name;
    if (roles.includes('registrar') && registrar === '') registrar = name;
  }
  return { owner, registrar };
}

/** 取出实体的 fn / org 字段。 */
function entityName(entity) {
  const vcard = Array.isArray(entity?.vcardArray) ? entity.vcardArray[1] : undefined;
  if (Array.isArray(vcard)) {
    for (const item of vcard) {
      if (!Array.isArray(item) || item.length < 4) continue;
      const key = String(item[0]).toLowerCase();
      if (key !== 'fn' && key !== 'org') continue;
      const name = ownerFromEntityName(item[3]);
      if (name !== '') return name;
    }
  }
  // 有些实现把名字放在 handle / name 字段上
  return ownerFromEntityName(entity?.name ?? entity?.handle);
}

/**
 * 从 WHOIS 纯文本里取归属信息。
 *
 * 认这些字段：`Registrant Organization` / `Registrant` / `orgname` / `organization`，
 * 注册商认 `Registrar` / `Sponsoring Registrar`。持有者语义同 RDAP：
 * 拿不到就是空字符串，不拿注册商顶替。
 *
 * @param {string} text - WHOIS 响应文本。
 * @returns {{owner: string, registrar: string}} 取不到的字段为空字符串。
 */
export function parseWhoisText(text) {
  if (typeof text !== 'string' || text.trim() === '') return { owner: '', registrar: '' };
  const lines = text.split(/\r?\n/);
  const fields = { registrant: '', registrar: '' };
  for (const line of lines) {
    const match = /^\s*([A-Za-z][A-Za-z ._-]{2,40}?)\s*:\s*(.+?)\s*$/.exec(line);
    if (match === null) continue;
    const key = match[1].trim().toLowerCase();
    const value = match[2].trim();
    if (value === '' || REDACTED.test(value)) continue;
    if (
      key === 'registrant organization' ||
      key === 'registrant org' ||
      key === 'organisation' ||
      key === 'registrant' ||
      key === 'orgname' ||
      key === 'organization' ||
      key === 'org-name' ||
      key === 'organisation name'
    ) {
      if (fields.registrant === '') fields.registrant = value;
    } else if (key === 'registrar' || key === 'sponsoring registrar') {
      if (fields.registrar === '') fields.registrar = value;
    }
  }
  return {
    owner: ownerFromEntityName(fields.registrant),
    registrar: ownerFromEntityName(fields.registrar),
  };
}

/**
 * WHOIS 服务器：只列 **RDAP 覆盖不到的 ccTLD**。
 *
 * gTLD（`.com` / `.net` / `.org`…）有 RDAP，且 WHOIS 同样把持有者 redact 掉，
 * 多跑一遍只是白白多等一次 43 端口握手——所以这里不列它们。
 */
const WHOIS_SERVERS = Object.freeze({
  cn: 'whois.cnnic.cn',
  io: 'whois.nic.io',
  co: 'whois.nic.co',
  me: 'whois.nic.me',
});

/** `.cn` 及其它 ccTLD 走 whois，其它走 RDAP。 */
function whoisServerOf(domain) {
  const tld = domain.split('.').pop()?.toLowerCase() ?? '';
  return WHOIS_SERVERS[tld];
}

/**
 * 解析 IANA RDAP bootstrap（`https://data.iana.org/rdap/dns.json`）。
 *
 * 结构是 `{ services: [[["com","net"], ["https://rdap.verisign.com/com/v1/"]]] }`。
 * 一个注册局可以服务多个 TLD，一个 TLD 也可能给多个地址；取第一个 https 地址。
 *
 * @param {object|null} payload - bootstrap JSON。
 * @returns {Map<string, string>} TLD（小写）→ 以 `/` 结尾的 RDAP 基础地址。
 */
export function parseRdapBootstrap(payload) {
  const map = new Map();
  const services = Array.isArray(payload?.services) ? payload.services : [];
  for (const service of services) {
    if (!Array.isArray(service) || service.length < 2) continue;
    const tlds = Array.isArray(service[0]) ? service[0] : [];
    const urls = Array.isArray(service[1]) ? service[1] : [];
    const base = urls.find((url) => typeof url === 'string' && url.startsWith('https://')) ?? urls[0];
    if (typeof base !== 'string' || base === '') continue;
    const normalized = base.endsWith('/') ? base : `${base}/`;
    for (const tld of tlds) {
      if (typeof tld === 'string' && tld !== '') map.set(tld.toLowerCase(), normalized);
    }
  }
  return map;
}

/** 发起带超时的 fetch。 */
async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 创建域名归属查询器（带内存缓存）。
 *
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl] - fetch 实现（便于测试）。
 * @param {object} [options.logger] - 日志。
 * @param {number} [options.timeoutMs] - 单次查询超时。
 * @param {number} [options.bootstrapTimeoutMs] - IANA bootstrap 超时（它比单次查询慢得多）。
 * @returns {(domain: string) => Promise<{owner: string, registrar: string}>} 查询函数；
 *   查不到时两个字段都是空字符串，绝不抛错。
 */
export function createDomainLookup(options = {}) {
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch;
  const logger = options.logger;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : QUERY_TIMEOUT_MS;
  const cache = new Map();
  const inflight = new Map();
  // IANA bootstrap 只取一次，全实例共享
  let bootstrapPromise;

  async function query(domain) {
    const key = String(domain ?? '').trim().toLowerCase();
    if (key === '') return { owner: '', registrar: '' };
    if (cache.has(key)) return cache.get(key);
    // 同一个域名并发查只发一次请求
    if (inflight.has(key)) return inflight.get(key);

    const task = (async () => {
      const info = await queryOne(key);
      // 只有真的查到点东西才缓存；网络抖动导致的空结果下次还能重试
      if (info.owner !== '' || info.registrar !== '') {
        if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
        cache.set(key, info);
      }
      return info;
    })();
    inflight.set(key, task);
    try {
      return await task;
    } finally {
      inflight.delete(key);
    }
  }

  async function queryOne(domain) {
    // RDAP 优先：结构化、走 443，覆盖面最广。
    const viaRdap = await queryRdap(domain);
    if (viaRdap.owner !== '') return viaRdap;
    // 只有还缺 owner 才去连 WHOIS（`.cn` 不在 IANA bootstrap 里）。
    const whoisServer = whoisServerOf(domain);
    if (whoisServer !== undefined) {
      const viaWhois = await queryWhois(domain, whoisServer);
      if (viaWhois.owner !== '') return viaWhois;
      if (viaRdap.registrar === '' && viaWhois.registrar !== '') {
        return { owner: '', registrar: viaWhois.registrar };
      }
    }
    // gTLD 的持有者普遍被隐私保护（REDACTED），RDAP/WHOIS 都拿不到。
    // 这时用 TLS 证书的 O= 字段——那是服务端自己声明的运营主体，对 gTLD 特别准
    // （如 `O=Microsoft Corporation`）。要求该主机当前可达。
    if (viaRdap.owner === '') {
      const viaTls = await queryTls(domain);
      if (viaTls.owner !== '') return viaTls;
    }
    return viaRdap;
  }

  /**
   * 读 TLS 证书里的 O=（运营主体）。
   *
   * 用 node:tls 直连 443 端口拿对端证书——比走 HTTP 更轻，也不需要对方支持任何协议。
   */
  async function queryTls(domain) {
    const empty = { owner: '', registrar: '' };
    let tls;
    try {
      tls = await import('node:tls');
    } catch {
      return empty;
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        try { socket.destroy(); } catch { /* 已经关了 */ }
        resolve(value);
      };
      const socket = tls.connect({ host: domain, port: 443, servername: domain, timeout: timeoutMs }, () => {
        try {
          const cert = socket.getPeerCertificate();
          const org = ownerFromCertSubject(cert?.subject);
          finish(org === '' ? empty : { owner: org, registrar: '' });
        } catch {
          finish(empty);
        }
      });
      socket.on('timeout', () => finish(empty));
      socket.on('error', () => finish(empty));
    });
  }

  async function queryRdap(domain) {
    const empty = { owner: '', registrar: '' };
    const base = await rdapBaseOf(domain);
    if (base === '') return empty;
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        `${base}domain/${encodeURIComponent(domain)}`,
        { headers: { accept: 'application/rdap+json' }, redirect: 'follow' },
        timeoutMs,
      );
      if (!response?.ok) return empty;
      return parseRdapEntities(await response.json());
    } catch (error) {
      logger?.warn?.(`[mcp-hub] 域名归属查询失败（${domain}）：${error.message}`);
      return empty;
    }
  }

  /** 该域名的注册局 RDAP 地址；内置表没有就去 bootstrap 查。 */
  async function rdapBaseOf(domain) {
    const tld = domain.split('.').pop()?.toLowerCase() ?? '';
    if (tld === '') return '';
    const builtin = RDAP_BASES[tld];
    if (builtin !== undefined) return builtin;
    const bootstrap = await loadBootstrap();
    return bootstrap.get(tld) ?? '';
  }

  async function loadBootstrap() {
    if (bootstrapPromise === undefined) {
      bootstrapPromise = (async () => {
        try {
          const response = await fetchWithTimeout(
            fetchImpl,
            BOOTSTRAP_URL,
            { headers: { accept: 'application/json' } },
            Number.isFinite(options.bootstrapTimeoutMs) ? options.bootstrapTimeoutMs : BOOTSTRAP_TIMEOUT_MS,
          );
          if (!response?.ok) return new Map();
          return parseRdapBootstrap(await response.json());
        } catch (error) {
          logger?.warn?.(`[mcp-hub] 读取 RDAP bootstrap 失败：${error.message}`);
          return new Map();
        }
      })();
    }
    return bootstrapPromise;
  }

  async function queryWhois(domain, server) {
    // Node 没有内置 whois 客户端；用 net 直连 43 端口。
    const net = await import('node:net');
    return new Promise((resolve) => {
      const empty = { owner: '', registrar: '' };
      let text = '';
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(value);
      };
      const socket = net.connect({ host: server, port: 43 }, () => {
        socket.write(`${domain}\r\n`);
      });
      const timer = setTimeout(() => finish(empty), timeoutMs);
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        text += chunk;
        // 有些服务器要显式结束才吐完整结果
        if (text.includes('>>> Last update of whois database')) {
          clearTimeout(timer);
          finish(parseWhoisText(text));
        }
      });
      socket.on('end', () => {
        clearTimeout(timer);
        finish(parseWhoisText(text));
      });
      socket.on('error', () => {
        clearTimeout(timer);
        finish(empty);
      });
    });
  }

  return query;
}
