/**
 * 服务归类：把 MCP 服务按「连接指向哪里」自动归组。
 *
 * 插件本身不认识任何具体的 MCP 产品，也不内置产品表——归组完全从服务自身的事实推导：
 *   1. `prefs.servers[serverName].app` —— 用户手动改名/归类（优先）；
 *   2. URL 域名 —— 取可注册域名（`mcp.example.com` → `example.com`）；
 *   3. serverName 公共前缀 —— 多个服务共享 `xxx-` 前缀时归为一组（stdio 服务常用）；
 *   4. 独立服务 —— 自成一组（`singleton: true`）。
 *
 * 同一个域名下的服务自动归到一张卡片；域名同时作为自动标签写进 `tags`，
 * 「按标签」视图里也能直接按域名分组，不需要手工打标签。
 *
 * 本模块只做纯计算，不读文件、不发请求。
 */

/** 常见的二级公共后缀：取可注册域名时要多保留一段。 */
const SECOND_LEVEL_SUFFIXES = ['com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'co.uk', 'co.jp', 'com.hk', 'com.tw'];

/** 解析 URL 的 hostname（容错，失败返回 undefined）。 */
export function hostnameOf(url) {
  if (typeof url !== 'string' || url.trim() === '') return undefined;
  try {
    return new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return undefined;
  }
}

/**
 * 取可注册域名（如 `mcp.amap.com` → `amap.com`，`a.b.com.cn` → `b.com.cn`）。
 *
 * @param {string} [host] - hostname。
 * @returns {string|undefined} 可注册域名。
 */
export function registrableDomain(host) {
  if (typeof host !== 'string' || host === '') return undefined;
  const labels = host.toLowerCase().split('.').filter(Boolean);
  if (labels.length === 0) return undefined;
  if (!Number.isNaN(Number(labels[labels.length - 1]))) return host; // IP
  let keep = 2;
  const tail2 = labels.slice(-2).join('.');
  if (SECOND_LEVEL_SUFFIXES.includes(tail2)) keep = 3;
  return labels.slice(-keep).join('.');
}

/** 从服务配置里取 URL。 */
function urlOf(config, endpoint) {
  if (typeof config?.url === 'string') return config.url;
  if (typeof endpoint === 'string' && /^https?:\/\//i.test(endpoint)) return endpoint;
  return undefined;
}

/** 简易 slug（应用 id 用）。 */
function slugApp(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'app';
}

/**
 * 判断一组 serverName 的公共前缀（`fuyao-a-share` / `fuyao-fund` → `fuyao`）。
 *
 * @param {string} serverName - 当前服务名。
 * @param {Iterable<string>} siblings - 全部服务名。
 * @returns {string|undefined} 至少两个服务共享的前缀。
 */
function sharedPrefix(serverName, siblings) {
  const name = String(serverName ?? '');
  const match = /^([A-Za-z0-9]+)[-_]/.exec(name);
  if (match === null) return undefined;
  const prefix = match[1].toLowerCase();
  let count = 0;
  for (const sibling of siblings) {
    const other = String(sibling ?? '').toLowerCase();
    if (other === prefix || other.startsWith(`${prefix}-`) || other.startsWith(`${prefix}_`)) count += 1;
  }
  return count >= 2 ? prefix : undefined;
}

/**
 * 判断一个服务属于哪一组。
 *
 * 有 URL 的按可注册域名归组（`mcp.example.com` → `example.com`），
 * 没有 URL 的（stdio / 本地命令）退到 serverName 公共前缀，最后退到服务名自己。
 * 插件不认识具体产品，标题就是域名——它来自用户自己的连接地址，不是内置知识。
 *
 * @param {object} input
 * @param {string} input.serverName - 服务名。
 * @param {string} [input.url] - 服务 URL（取 hostname）。
 * @param {string} [input.endpoint] - 已脱敏端点（兜底）。
 * @param {object} [input.config] - 生效/原始配置。
 * @param {string} [input.manual] - 用户手动指定的应用名（优先）。
 * @param {Iterable<string>} [input.siblings] - 全部服务名。
 * @returns {{id: string, name: string, icon?: string, domain?: string, source: string, singleton?: boolean}} 分组描述。
 */
export function detectVendor(input = {}) {
  const serverName = String(input.serverName ?? '').trim() || 'unknown';
  const manual = typeof input.manual === 'string' ? input.manual.trim() : '';
  const host = hostnameOf(urlOf(input.config, input.endpoint) ?? input.url);
  const domain = registrableDomain(host);

  if (manual !== '') {
    return {
      id: `manual:${slugApp(manual)}`,
      name: manual,
      icon: '🏷️',
      source: 'manual',
      ...(domain !== undefined ? { domain } : {}),
    };
  }

  if (domain !== undefined) {
    return { id: `host:${domain}`, name: domain, icon: '🌐', domain, source: 'host' };
  }

  const siblings = input.siblings instanceof Set || Array.isArray(input.siblings) ? input.siblings : [];
  const prefix = sharedPrefix(serverName, siblings);
  if (prefix !== undefined) {
    return { id: `prefix:${prefix}`, name: prefix, icon: '🧩', source: 'prefix' };
  }
  return { id: `server:${serverName}`, name: serverName, icon: '🧩', source: 'self', singleton: true };
}

/**
 * 推断一个服务所属的应用（`detectVendor` 的别名，历史调用点沿用）。
 *
 * @param {object} input - 同 `detectVendor`。
 * @returns {{id: string, name: string, icon?: string, domain?: string, source: string, singleton?: boolean}} 应用描述。
 */
export function detectApp(input = {}) {
  return detectVendor(input);
}

/**
 * 按自定义标签给服务分组（「按标签」视图用）。
 *
 * 与 `groupServersByApp` 的关键区别：这里是**多维度**的——一个服务打了两个标签，
 * 就会出现在两个组里（用户从不同角度看同一批服务），而不是被塞进某一个桶。
 * 没打标签的服务进「未分组」组，保证一个都不会丢。
 *
 * 自动标签（`origin:*` / `transport:*` / `status:*` / `category:*` / `vendor:*` /
 * `runtime-only` / `duplicate`）不参与分组：它们是系统派生的，不是用户对服务的归类。
 * 例外是 `domain:*`——它就是「按域名自动分组」本身，域名取自服务自己的连接地址。
 *
 * @param {object[]} servers - 服务列表（需带 `tags`）。
 * @returns {object[]} 标签组（按「服务数降序、组名升序」排序）。
 */
export function groupServersByTag(servers) {
  const groups = new Map();
  const ensure = (id, name, icon) => {
    const group = groups.get(id) ?? {
      id,
      name,
      ...(icon !== undefined ? { icon } : {}),
      source: 'tag',
      singleton: false,
      serverIds: [],
      serverNames: [],
      total: 0,
      connected: 0,
      failed: 0,
      disabled: 0,
      noTools: 0,
      notProvisioned: 0,
      toolCount: 0,
      pinnedCount: 0,
      duplicateCount: 0,
    };
    groups.set(id, group);
    return group;
  };
  const add = (group, server) => {
    group.serverIds.push(server.id);
    group.serverNames.push(server.serverName);
    group.total += 1;
    if (server.status === 'connected') group.connected += 1;
    else if (server.status === 'failed') group.failed += 1;
    else if (server.status === 'disabled') group.disabled += 1;
    else if (server.status === 'no-tools') group.noTools += 1;
    else if (server.status === 'not-provisioned') group.notProvisioned += 1;
    if (Number.isFinite(server.toolCount)) group.toolCount += server.toolCount;
    if (server.pinned === true) group.pinnedCount += 1;
    if (server.duplicate === true) group.duplicateCount += 1;
  };

  for (const server of Array.isArray(servers) ? servers : []) {
    const own = (Array.isArray(server?.tags) ? server.tags : [])
      .filter((tag) => typeof tag === 'string' && tag !== '')
      .filter((tag) => !/^(origin|transport|status):/.test(tag))
      // 市场元数据标签（category: / vendor:）不参与分组：它们是目录里的分类与厂商，
      // 和「按域名」视图的信息重复。留着的话一个市场服务会同时出现在
      // 「分类:调研分析」「vendor:XXX」和它自己的标签组里，同一个服务出现好几次。
      .filter((tag) => !/^(category|vendor):/.test(tag))
      .filter((tag) => tag !== 'runtime-only' && tag !== 'duplicate');
    if (own.length === 0) {
      add(ensure('tag:__untagged__', '未分组', '🏷️'), server);
      continue;
    }
    for (const tag of own) {
      // 域名 / 归属标签是自动派生的，组标题只显示值本身，用图标和用户自己打的标签区分
      const isDomain = tag.startsWith('domain:');
      const isOwner = tag.startsWith('owner:');
      const name = isDomain ? tag.slice('domain:'.length)
        : isOwner ? tag.slice('owner:'.length)
          : tag;
      add(ensure(`tag:${tag}`, name, isDomain ? '🌐' : isOwner ? '🏢' : '🏷️'), server);
    }
  }
  return [...groups.values()].sort(
    (a, b) => b.total - a.total || a.name.localeCompare(b.name),
  );
}

/**
 * 把服务列表按应用聚合。
 *
 * @param {object[]} servers - inventory 服务列表（每个需带 `app`）。
 * @returns {object[]} 应用列表（按「服务数降序、名称升序」排序）。
 */
export function groupServersByApp(servers) {
  const groups = new Map();
  for (const server of Array.isArray(servers) ? servers : []) {
    const app = server?.app;
    if (app === undefined) continue;
    const group = groups.get(app.id) ?? {
      id: app.id,
      name: app.name,
      ...(app.icon ? { icon: app.icon } : {}),
      ...(app.vendor ? { vendor: app.vendor } : {}),
      ...(app.domain ? { domain: app.domain } : {}),
      // 域名归属：在线查到的持有者与注册商（可能都缺，缺了就不带这两个字段）
      ...(app.owner ? { owner: app.owner } : {}),
      ...(app.registrar ? { registrar: app.registrar } : {}),
      source: app.source,
      singleton: true,
      serverIds: [],
      serverNames: [],
      total: 0,
      connected: 0,
      failed: 0,
      disabled: 0,
      noTools: 0,
      notProvisioned: 0,
      toolCount: 0,
      pinnedCount: 0,
      duplicateCount: 0,
    };
    group.serverIds.push(server.id);
    group.serverNames.push(server.serverName);
    group.total += 1;
    group.singleton = group.total <= 1;
    if (server.status === 'connected') group.connected += 1;
    else if (server.status === 'failed') group.failed += 1;
    else if (server.status === 'disabled') group.disabled += 1;
    else if (server.status === 'no-tools') group.noTools += 1;
    else if (server.status === 'not-provisioned') group.notProvisioned += 1;
    if (Number.isFinite(server.toolCount)) group.toolCount += server.toolCount;
    if (server.pinned === true) group.pinnedCount += 1;
    if (server.duplicate === true) group.duplicateCount += 1;
    groups.set(app.id, group);
  }
  return [...groups.values()].sort(
    (a, b) => b.total - a.total || a.name.localeCompare(b.name),
  );
}
