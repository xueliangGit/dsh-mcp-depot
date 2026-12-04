/**
 * 运行时清单：把 Harness 的 loader 条目 + 工具注册表，整理成「MCP 服务列表」。
 *
 * 数据来源（全部走 Harness 公开运行时）：
 *   - `ctx.loader.entries()` 里 `name === '@deepseek-ai/dsh-mcp-client'` 的条目；
 *   - `ctx.tools.schemas()` 里 `mcp__<serverName>__<tool>` 形式的工具。
 *
 * 本模块只读，不修改任何东西；写操作在 `provision.js` 与 `lib/index.js`。
 */
import { MCP_CLIENT, endpointOf, isJsExpr, isPlainObject, sleep, truncate } from './util.js';
import { detectApp } from './apps.js';

export const TOOLS_WAIT_MS = 2500;

/** 某服务在工具注册表里的命名空间前缀。 */
export function toolPrefix(serverName) {
  return `mcp__${serverName}__`;
}

/** 读取所有 MCP 客户端条目（loader 树递归）。 */
export function mcpEntries(ctx) {
  const found = [];
  let iterable;
  try {
    iterable = ctx.loader.entries();
  } catch (error) {
    ctx.logger?.warn?.(`[mcp-manager] 无法读取 loader 条目：${error?.message ?? error}`);
    return found;
  }
  try {
    for (const entry of iterable) {
      if (entry?.options?.name === MCP_CLIENT) found.push(entry);
    }
  } catch (error) {
    ctx.logger?.warn?.(`[mcp-manager] 遍历 loader 条目失败：${error?.message ?? error}`);
  }
  return found;
}

/** 已注册的全局工具 schema（失败时降级为空，不致命）。 */
export function toolSchemas(ctx) {
  try {
    if (typeof ctx.tools?.schemas !== 'function') return [];
    const schemas = ctx.tools.schemas();
    return Array.isArray(schemas) ? schemas : [];
  } catch (error) {
    ctx.logger?.warn?.(`[mcp-manager] 无法读取工具注册表：${error?.message ?? error}`);
    return [];
  }
}

/** 条目原始配置（含 `!!js` 表达式，未求值）。 */
export function rawConfig(entry) {
  return isPlainObject(entry?.options?.config) ? entry.options.config : {};
}

/** 条目生效配置：优先用已求值的 fiber.config，停用/未启动时退回原始配置。 */
export function liveConfig(entry) {
  const resolved = entry?.fiber?.config;
  return isPlainObject(resolved) ? resolved : rawConfig(entry);
}

/** 从条目 id 推导服务名兜底（config.serverName 缺失时）。 */
export function deriveServerName(entryId) {
  const last = String(entryId ?? '').split(':').pop() ?? '';
  return last.replace(/^mcp-manager-/, '').replace(/^mcp-/, '') || last;
}

/** 某个服务已注册的工具（rawName / 描述）。 */
export function toolsOfServer(ctx, serverName, schemas = toolSchemas(ctx), { includeDescriptions = true } = {}) {
  const prefix = toolPrefix(serverName);
  const tools = [];
  for (const schema of schemas) {
    const name = schema?.name;
    if (typeof name !== 'string' || !name.startsWith(prefix)) continue;
    tools.push({
      name: name.slice(prefix.length),
      publicName: name,
      description: includeDescriptions ? truncate(schema.description) : '',
    });
  }
  tools.sort((a, b) => a.name.localeCompare(b.name));
  return tools;
}

/** 从 `mcp__<server>__<tool>` 里取 server 段（按已知服务名匹配，避免误切）。 */
export function serverNameOfTool(publicName, serverNames) {
  const known = [...serverNames]
    .sort((a, b) => b.length - a.length)
    .find((serverName) => publicName.startsWith(toolPrefix(serverName)));
  return known ?? publicName.slice('mcp__'.length).split('__')[0];
}

/** 看起来像凭据的字段名。 */
const RISK_KEY = /(authorization|cookie|token|secret|password|passwd|api[-_]?key|apikey|credential|private[-_]?key)/i;
/** URL query 里的凭据参数。 */
const RISK_URL_PARAM = /[?&](token|access_token|refresh_token|id_token|key|api_key|apikey|secret|client_secret|password|passwd|sig|signature|auth)=[^&#\s]+/i;

/**
 * 静态风险提示（只看配置，不发请求）：
 *   - url-secret：URL query 里带明文凭据；
 *   - header-secret / env-secret：凭据字段是字面量（不是 `!!js process.env.*`）；
 *   - args-secret：stdio 参数里明文传 token；
 *   - shell-args：stdio 参数里有 `$(...)`/反引号。
 *
 * @param {object} live - 生效配置。
 * @param {object} raw - 原始配置（可能含 `!!js` 表达式）。
 * @returns {string[]} 风险标记。
 */
export function riskFlagsOf(live, raw) {
  const flags = new Set();
  const config = isPlainObject(live) ? live : {};
  const rawConfigValue = isPlainObject(raw) ? raw : config;
  if (typeof config.url === 'string' && RISK_URL_PARAM.test(config.url)) flags.add('url-secret');
  for (const [field, flag] of [['headers', 'header-secret'], ['env', 'env-secret']]) {
    const values = rawConfigValue[field];
    if (!isPlainObject(values)) continue;
    for (const [key, value] of Object.entries(values)) {
      const literal = typeof value === 'string' ? value : '';
      if (!RISK_KEY.test(key) && !/^[A-Za-z0-9+/=_-]{32,}$/.test(literal)) continue;
      if (isPlainObject(value) && typeof value.__jsExpr === 'string' && /process\.env\./.test(value.__jsExpr)) continue;
      flags.add(flag);
    }
  }
  if (Array.isArray(rawConfigValue.args)) {
    const args = rawConfigValue.args;
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index];
      if (typeof arg !== 'string') continue;
      if (/\$\(|`/.test(arg)) flags.add('shell-args');
      if (/^--?(token|key|secret|password|passwd|pat|auth)/i.test(arg)) {
        const next = args[index + 1];
        if (typeof next === 'string' && !isPlainObject(next) && !next.startsWith('$')) flags.add('args-secret');
      }
    }
  }
  return [...flags];
}

/**
 * 自动标签：由服务自身的事实派生，跟着状态实时变化。
 *
 * 统一用 `前缀:值` 的形式（例如 `origin:market`、`transport:stdio`），
 * 前端按前缀翻译成人类可读的 chip；未知前缀原样展示，因此目录里带的
 * `category:企业数据` 这类值不需要前端预置字典也能筛选。
 */
export function autoTagsOf(server) {
  const tags = [`origin:${server.origin}`, `transport:${server.transport}`, `status:${server.status}`];
  const market = isPlainObject(server.market) ? server.market : undefined;
  if (market?.category !== undefined) tags.push(`category:${market.category}`);
  if (market?.vendor !== undefined) tags.push(`vendor:${market.vendor}`);
  if (server.runtimeOnly === true) tags.push('runtime-only');
  if (server.duplicate === true) tags.push('duplicate');
  return tags;
}

/**
 * 把偏好（自定义标签、市场溯源）贴到清单上，并算出自动标签。
 *
 * 市场溯源优先于 loader 条目来源判断：从市场装的服务即使后来被手工挪进
 * `cordis.patch.yml`，「它来自市场」这个事实仍然成立，因此 origin 直接取
 * 偏好里的 market 标记。
 */
export function decorateServers(servers, prefsServers) {
  const prefs = isPlainObject(prefsServers) ? prefsServers : {};
  for (const server of servers) {
    const meta = isPlainObject(prefs[server.serverName]) ? prefs[server.serverName] : undefined;
    const customTags = Array.isArray(meta?.tags) ? meta.tags : [];
    if (isPlainObject(meta?.market)) {
      server.origin = 'market';
      server.market = meta.market;
    }
    server.customTags = customTags;
    server.tags = [...customTags, ...autoTagsOf(server)];
    if (typeof meta?.note === 'string' && meta.note !== '') server.note = meta.note;
    if (meta?.pinned === true) server.pinned = true;
  }
  return servers;
}

/**
 * 单条 loader 条目的摘要。
 *
 * `status` 语义：
 *   - connected：已启用、已加载、命名空间下有工具；
 *   - no-tools：已启用、已加载，但没有工具；
 *   - failed：已启用但没有 fiber（apply 抛错，常见于 serverName 冲突）；
 *   - disabled：被停用。
 */
export function summarizeEntry(ctx, entry, { schemas = toolSchemas(ctx), managed = false, runtimeOnly = false, siblings, prefsServers } = {}) {
  const live = liveConfig(entry);
  const serverName = typeof live.serverName === 'string' ? live.serverName : deriveServerName(entry?.options?.id);
  const tools = toolsOfServer(ctx, serverName, schemas);
  const enabled = !entry.disabled;
  const loaded = entry.fiber !== undefined;
  const loaderId = entry.id ?? entry.options?.id ?? serverName;
  const riskFlags = riskFlagsOf(live, rawConfig(entry));
  const manualApp = isPlainObject(prefsServers) && isPlainObject(prefsServers[serverName])
    ? prefsServers[serverName].app
    : undefined;
  const app = detectApp({
    serverName,
    endpoint: endpointOf(live),
    config: live,
    ...(typeof manualApp === 'string' ? { manual: manualApp } : {}),
    ...(siblings !== undefined ? { siblings } : {}),
  });
  return {
    id: loaderId,
    shortId: entry.options?.id ?? serverName,
    origin: managed ? 'managed' : 'profile',
    ...(runtimeOnly ? { runtimeOnly: true } : {}),
    serverName,
    app,
    transport: typeof live.transport === 'string' ? live.transport : 'unknown',
    endpoint: endpointOf(live),
    enabled,
    loaded,
    status: !enabled ? 'disabled' : !loaded ? 'failed' : tools.length > 0 ? 'connected' : 'no-tools',
    ...(riskFlags.length > 0 ? { riskFlags } : {}),
    toolCount: loaded ? tools.length : 0,
    toolNames: tools.map((tool) => tool.name),
    tools,
  };
}

/**
 * 组装完整清单（loader 条目 + 自管存储里尚未生效的记录 + 全局统计）。
 *
 * @param {object} ctx - Cordis 上下文（需 `tools`、`loader`）。
 * @param {object} [options]
 * @param {import('./store.js').ConnectionStore} [options.store] - 自管连接存储。
 * @param {boolean} [options.includeDescriptions] - 工具描述开关。
 * @returns {{servers: object[], summary: object}}
 */
export function listServers(ctx, options = {}) {
  const schemas = Array.isArray(options.schemas) ? options.schemas : toolSchemas(ctx);
  const includeDescriptions = options.includeDescriptions !== false;
  const store = options.store;
  const managedNames = new Set(store?.list?.().map((record) => record.serverName) ?? []);

  const prefsServers = isPlainObject(options.prefsServers) ? options.prefsServers : {};
  const entries = mcpEntries(ctx);
  // 应用归类用：全部服务名（含受管记录），用于识别 fuyao-* 这类公共前缀
  const siblings = new Set([
    ...entries.map((entry) => liveConfig(entry).serverName).filter((name) => typeof name === 'string'),
    ...(store?.list?.() ?? []).map((record) => record.serverName),
  ]);
  const servers = entries
    .map((entry) => {
      const loaderId = String(entry.id ?? entry.options?.id ?? '');
      const managedEntry = loaderId.startsWith('mcp-manager-');
      const serverName = liveConfig(entry).serverName;
      return summarizeEntry(ctx, entry, {
        schemas,
        managed: managedEntry && managedNames.has(serverName),
        runtimeOnly: managedEntry && !managedNames.has(serverName),
        siblings,
        prefsServers,
      });
    })
    .sort((a, b) => a.serverName.localeCompare(b.serverName) || a.id.localeCompare(b.id));

  // 受管记录本身的 enabled 与运行时条目可能漂移（面板改过、provision 失败残留），
  // 体检要靠它判断一致性；profile 行没有这条记录。
  for (const server of servers) {
    if (server.origin === 'profile') continue;
    const record = typeof store?.get === 'function' ? store.get(server.serverName) : undefined;
    if (record !== undefined) server.recordEnabled = record.enabled !== false;
  }

  // 已登记但当前 loader 里没有对应条目的受管记录（启动时 provision 失败/被停用移除）。
  // 注意按「条目 id」判断而不是 serverName：profile 与受管记录可能同名共存。
  const presentIds = new Set(servers.map((server) => server.id));
  const failures = options.failures instanceof Map ? options.failures : new Map(Object.entries(options.failures ?? {}));
  for (const record of store?.list?.() ?? []) {
    if (presentIds.has(`mcp-manager-${record.serverName}`)) continue;
    const failure = failures.get(record.serverName);
    const manualApp = isPlainObject(prefsServers[record.serverName]) ? prefsServers[record.serverName].app : undefined;
    servers.push({
      id: `mcp-manager-${record.serverName}`,
      shortId: `mcp-manager-${record.serverName}`,
      origin: 'managed',
      serverName: record.serverName,
      app: detectApp({
        serverName: record.serverName,
        endpoint: endpointOf(record),
        config: record,
        ...(typeof manualApp === 'string' ? { manual: manualApp } : {}),
        siblings,
      }),
      transport: record.transport,
      endpoint: endpointOf(record),
      enabled: record.enabled !== false,
      recordEnabled: record.enabled !== false,
      loaded: false,
      status: record.enabled === false ? 'disabled' : failure !== undefined ? 'failed' : 'not-provisioned',
      toolCount: 0,
      toolNames: [],
      tools: [],
      ...(failure !== undefined ? { error: failure } : {}),
    });
  }
  servers.sort((a, b) => a.serverName.localeCompare(b.serverName) || a.id.localeCompare(b.id));

  // 同名条目共享工具命名空间：按唯一 serverName 统计工具数，并打 duplicate 标记。
  const byName = new Map();
  for (const server of servers) {
    byName.set(server.serverName, [...(byName.get(server.serverName) ?? []), server]);
  }
  let uniqueToolCount = 0;
  for (const [serverName, group] of byName) {
    const count = group.some((server) => server.loaded && server.status === 'connected') || group.some((server) => server.loaded)
      ? toolsOfServer(ctx, serverName, schemas).length
      : 0;
    uniqueToolCount += count;
    for (const server of group) {
      server.duplicate = group.length > 1;
      server.duplicateIds = group.length > 1 ? group.map((item) => item.id) : undefined;
      if (includeDescriptions === false) server.tools = [];
    }
  }

  // 标签必须在 duplicate 标记之后算：`duplicate` 本身也是一个自动标签。
  decorateServers(servers, prefsServers);

  const tagCounts = new Map();
  for (const server of servers) {
    for (const tag of server.tags) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  }

  const byOrigin = { profile: 0, managed: 0, market: 0 };
  for (const server of servers) {
    if (Object.hasOwn(byOrigin, server.origin)) byOrigin[server.origin] += 1;
  }

  const summary = {
    total: servers.length,
    uniqueServers: byName.size,
    duplicateServers: [...byName.values()].filter((group) => group.length > 1).length,
    enabled: servers.filter((server) => server.enabled).length,
    disabled: servers.filter((server) => !server.enabled).length,
    connected: servers.filter((server) => server.status === 'connected').length,
    failed: servers.filter((server) => server.status === 'failed').length,
    notProvisioned: servers.filter((server) => server.status === 'not-provisioned').length,
    // 「受管」= 落在受管存储里的记录（面板新增 + 市场安装），profile 行不属于受管。
    managed: servers.filter((server) => server.origin !== 'profile').length,
    byOrigin,
    tags: [...tagCounts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((left, right) => right.count - left.count || left.tag.localeCompare(right.tag)),
    toolCount: uniqueToolCount,
    orphanToolCount: schemas.filter(
      (schema) => typeof schema?.name === 'string'
        && schema.name.startsWith('mcp__')
        && !byName.has(serverNameOfTool(schema.name, byName.keys())),
    ).length,
  };
  return { servers, summary };
}

/**
 * 把用户输入解析到唯一服务：条目 id / 短 id / 服务名 / 唯一子串。
 *
 * @param {object[]} servers - `listServers().servers`。
 * @param {string} key - 用户输入。
 * @returns {object} 唯一匹配的服务。
 */
export function resolveServer(servers, key) {
  if (typeof key !== 'string' || key.trim() === '') {
    throw new Error('缺少 server 参数：请传服务名（可用 mcp_manager_list 查看）。');
  }
  const needle = key.trim();
  const byId = servers.find(
    (server) => server.id === needle || server.shortId === needle || server.id.endsWith(`:${needle}`),
  );
  if (byId) return byId;

  const sameName = servers.filter((server) => server.serverName === needle);
  if (sameName.length === 1) return sameName[0];
  if (sameName.length > 1) {
    throw new Error(
      `“${needle}”对应 ${sameName.length} 个同名条目（共享 mcp__${needle}__ 工具命名空间）：${sameName.map((server) => server.id).join('、')}；请改用条目 id 精确指定。`,
    );
  }

  const lower = needle.toLowerCase();
  const ci = servers.filter(
    (server) => server.serverName.toLowerCase() === lower || server.id.toLowerCase() === lower,
  );
  if (ci.length === 1) return ci[0];
  const fuzzy = servers.filter(
    (server) => server.serverName.toLowerCase().includes(lower) || server.id.toLowerCase().includes(lower),
  );
  if (fuzzy.length === 1) return fuzzy[0];
  if (fuzzy.length > 1) {
    throw new Error(`“${needle}”匹配到多个 MCP 服务：${fuzzy.map((server) => server.id).join('、')}；请传更精确的服务名或条目 id。`);
  }
  const known = servers.map((server) => server.serverName).join('、') || '(当前没有 MCP 服务)';
  throw new Error(`找不到 MCP 服务 “${needle}”。已接入：${known}。`);
}

/** 轮询等待某条目达到期望状态（enable 等 fiber 出现，disable 等 disabled=true）。 */
export async function waitForEntryState(ctx, id, predicate, timeoutMs = TOOLS_WAIT_MS) {
  const started = Date.now();
  const find = () => [...ctx.loader.entries()].find((entry) => (entry.id ?? entry.options?.id) === id);
  let entry = find();
  while (Date.now() - started < timeoutMs) {
    if (entry !== undefined && predicate(entry)) return entry;
    await sleep(100);
    entry = find();
  }
  return entry;
}

/** 轮询等待某服务的工具数变化（异步连接/注销需要时间）。 */
export async function waitForToolCount(ctx, serverName, predicate, timeoutMs = TOOLS_WAIT_MS) {
  const started = Date.now();
  let count = toolsOfServer(ctx, serverName, toolSchemas(ctx)).length;
  while (Date.now() - started < timeoutMs && !predicate(count)) {
    await sleep(100);
    count = toolsOfServer(ctx, serverName, toolSchemas(ctx)).length;
  }
  return count;
}

export { isJsExpr };
