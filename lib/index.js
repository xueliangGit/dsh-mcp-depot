/**
 * dsh-mcp-manager —— 插件入口与业务编排。
 *
 * 设计目标：一个「轻量版 MCP 服务管理器」，只管理本机已接入/手头要接入的 MCP 服务，
 * 不做插件市场、不做远程目录。相比 0.1：
 *   - 新增**自管连接存储**（profile 作用域 JSON，0600，原子写），接入/编辑/启停可跨重启；
 *   - 新增 **mcpServers JSON 导入/导出** 与**本机其它客户端配置扫描**（Claude Desktop / Cursor / VS Code…）；
 *   - 新增 **MCP 握手探针**（initialize + tools/list，输出延迟/工具数/错误）；
 *   - 代码拆成 lib/* 模块，工具与 Web API 共用一套 manager 门面。
 *
 * 文件说明：
 *   lib/util.js       工具函数与错误类型
 *   lib/config.js     连接记录规范化、mcpServers JSON 互转
 *   lib/store.js      自管连接存储（profile 作用域、原子写）
 *   lib/prefs.js      面板偏好（收藏/标签/备注）与探针历史
 *   lib/inventory.js  loader 条目 + 工具注册表 → 服务清单
 *   lib/provision.js  记录 → dsh-mcp-client 条目（create/update/remove）
 *   lib/probe.js      MCP 握手探针（streamable-http / stdio）
 *   lib/invoke.js     工具 schema 查看与「试用」（走 ctx.tools.execute）
 *   lib/importers.js  扫描/解析其它客户端配置
 *   lib/export.js     导出 patch YAML / mcpServers JSON / Markdown / 诊断报告
 *   lib/tools.js      对话工具 mcp_manager_*
 *   lib/web.js        同源 HTTP API
 */
import { randomBytes } from 'node:crypto';

import { ConnectionStore, defaultStorePath } from './store.js';
import { PrefsStore, defaultPrefsPath, applyPrefsPatch } from './prefs.js';
import { createCatalog } from './catalog.js';
import { groupServersByApp, groupServersByTag } from './apps.js';
import { normalizeRecord } from './config.js';
import { listServers, resolveServer, waitForEntryState, rawConfig, liveConfig, toolsOfServer, toolSchemas, serverNameOfTool, facetTagCounts } from './inventory.js';
import { provisionEntry, setEntryEnabled, removeEntry, entryIdFor, ENTRY_PREFIX } from './provision.js';
import { probeRecord } from './probe.js';
import { scanImports, readImportSource } from './importers.js';
import { collectExportRecords, exportPatchYaml, exportMcpServersJson, exportMarkdown, exportDiagnostics } from './export.js';
import { resolveTool, invokeTool as runTool, sampleArgumentsFromSchema } from './invoke.js';
import { buildDoctorReport } from './doctor.js';
import { buildTokenReport } from './tokens.js';
import { buildSnippet, SNIPPET_TARGETS } from './snippets.js';
import { resolveRecordExpressions } from './expr.js';
import { ManagerError, errorText, isPlainObject, truncate, endpointOf, redactUrl, SENSITIVE_KEY, TOOL_DESC_LIMIT } from './util.js';
import { CredentialStore, defaultCredentialsPath, credentialHeaders, credentialView, credentialFreshness, REFRESH_LEAD_MS } from './credentials.js';
import { AutoRefresher, REFRESH_TICK_MS } from './refresh.js';
import { startAuthFlow, openExternal, refreshAccessToken, decodeJwtScope, discoverResource, activateApplication } from './oauth.js';
import { registerTools } from './tools.js';
import { createApiToken, mountWebApi } from './web.js';
import { createDomainLookup } from './domain-lookup.js';

/**
 * 创建管理器门面。所有方法只依赖 ctx 的公开服务（loader / tools），便于测试注入假 ctx。
 *
 * @param {object} ctx - Cordis 上下文（需 `loader`、`tools`）。
 * @param {object} [inputConfig] - 插件配置。
 * @returns {object} 管理器 API。
 */
export function createManager(ctx, inputConfig = {}) {
  const config = normalizePluginConfig(inputConfig);
  const logger = ctx.logger ?? console;
  const store = new ConnectionStore({ path: defaultStorePath(config), logger });
  const prefs = new PrefsStore({ path: defaultPrefsPath(config), logger });
  /** 手动授权凭据（0600 独立文件，绝不写进 connections/prefs）。 */
  const credentials = new CredentialStore({ path: defaultCredentialsPath(config), logger });
  /** profile 静态行被临时注入凭据前的原始 config，清除授权时还原（仅本次运行有效）。 */
  const profileAuthBackup = new Map();
  /** 进行中的 OAuth 流程：flowId → { status, serverName, flow, error, ... }。 */
  const oauthFlows = new Map();
  const OAUTH_FLOW_TTL = 5 * 60 * 1000;
  /** 自助市场目录客户端（远程 registry + 本地缓存）。 */
  const catalog = createCatalog({ config, prefs, logger });
  /**
   * 域名归属（这个域名属于哪家公司、注册商是谁）：在线查一次后常驻内存。
   *
   * 不能阻塞面板渲染——注册局/WHOIS 一次要 1s 上下，`snapshot()` 是同步的热路径。
   * 所以这里只读缓存，缺的域名丢到后台补；补上之后下一次轮询自然就带上厂商标签了。
   */
  const domainOwners = new Map();
  const domainLookupInFlight = new Set();
  /** 查过但没查到（或查询失败）的域名：serverName 每 15s 轮询一次，不能每次都重打一遍。 */
  const domainLookupAttempts = new Map();
  const DOMAIN_LOOKUP_RETRY_MS = 6 * 60 * 60 * 1000;
  const domainLookup = config.domainLookup === false
    ? undefined
    : createDomainLookup({ logger });
  /** serverName → 最近一次 provision 失败原因（只在本次运行有效）。 */
  const provisionFailures = new Map();
  let mutationQueue = Promise.resolve();
  let initialized = false;
  /** 本会话 scan() 发现过的配置文件路径：import({file}) 只接受这些路径，避免读任意文件。 */
  const trustedImportFiles = new Set();
  /** 探针并发上限与去重（同一服务重复探测复用同一个 promise）。 */
  const PROBE_CONCURRENCY = 4;
  const probeInFlight = new Map();
  let probeActive = 0;
  const probeWaiters = [];
  /**
   * 401 触发的强制续期：serverName → 上次尝试时间。
   *
   * 为什么要限流：令牌本身有效但 scope/受众确实不对时，续多少次都是 401。
   * 不限流的话，每次面板探测（15s）都会打一遍 token 端点。
   */
  const forcedRenewals = new Map();
  const FORCED_RENEW_COOLDOWN_MS = 5 * 60_000;

  async function withProbeSlot(fn) {
    if (probeActive >= PROBE_CONCURRENCY) await new Promise((resolve) => probeWaiters.push(resolve));
    probeActive += 1;
    try {
      return await fn();
    } finally {
      probeActive -= 1;
      probeWaiters.shift()?.();
    }
  }

  /** 串行执行写操作，避免并发改 loader/store 打架。 */
  function enqueue(fn) {
    const run = mutationQueue.then(fn);
    mutationQueue = run.catch(() => {});
    return run;
  }

  async function refreshProvisionFailure(record) {
    try {
      await provisionEntry(ctx, record, { credential: credentials.get(record.serverName) });
      provisionFailures.delete(record.serverName);
    } catch (error) {
      provisionFailures.set(record.serverName, errorText(error));
      throw error;
    }
  }

  /** 启动时把存储里的记录全部落成 mcp-client 条目（失败不阻塞插件加载）。 */
  async function init() {
    if (initialized) return;
    initialized = true;
    await Promise.all([store.load(), prefs.load(), credentials.load()]);
    if (store.loadError) logger.warn?.(`[mcp-manager] ${store.loadError.message}`);
    if (prefs.loadError) logger.warn?.(`[mcp-manager] ${prefs.loadError.message}`);
    if (credentials.loadError) logger.warn?.(`[mcp-hub] ${credentials.loadError.message}`);
    for (const record of store.list()) {
      if (record.enabled === false) {
        // 停用的记录也创建成 disabled 条目，保证列表里可见
        try {
          await provisionEntry(ctx, record, { credential: credentials.get(record.serverName) });
        } catch (error) {
          provisionFailures.set(record.serverName, errorText(error));
        }
        continue;
      }
      try {
        await provisionEntry(ctx, record, { credential: credentials.get(record.serverName) });
      } catch (error) {
        provisionFailures.set(record.serverName, errorText(error));
        logger.warn?.(`[mcp-manager] 受管服务 ${record.serverName} 未能接入：${errorText(error)}`);
      }
    }
    // profile 静态行不在受管存储里，上面那轮不会碰它们；这里补一次凭据注入，
    // 否则重启后这些服务没有 Authorization 头，一律 401。
    await injectProfileCredentials();
    startAutoRefresh();
  }

  /** 已保存凭据的服务清单（只保留当前还在清单里的，避免给已删服务续期）。 */
  function credentialCandidates() {
    const servers = uniqueServers();
    return Object.keys(credentials.list())
      .map((serverName) => ({ serverName, credential: credentials.get(serverName) }))
      .filter((entry) => servers.has(entry.serverName));
  }

  /** 扫描一遍所有快过期/已过期的 OAuth 凭据，串行续期。 */
  async function sweepCredentials(reason) {
    try {
      const renewed = await refresher.sweep(credentialCandidates());
      if (renewed > 0) logger.info?.(`[mcp-hub] ${reason}：已续期 ${renewed} 个 OAuth 令牌`);
      return renewed;
    } catch (error) {
      logger.warn?.(`[mcp-hub] ${reason}续期扫描失败：${errorText(error)}`);
      return 0;
    }
  }

  let refreshTimer;
  /**
   * 定时续期：应用开着就把令牌提前续掉，用户下次调用工具不会撞上过期；
   * 启动时先扫一遍（上次关应用时可能已经过期了）。`autoRefresh: false` 可关掉。
   */
  function startAutoRefresh() {
    if (config.autoRefresh === false || refreshTimer !== undefined) return;
    refreshTimer = setInterval(() => { void sweepCredentials('定时检查'); }, REFRESH_TICK_MS);
    refreshTimer.unref?.();
    void sweepCredentials('启动检查');
  }

  function stopAutoRefresh() {
    if (refreshTimer === undefined) return;
    clearInterval(refreshTimer);
    refreshTimer = undefined;
  }

  function snapshot(options = {}) {
    const { servers, summary } = listServers(ctx, {
      store,
      includeDescriptions: config.includeDescriptions,
      failures: provisionFailures,
      prefsServers: prefs.snapshot().servers,
      // 探针实测结论：用来纠正「服务正常但工具没注册」被误报成「无工具」的情况
      probeServers: probeConclusions(),
      // 域名归属：只读缓存，缺的在后台补（见 enrichDomains）
      domainOwners: Object.fromEntries(domainOwners),
      ...(Array.isArray(options.schemas) ? { schemas: options.schemas } : {}),
    });
    enrichDomains(servers);
    return { servers, summary };
  }

  /**
   * 给还没查过归属的域名排一次后台查询。
   *
   * 面板每 15s 轮询一次，所以必须去重：同一域名同一时间只查一次，
   * 查不到的六小时内也不再重试（注册信息不会几分钟就变）。
   */
  function enrichDomains(servers) {
    if (domainLookup === undefined) return;
    const now = Date.now();
    for (const server of servers) {
      const domain = typeof server?.app?.domain === 'string' ? server.app.domain : '';
      if (domain === '' || domainOwners.has(domain) || domainLookupInFlight.has(domain)) continue;
      const attemptedAt = domainLookupAttempts.get(domain);
      if (attemptedAt !== undefined && now - attemptedAt < DOMAIN_LOOKUP_RETRY_MS) continue;
      domainLookupInFlight.add(domain);
      void domainLookup(domain)
        .then((info) => {
          if (info.owner !== '' || info.registrar !== '') domainOwners.set(domain, info);
          else domainLookupAttempts.set(domain, Date.now());
        })
        .catch(() => {
          domainLookupAttempts.set(domain, Date.now());
        })
        .finally(() => domainLookupInFlight.delete(domain));
    }
  }

  /** 各服务最近一次探针结论（serverName → { ok, toolCount, latencyMs, error, errorCode }）。 */
  function probeConclusions() {
    const out = {};
    for (const [serverName, meta] of Object.entries(prefs.snapshot().servers ?? {})) {
      if (isPlainObject(meta?.probe)) out[serverName] = meta.probe;
    }
    return out;
  }

  function resolve(key) {
    const { servers } = snapshot();
    return resolveServer(servers, key);
  }

  /** 全局工具注册表里属于 MCP 命名空间的 schema。 */
  function mcpSchemas() {
    return toolSchemas(ctx).filter((schema) => typeof schema?.name === 'string' && schema.name.startsWith('mcp__'));
  }

  /** 按 serverName 去重后的服务表（同名条目共享命名空间，取第一条）。 */
  function uniqueServers() {
    const { servers } = snapshot();
    const byName = new Map();
    for (const server of servers) {
      if (!byName.has(server.serverName)) byName.set(server.serverName, server);
    }
    return byName;
  }

  /** 把一次探针结果写进偏好存储（历史环形），失败不影响探针本身。 */
  async function recordProbeHistory(result) {
    try {
      const recorded = await prefs.recordProbe(result.serverName, {
        at: Date.now(),
        ok: result.ok === true,
        latencyMs: result.latencyMs,
        toolCount: result.toolCount,
        errorCode: result.errorCode,
        error: result.error,
      });
      return recorded;
    } catch (error) {
      logger.warn?.(`[mcp-manager] 探针历史写入失败（${result.serverName}）：${errorText(error)}`);
      return undefined;
    }
  }

  function entryOf(server) {
    for (const entry of ctx.loader.entries()) {
      const id = entry.id ?? entry.options?.id;
      if (id === server.id) return entry;
    }
    return undefined;
  }

  function isManaged(server) {
    // runtime-only 条目（persist:false 接入）不在 store 里，按 profile 行处理（只改运行时）。
    // market 也走 store（市场安装 = 受管记录 + 溯源标记），因此判据是「不是 profile 且有记录」。
    return server.origin !== 'profile' && store.has(server.serverName);
  }

  /** 等条目真正进入期望状态，再回报工具数（避免「合法 0 工具」服务被误判为未连上）。 */
  async function settleEntry(serverName, enabled) {
    const id = entryIdFor(serverName);
    await waitForEntryState(ctx, id, (entry) => (enabled ? entry.fiber !== undefined : entry.disabled === true));
    return toolsOfServer(ctx, serverName, toolSchemas(ctx)).length;
  }

  function recordOf(server) {
    return store.get(server.serverName);
  }

  /**
   * 声明态配置（未求值）：体检要看 `${VAR}` 原文和 `!!js process.env.X`，不能用已求值的 liveConfig。
   */
  function declaredOf(server) {
    if (server.origin !== 'profile') {
      const record = store.get(server.serverName);
      if (record !== undefined) return record;
    }
    const entry = entryOf(server);
    if (entry !== undefined) return rawConfig(entry);
    return store.get(server.serverName) ?? {};
  }

  /** 声明态配置里已经存在的敏感 header/env 名（说明凭据写在了 profile/patch 里）。 */
  function inlineSecretKeys(server) {
    const declared = declaredOf(server);
    const keys = [];
    for (const source of [declared?.headers, declared?.env]) {
      if (!isPlainObject(source)) continue;
      for (const key of Object.keys(source)) if (SENSITIVE_KEY.test(key)) keys.push(key);
    }
    return keys;
  }

  /** 服务声明的 HTTP 地址（用于 OAuth 发现）；非 http 服务返回 undefined。 */
  function serverUrlOf(server) {
    const entry = entryOf(server);
    const candidates = [entry === undefined ? undefined : liveConfig(entry)?.url, declaredOf(server)?.url];
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && /^https?:\/\//i.test(candidate)) return candidate;
    }
    return undefined;
  }

  /**
   * 续期令牌（只改凭据库，不动连接）。
   *
   * 失败会抛错：调用方决定是回退旧令牌（调用工具）还是记录失败状态（后台续期）。
   *
   * @param {string} serverName - 服务名。
   * @returns {Promise<object>} 续期后的凭据。
   */
  async function refreshTokens(serverName) {
    const credential = credentials.get(serverName);
    if (credential === undefined) throw new ManagerError('credential-missing', `服务 “${serverName}” 还没有保存凭据`);
    if (credential.kind !== 'oauth' || typeof credential.refreshToken !== 'string' || credential.refreshToken === '') {
      throw new ManagerError('credential-not-refreshable', '这条凭据没有 refresh_token，无法自动续期');
    }
    const tokens = await refreshAccessToken(credential, { logger });
    await credentials.patch(serverName, {
      value: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      tokenType: tokens.tokenType,
      scope: tokens.scope ?? credential.scope,
    });
    return credentials.get(serverName);
  }

  /**
   * 续期并重新注入到运行中的连接（定时器 / 面板 / 调用工具前共用）。
   *
   * 令牌换了以后连接还带着旧 Authorization 头，必须重连一次才会用上新的：
   * 受管服务重写条目配置，profile 静态行只改本次运行（与手动授权同一条路径）。
   *
   * @param {string} serverName - 服务名。
   */
  async function renewCredential(serverName) {
    const credential = await refreshTokens(serverName);
    logger.info?.(`[mcp-hub] 已续期 ${serverName} 的 OAuth 令牌`);
    const server = uniqueServers().get(serverName);
    if (server === undefined || server.enabled === false) return;
    // 不等工具就绪：续期紧接着会重探，没必要在这里阻塞几秒等注册表
    await injectCredential(server, credential, { settle: false });
    // 旧 token 撞出的「401 / 无工具」是过期前的结论，换新后补一次探针把面板结论刷新掉
    probeSoon(serverName);
  }

  /** 探针结论是不是「凭据被服务端拒绝」（401 / invalid_token）。 */
  function isAuthRejection(result) {
    if (result?.ok !== false) return false;
    return String(result.errorCode ?? '') === 'http_4xx' && /\b401\b|invalid_token/i.test(String(result.error ?? ''));
  }

  /**
   * 401 之后强制续期一次，不看令牌是否临期。
   *
   * 典型场景：授权服务器续期时漏了 resource/scope，签出来的 token 受众不对，
   * 资源端立刻 401——但令牌本身「还有一小时有效期」，等自然续期永远等不到。
   * 失败或处于冷却期返回 false。
   *
   * @param {string} serverName - 服务名。
   * @returns {Promise<boolean>} 是否续期成功。
   */
  async function renewAfterRejection(serverName) {
    const credential = credentials.get(serverName);
    if (credential?.kind !== 'oauth' || typeof credential.refreshToken !== 'string' || credential.refreshToken === '') return false;
    const last = forcedRenewals.get(serverName);
    if (last !== undefined && Date.now() - last < FORCED_RENEW_COOLDOWN_MS) return false;
    forcedRenewals.set(serverName, Date.now());
    logger.info?.(`[mcp-hub] ${serverName} 的探针被 401 拒绝，强制续期一次后重试`);
    return refresher.run(serverName);
  }

  /** 自动续期调度：定时器、面板轮询、调用工具前都走它（去重 + 冷却 + 状态）。 */
  const refresher = new AutoRefresher({
    // 续期会改凭据库并重连条目，和用户操作共用同一条写队列，避免互相踩
    renew: (serverName) => enqueue(() => renewCredential(serverName)),
    leadMs: REFRESH_LEAD_MS,
    logger,
  });

  /** OAuth 凭据快过期时先续期，再注入（失败不阻塞：用旧 token 试，服务端会 401 提示重新授权）。 */
  async function ensureFreshCredential(serverName) {
    const credential = credentials.get(serverName);
    if (credential === undefined) return undefined;
    if (!refresher.shouldRenew(credential)) return credential;
    try {
      return await refreshTokens(serverName);
    } catch (error) {
      logger.warn?.(`[mcp-hub] 续期 ${serverName} 的令牌失败：${errorText(error)}`);
      return credential;
    }
  }

  /**
   * 把已保存的凭据应用到某条服务上。
   *
   * 受管/市场服务：重新 provision，凭据随 config 注入（持久，重启仍生效）。
   * profile 静态行：只能改本次运行的条目 config（`ctx.loader.update`），重启后失效。
   */
  async function applyAuth(server) {
    const credential = await ensureFreshCredential(server.serverName);
    if (credential === undefined) throw new ManagerError('credential-missing', `服务 “${server.serverName}” 还没有保存凭据`);
    return injectCredential(server, credential);
  }

  /**
   * 启动时把凭据注入到 profile 静态行。
   *
   * 为什么必须做：profile 行由宿主按 patch 创建，插件启动时**不会**重建它，
   * 于是连接里没有 Authorization 头——重启后所有需要授权的 profile 服务一律 401，
   * 而面板上凭据还显示「已配置」，看起来像服务端拒绝了其实有效的令牌。
   * 这里在启动后给每个有凭据的 profile 行补一次注入（本次运行有效，重启会再补）。
   */
  async function injectProfileCredentials() {
    let applied = 0;
    for (const server of uniqueServers().values()) {
      if (isManaged(server)) continue;
      const credential = credentials.get(server.serverName);
      if (credential === undefined) continue;
      if (server.enabled === false) continue;
      try {
        // 不等工具注册：启动阶段只负责把凭据贴上去，真实工具数交给随后的探针
        await injectCredential(server, credential, { settle: false });
        applied += 1;
        // 补一次探针：让面板一开就拿到真实工具数，而不是等用户手动点「探测」
        probeSoon(server.serverName);
      } catch (error) {
        logger.warn?.(`[mcp-hub] profile 行 ${server.serverName} 注入凭据失败：${errorText(error)}`);
      }
    }
    if (applied > 0) logger.info?.(`[mcp-hub] 已向 ${applied} 个 profile 静态行注入保存的凭据`);
    return applied;
  }

  /**
   * 把一条凭据注入到运行中的连接（不刷新令牌本身）。
   *
   * @param {object} server - 清单里的服务对象。
   * @param {object} credential - 已保存的凭据。
   * @param {{settle?: boolean}} [options] - `settle: false` 不等工具注册（启动注入用，避免拖慢初始化）。
   * @returns {Promise<{applied: boolean, persisted: boolean, runtimeOnly: boolean, toolCount: number|undefined}>}
   */
  async function injectCredential(server, credential, options = {}) {
    const waitForTools = options.settle !== false;
    const name = server.serverName;
    if (isManaged(server)) {
      const record = store.get(name);
      if (record === undefined) throw new ManagerError('server-not-managed', `服务 “${name}” 没有受管记录`);
      await provisionEntry(ctx, record, { credential });
      provisionFailures.delete(name);
      const toolCount = waitForTools ? await settleEntry(name, record.enabled !== false) : undefined;
      return { applied: true, persisted: true, runtimeOnly: false, toolCount };
    }
    const entry = entryOf(server);
    const id = entry?.id ?? entry?.options?.id;
    if (id === undefined) throw new ManagerError('server-not-found', `找不到服务 “${name}” 对应的 loader 条目`);
    if (!profileAuthBackup.has(id)) {
      profileAuthBackup.set(id, JSON.parse(JSON.stringify(entry.options?.config ?? {})));
    }
    const live = liveConfig(entry);
    const next = { ...live };
    if (credential.kind === 'header' || credential.kind === 'oauth') {
      next.headers = { ...(live.headers ?? {}), ...credentialHeaders(credential) };
    } else {
      next.env = { ...(live.env ?? {}), [credential.name]: credential.value };
    }
    await ctx.loader.update(id, { config: next });
    // loader.update 返回 ≠ 新配置已生效：宿主重建 fiber 是异步的。
    // 不等这一步，紧接着的探测/调用会带着旧 Authorization 头打过去，
    // 服务端把「旧令牌已失效」报成 401 invalid_token，看起来像新凭据也没用。
    await waitForInjectedAuth(server, credential, waitForTools ? 3000 : 1500);
    const toolCount = waitForTools ? await settleEntry(name, true) : undefined;
    return { applied: true, persisted: false, runtimeOnly: true, toolCount };
  }

  /**
   * 等宿主把刚注入的凭据落到运行配置（`fiber.config`）上。
   *
   * @param {object} server - 清单里的服务对象。
   * @param {object} credential - 刚注入的凭据。
   * @param {number} timeoutMs - 最长等待。
   * @returns {Promise<boolean>} 是否在期限内生效。
   */
  async function waitForInjectedAuth(server, credential, timeoutMs) {
    const expected = credentialHeaders(credential);
    const keys = Object.keys(expected);
    if (keys.length === 0) return true;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const entry = entryOf(server);
      const headers = (entry === undefined ? {} : liveConfig(entry)).headers ?? {};
      if (keys.every((key) => headers[key] === expected[key])) return true;
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    logger.warn?.(`[mcp-hub] ${server.serverName} 的新凭据在 ${timeoutMs}ms 内没落到运行配置，后续探测可能仍带旧令牌`);
    return false;
  }

  /** 按 `server` / `servers` 参数收窄清单；都不传表示全选。 */
  function selectServers(servers, input = {}) {
    let selected = servers;
    if (typeof input.server === 'string' && input.server !== '') {
      const only = resolve(input.server).serverName;
      selected = selected.filter((server) => server.serverName === only);
    }
    if (Array.isArray(input.servers) && input.servers.length > 0) {
      const wanted = new Set(input.servers.map((key) => resolve(key).serverName));
      selected = selected.filter((server) => wanted.has(server.serverName));
    }
    return selected;
  }

  /**
   * 把声明配置里的 `!!js` 表达式摊平成探针能用的真实值。
   *
   * profile 行常写 `url: !!js process.env.AMAP_MCP_URL`、
   * `headers.Authorization: !!js process.env.QCC_AUTH_HEADER`；`fiber.config` 里仍是
   * `{ __jsExpr }` 对象。直接拿去 fetch/spawn 会得到「Failed to parse URL from
   * [object Object]」或 401（凭据头变成 `[object Object]`），看起来像服务坏了。
   */
  function resolveProbeRecord(record, serverName) {
    const { record: resolved, unresolved } = resolveRecordExpressions(record);
    if (unresolved.length > 0) {
      const paths = unresolved
        .map((item) => `${item.path}（${truncate(item.expression, 120)}）`)
        .join('、');
      throw new ManagerError(
        'probe-unresolved-expression',
        `${serverName} 的配置含无法求值的 !!js 表达式：${paths}。`
        + '探针只认 process.env.NAME / process.env.NAME ?? "默认值" / 字符串字面量；'
        + '请把该字段改成这几种形式，或改用受管记录（写真实值）后再探测。',
      );
    }
    return resolved;
  }

  /** 从服务条目/记录构造探针输入。 */
  /**
   * 授权变更后异步补一次探针：既刷新「探测失败 / 无工具」这类旧结论，
   * 也顺带把新凭据的真实可用性暴露出来。失败静默——探针本身会写历史。
   */
  /** 授权状态快照（不含明文）：vault 视图 + scope 诊断 + 续期状态 + 是否支持浏览器授权。 */
  function authSnapshot(server) {
    const stored = credentials.get(server.serverName);
    // 面板每 15s 轮询一次：打开 MCP 中心就把临期/过期的令牌续掉（后台执行，
    // 下一次轮询就能看到新的有效期，不用等用户去点「重新授权」）。
    if (stored !== undefined && config.autoRefresh !== false) refresher.ensure(server.serverName, stored);
    return {
      ...credentialView(stored),
      // 续期判定与 UI 同源：expiring / expired 时面板直接说明「正在自动续期」
      freshness: credentialFreshness(stored, { leadMs: REFRESH_LEAD_MS }),
      refresh: refresher.statusOf(server.serverName),
      // JWT 里的 scope 声明（只有 oauth 凭据有），用于把 401 的原因说清楚
      tokenScope: stored?.kind === 'oauth' ? decodeJwtScope(stored.value) : undefined,
      scopeInfo: prefs.server(server.serverName)?.scopeInfo,
      inline: inlineSecretKeys(server),
      oauthSupported: serverUrlOf(server) !== undefined,
      oauthUrl: serverUrlOf(server),
    };
  }

  function probeSoon(serverName) {
    const timer = setTimeout(() => {
      try {
        manager?.probe?.(serverName).catch(() => {});
      } catch {
        /* 忽略 */
      }
    }, 60);
    timer.unref?.();
  }

  function probeTarget(server) {
    if (isManaged(server)) {
      const record = recordOf(server);
      if (record === undefined) throw new ManagerError('not-managed', `${server.serverName} 没有受管记录，无法探测`);
      return resolveProbeRecord(record, server.serverName);
    }
    const entry = entryOf(server);
    if (entry === undefined) throw new ManagerError('entry-missing', `${server.serverName} 的 loader 条目不存在`);
    const resolved = liveConfig(entry);
    if (typeof resolved.serverName !== 'string') throw new ManagerError('probe-unsupported', '无法读取该条目的运行配置');
    return resolveProbeRecord(resolved, server.serverName);
  }

  const manager = {
    config,
    store,
    /** 启动初始化（幂等）。 */
    init,
    /** 原始清单（含内部字段，供 Web UI / 测试使用）。 */
    snapshot,
    /** 面向工具的精简清单（过滤 query/status）。 */
    list(options = {}) {
      const { servers, summary } = snapshot();
      const query = typeof options.query === 'string' ? options.query.trim().toLowerCase() : '';
      const status = typeof options.status === 'string' ? options.status : '';
      const filtered = servers.filter((server) => {
        if (status !== '' && server.status !== status) return false;
        if (query === '') return true;
        return server.serverName.toLowerCase().includes(query)
          || server.id.toLowerCase().includes(query)
          || server.transport.includes(query)
          || (server.endpoint ?? '').toLowerCase().includes(query);
      });
      return { servers: filtered, summary, storePath: store.path };
    },
    /** 按应用聚合的服务分组（含每组健康计数）。 */
    apps() {
      const { servers, summary } = snapshot();
      const apps = groupServersByApp(servers);
      return { apps, summary, appCount: apps.length };
    },
    /**
     * 标签分面计数：让「交叉筛选」在界面上看得出来。
     *
     * 标签筛选是「与」（选了内网+研发 → 同时带两个标签）。但如果每个标签旁边显示的
     * 是全局个数，用户点了标签之后数字不变，就以为不支持交叉。所以这里按分面口径算：
     * 每个标签显示「在当前其它筛选条件下，再加它之后还剩几个」。
     *
     * @param {object} [options]
     * @param {string[]} [options.selected] - 已选中的标签。
     * @param {string} [options.status] - 状态筛选（基线条件）。
     * @param {string} [options.origin] - 来源筛选（基线条件）。
     * @param {string} [options.app] - 分组筛选（基线条件）。
     * @returns {object} `{ facets: [{ tag, count }] }`
     */
    tagFacets(options = {}) {
      const { servers } = snapshot();
      const selected = Array.isArray(options.selected) ? options.selected : [];
      const status = typeof options.status === 'string' ? options.status : '';
      const origin = typeof options.origin === 'string' ? options.origin : '';
      const app = typeof options.app === 'string' ? options.app : '';
      const facets = facetTagCounts(servers, {
        selected,
        baseFilter: (server) => {
          if (status !== '' && server.status !== status) return false;
          if (origin !== '' && server.origin !== origin) return false;
          // 用 server.app.id（清单里已经算好，含手动指定与同厂商合并），
          // 不要重新 detectVendor——那样会漏掉 manual/siblings，和界面上的分组对不上。
          if (app !== '' && server.app?.id !== app) return false;
          return true;
        },
      });
      return { facets };
    },
    inspect(key) {
      const server = resolve(key);
      return { server, tools: server.tools };
    },
    /**
     * 工具目录：跨服务搜索 MCP 工具（默认不含参数 schema，避免一次返回过大）。
     *
     * @param {object} [options]
     * @param {string} [options.query] - 按工具名/服务名/描述过滤。
     * @param {string} [options.server] - 只看某个服务（服务名/条目 id/唯一子串）。
     * @param {boolean} [options.includeSchema] - 是否带 parameters（JSON Schema）。
     * @param {number} [options.limit] - 最多返回多少条（默认 500，上限 2000）。
     * @returns {object} { total, returned, truncated, tools, servers }
     */
    toolCatalog(options = {}) {
      const query = typeof options.query === 'string' ? options.query.trim().toLowerCase() : '';
      const onlyServer = typeof options.server === 'string' && options.server.trim() !== ''
        ? resolve(options.server).serverName
        : undefined;
      const includeSchema = options.includeSchema === true;
      const limit = Number.isFinite(options.limit)
        ? Math.min(Math.max(Math.trunc(options.limit), 1), 2000)
        : 500;
      const servers = uniqueServers();
      const tools = [];
      for (const schema of mcpSchemas()) {
        const serverName = serverNameOfTool(schema.name, servers.keys());
        if (onlyServer !== undefined && serverName !== onlyServer) continue;
        const toolName = schema.name.slice(`mcp__${serverName}__`.length);
        const description = truncate(schema.description, TOOL_DESC_LIMIT);
        if (query !== '') {
          const haystack = `${serverName} ${toolName} ${description}`.toLowerCase();
          if (!haystack.includes(query)) continue;
        }
        tools.push({
          serverName,
          toolName,
          publicName: schema.name,
          description,
          ...(includeSchema ? { parameters: isPlainObject(schema.parameters) ? schema.parameters : {} } : {}),
        });
      }
      tools.sort((a, b) => a.serverName.localeCompare(b.serverName) || a.toolName.localeCompare(b.toolName));
      const sliced = tools.slice(0, limit);
      return {
        total: tools.length,
        returned: sliced.length,
        truncated: tools.length > sliced.length,
        tools: sliced,
        servers: [...servers.values()].map((server) => ({
          serverName: server.serverName,
          status: server.status,
          enabled: server.enabled,
          toolCount: server.toolCount,
        })),
      };
    },
    /** 单个工具的完整定义（含 JSON Schema 与示例参数）。 */
    toolDetail(serverKey, toolName) {
      const server = resolve(serverKey);
      const target = resolveTool(ctx, server.serverName, toolName);
      return {
        serverName: server.serverName,
        toolName: target.toolName,
        publicName: target.publicName,
        description: target.description,
        parameters: target.parameters,
        sampleArguments: sampleArgumentsFromSchema(target.parameters),
        status: server.status,
        enabled: server.enabled,
      };
    },
    /**
     * 试用一个 MCP 工具：走宿主 `ctx.tools.execute()`，不绕过任何 guard/审批。
     *
     * @param {object} input
     * @param {string} input.server - 服务名/条目 id/唯一子串。
     * @param {string} input.tool - 工具名。
     * @param {unknown} [input.arguments] - 参数对象。
     * @param {number} [input.timeoutMs] - 超时（默认 30s，上限 120s）。
     * @param {boolean} [input.dryRun] - 只校验不执行。
     * @returns {Promise<object>} 折叠后的调用结果。
     */
    async invokeTool(input = {}) {
      const server = resolve(input.server);
      // 调用前兜底：令牌临期/过期就先续掉再发请求，别让一次调用白跑一趟 401。
      // 续期失败不打断调用——由服务端返回的 401 把真实原因暴露出来。
      if (config.autoRefresh !== false && refresher.shouldRenew(credentials.get(server.serverName))) {
        try {
          await refresher.run(server.serverName);
        } catch (error) {
          logger.warn?.(`[mcp-hub] 调用前续期 ${server.serverName} 失败：${errorText(error)}`);
        }
      }
      return runTool(ctx, {
        serverName: server.serverName,
        toolName: input.tool,
        arguments: input.arguments,
        timeoutMs: input.timeoutMs,
        dryRun: input.dryRun === true,
      });
    },
    /**
     * 修复损坏的受管存储：坏文件改名备份 → 重置为空 → 写回。
     * 仅在 store.loadError 存在时有意义；正常时也可用于清空重建（backup=false 会直接删）。
     */
    async repairStore(options = {}) {
      return enqueue(async () => {
        const result = await store.repair({ backup: options.backup !== false });
        provisionFailures.clear();
        return { ...result, storePath: store.path, servers: store.list().length };
      });
    },
    /**
     * 重命名/归并一个应用分组：对该组内全部服务写入 prefs.app 覆盖。
     *
     * @param {string} appKey - 应用 id 或应用名（state.apps[].id / name）。
     * @param {string|null} name - 新应用名；null/空串表示清除覆盖、恢复自动识别。
     * @returns {Promise<object>} { appId, name, updated, apps }
     */
    async renameApp(appKey, name) {
      return enqueue(async () => {
        if (typeof appKey !== 'string' || appKey.trim() === '') {
          throw new ManagerError('invalid-app', '缺少应用 id 或名称');
        }
        const { apps } = manager.apps();
        const group = apps.find((app) => app.id === appKey.trim() || app.name === appKey.trim());
        if (group === undefined) throw new ManagerError('app-not-found', `找不到应用分组：${appKey}`);
        const nextName = typeof name === 'string' && name.trim() !== '' ? name.trim() : null;
        const names = group.serverNames;
        const nameSet = new Set(names);
        await prefs.mutate((draft) => {
          for (const [serverName, meta] of Object.entries(draft.servers)) {
            if (!nameSet.has(serverName)) continue;
            const merged = applyPrefsPatch(meta, { app: nextName });
            if (Object.keys(merged).length === 0) delete draft.servers[serverName];
            else draft.servers[serverName] = merged;
          }
          // 还没有 prefs 记录的服务也要写入覆盖
          for (const serverName of names) {
            if (Object.hasOwn(draft.servers, serverName)) continue;
            const merged = applyPrefsPatch(undefined, { app: nextName });
            if (Object.keys(merged).length > 0) draft.servers[serverName] = merged;
          }
          return null;
        });
        const fresh = manager.apps();
        return {
          appId: group.id,
          name: nextName,
          updated: names.length,
          apps: fresh.apps,
        };
      });
    },
    /** 偏好与探针历史快照。 */
    prefsView() {
      return { path: prefs.path, ...prefs.snapshot() };
    },
    /** 合并式更新某服务的偏好（pinned / tags / note；null 清除）。 */
    async patchPrefs(serverKey, patch) {
      const server = resolve(serverKey);
      const next = await prefs.patchServer(server.serverName, patch);
      return { serverName: server.serverName, prefs: next ?? {} };
    },
    /** 更新 UI 级偏好（目前只有 autoProbe）。 */
    async setUiPrefs(patch) {
      return prefs.setUi(patch);
    },
    /** 启用/停用：受管记录持久化 + 重建条目；profile 行只改运行时。 */
    /** 某条服务的授权状态（不含明文）。 */
    authView(serverKey) {
      const server = resolve(serverKey);
      return { serverName: server.serverName, origin: server.origin, ...authSnapshot(server), path: credentials.path };
    },

    /** 保存手动授权凭据并立即应用。 */
    async authSet(serverKey, input) {
      const server = resolve(serverKey);
      const view = await credentials.set(server.serverName, input);
      refresher.reset(server.serverName);
      try {
        const applied = await enqueue(() => applyAuth(server));
        if (applied?.applied !== false) probeSoon(server.serverName);
        return { saved: view, ...applied };
      } catch (error) {
        // 凭据保留：用户改完配置可以重试，不必重新粘贴 token
        return { saved: view, applied: false, error: errorText(error) };
      }
    },

    /** 清除授权并撤销注入。 */
    async authClear(serverKey) {
      const server = resolve(serverKey);
      const name = server.serverName;
      const removed = await credentials.clear(name);
      refresher.reset(name);
      if (isManaged(server)) {
        const record = store.get(name);
        if (record !== undefined) {
          await enqueue(async () => {
            await provisionEntry(ctx, record);
            provisionFailures.delete(name);
          });
        }
        return { ...removed, applied: true, runtimeOnly: false };
      }
      const entry = entryOf(server);
      const id = entry?.id ?? entry?.options?.id;
      if (id !== undefined && profileAuthBackup.has(id)) {
        const original = profileAuthBackup.get(id);
        profileAuthBackup.delete(id);
        try {
          await ctx.loader.update(id, { config: original });
        } catch (error) {
          return { ...removed, applied: false, error: errorText(error) };
        }
      }
      return { ...removed, applied: true, runtimeOnly: true };
    },


    /** 一键 OAuth 授权：打开浏览器，本地回环接收回调（异步完成，用 oauthStatus 轮询）。 */
    async oauthStart(serverKey, input = {}) {
      const server = resolve(serverKey);
      const name = server.serverName;
      const serverUrl = serverUrlOf(server);
      if (serverUrl === undefined) {
        throw new ManagerError('oauth-unsupported', `服务 “${name}” 不是 HTTP 服务，无法用浏览器授权；stdio 服务请点「手动填写」用环境变量方式`);
      }
      for (const [id, item] of oauthFlows) if (Date.now() - item.createdAt > OAUTH_FLOW_TTL) oauthFlows.delete(id);
      const previous = [...oauthFlows.values()].find((item) => item.serverName === name && item.status === 'pending');
      if (previous !== undefined) {
        previous.flow.cancel('被新的授权请求取代');
        oauthFlows.delete(previous.id);
      }
      const flow = await startAuthFlow({
        serverUrl,
        issuer: typeof input.issuer === 'string' ? input.issuer : undefined,
        scope: typeof input.scope === 'string' ? input.scope : undefined,
        // 授权完成后让回调页自动跳回 DSH（浏览器里打开 DSH 的情况）
        origin: typeof input.origin === 'string' && /^https?:\/\//.test(input.origin)
          ? input.origin.slice(0, 300)
          : undefined,
        logger,
      });
      const id = randomBytes(6).toString('hex');
      const record = {
        id,
        serverName: name,
        status: 'pending',
        createdAt: Date.now(),
        authorizeUrl: flow.authorizeUrl,
        redirectUri: flow.redirectUri,
        issuer: flow.issuer,
        flow,
      };
      oauthFlows.set(id, record);
      if (config.openBrowser !== false) openExternal(flow.authorizeUrl, logger);
      flow.result
        .then(async (tokens) => {
          await credentials.set(name, {
            kind: 'oauth',
            value: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            expiresAt: tokens.expiresAt,
            tokenType: tokens.tokenType,
            tokenEndpoint: tokens.tokenEndpoint,
            clientId: tokens.clientId,
            clientSecret: tokens.clientSecret,
            authMethod: tokens.authMethod,
            issuer: tokens.issuer,
            scope: tokens.scope,
            resource: serverUrl,
          });
          record.status = 'done';
          refresher.reset(name);
          // 桌面端：把 DSH 窗口拉回前台，省掉「切回应用」这一步
          if (config.focusAppOnAuth !== false) activateApplication(config.appName, logger);
          // 记录「授权服务器实际签发的 scope」与「资源端要求的 scope」，
          // 不一致时 UI 可以直接把原因说清楚，而不是让用户猜 401。
          try {
            await prefs.patchServer(name, {
              scopeInfo: {
                granted: decodeJwtScope(tokens.accessToken) ?? tokens.scope ?? '',
                required: flow.scope ?? '',
              },
            });
          } catch {
            /* 诊断信息写失败不影响授权本身 */
          }
          try {
            record.applied = await enqueue(() => applyAuth(server));
            if (record.applied?.applied !== false) probeSoon(name);
          } catch (error) {
            record.applied = { applied: false, error: errorText(error) };
          }
        })
        .catch((error) => {
          record.status = 'failed';
          record.error = errorText(error);
        });
      return { flowId: id, authorizeUrl: flow.authorizeUrl, redirectUri: flow.redirectUri, issuer: flow.issuer };
    },

    /** 查询一键授权进度。 */
    oauthStatus(flowId) {
      const record = oauthFlows.get(flowId);
      if (record === undefined) return { flowId, status: 'unknown' };
      return {
        flowId,
        serverName: record.serverName,
        status: record.status,
        error: record.error,
        applied: record.applied,
        authorizeUrl: record.authorizeUrl,
        view: record.status === 'done' ? credentialView(credentials.get(record.serverName)) : undefined,
      };
    },

    /** 取消进行中的一键授权（关闭回环端口）。 */
    oauthCancel(flowId) {
      const record = oauthFlows.get(flowId);
      if (record === undefined) return { flowId, status: 'unknown' };
      record.flow.cancel('用户取消了授权');
      record.status = 'failed';
      record.error = '用户取消了授权';
      return { flowId, status: 'failed', error: record.error };
    },

    /** 停掉定时续期（插件卸载时由 apply 的 effect 调用）。 */
    stopAutoRefresh() {
      stopAutoRefresh();
    },

    async setEnabled(key, enabled) {
      return enqueue(async () => {
        const server = resolve(key);
        const next = Boolean(enabled);
        if (isManaged(server)) {
          const record = recordOf(server);
          if (record === undefined) throw new ManagerError('not-managed', `${server.serverName} 没有受管记录`);
          const updated = { ...record, enabled: next };
          await store.mutate((draft) => {
            draft.servers[server.serverName] = { ...updated };
            return null;
          });
          try {
            await provisionEntry(ctx, updated, { credential: credentials.get(updated.serverName) });
            provisionFailures.delete(server.serverName);
          } catch (error) {
            provisionFailures.set(server.serverName, errorText(error));
            throw error;
          }
          const toolCount = await settleEntry(server.serverName, next);
          const fresh = resolve(server.serverName);
          return { changed: server.enabled !== next, persisted: true, toolCount, server: fresh };
        }

        const entry = entryOf(server);
        if (entry === undefined) throw new ManagerError('entry-missing', `${server.serverName} 的 loader 条目不存在`);
        const before = !entry.disabled;
        if (before === next) {
          if (next && server.loaded === false) {
            await ctx.loader.update(entry.id ?? entry.options?.id, { disabled: false });
            await waitForEntryState(ctx, entry.id ?? entry.options?.id, (candidate) => candidate.fiber !== undefined);
            return { changed: true, persisted: false, retried: true, server: resolve(server.serverName) };
          }
          return { changed: false, persisted: false, server };
        }
        await ctx.loader.update(entry.id ?? entry.options?.id, { disabled: !next });
        await waitForEntryState(ctx, entry.id ?? entry.options?.id, (candidate) => (next ? candidate.fiber !== undefined : candidate.disabled === true));
        const toolCount = toolsOfServer(ctx, server.serverName, toolSchemas(ctx)).length;
        return { changed: true, persisted: false, toolCount, server: resolve(server.serverName) };
      });
    },
    /** 新增受管连接（默认持久化）。 */
    async add(input, options = {}) {
      return enqueue(async () => {
        const record = normalizeRecord(input, { source: 'managed' });
        const persist = options.persist !== false;
        const existingProfile = snapshot().servers.find(
          (server) => server.serverName === record.serverName && server.origin === 'profile' && !server.id.startsWith(ENTRY_PREFIX),
        );
        if (existingProfile !== undefined) {
          throw new ManagerError(
            'server-name-conflict',
            `serverName “${record.serverName}” 已被 profile 条目 ${existingProfile.id} 使用；请换一个 serverName，或用 mcp_manager_update 只做运行时修改。`,
          );
        }
        const existingManaged = store.has(record.serverName);
        if (persist) {
          await store.mutate((draft) => {
            const now = Date.now();
            const previous = draft.servers[record.serverName];
            draft.servers[record.serverName] = {
              ...record,
              createdAt: previous?.createdAt ?? now,
              updatedAt: now,
            };
            return null;
          });
        }
        try {
          await provisionEntry(ctx, record, { credential: credentials.get(record.serverName) });
          provisionFailures.delete(record.serverName);
        } catch (error) {
          provisionFailures.set(record.serverName, errorText(error));
          if (persist) {
            // 接入失败时保留记录（用户可在 UI 里改配置重试），但把错误抛给调用方
            throw error;
          }
          throw error;
        }
        const toolCount = record.enabled === false ? 0 : await settleEntry(record.serverName, true);
        return {
          updated: existingManaged,
          persisted: persist,
          toolCount,
          server: resolve(record.serverName),
          storePath: store.path,
        };
      });
    },
    /** 修改一条连接：受管记录持久化重建；profile 行只改运行时配置。 */
    async update(key, patch) {
      return enqueue(async () => {
        const server = resolve(key);
        if (!isPlainObject(patch)) throw new ManagerError('invalid-config', 'patch 必须是对象');
        if (isManaged(server)) {
          const record = recordOf(server);
          if (record === undefined) throw new ManagerError('not-managed', `${server.serverName} 没有受管记录`);
          const effectivePatch = isPlainObject(patch) ? { ...patch } : {};
          // 空字符串 url 表示「保持原值」（UI 在 urlMasked 时会留空提交）
          if (effectivePatch.url === '') delete effectivePatch.url;
          const merged = { ...record, ...effectivePatch, serverName: record.serverName };
          // reconnect 是嵌套对象：允许只改一个字段，做浅合并而不是整体覆盖
          if (isPlainObject(patch.reconnect) && isPlainObject(record.reconnect)) {
            merged.reconnect = { ...record.reconnect, ...patch.reconnect };
          }
          // 密钥三态：null / deleteHeaders / deleteEnv = 删除；缺省 = 保留；字符串对象 = 覆盖
          if (patch.headers === null || patch.deleteHeaders === true) delete merged.headers;
          if (patch.env === null || patch.deleteEnv === true) delete merged.env;
          delete merged.deleteHeaders;
          delete merged.deleteEnv;
          const normalized = normalizeRecord(merged, { source: 'managed' });
          await store.mutate((draft) => {
            draft.servers[server.serverName] = { ...normalized, createdAt: record.createdAt ?? Date.now(), updatedAt: Date.now() };
            return null;
          });
          try {
            await provisionEntry(ctx, normalized, { credential: credentials.get(normalized.serverName) });
            provisionFailures.delete(server.serverName);
          } catch (error) {
            provisionFailures.set(server.serverName, errorText(error));
            throw error;
          }
          const toolCount = normalized.enabled === false ? 0 : await settleEntry(server.serverName, true);
          return { persisted: true, server: resolve(server.serverName), toolCount };
        }

        const entry = entryOf(server);
        if (entry === undefined) throw new ManagerError('entry-missing', `${server.serverName} 的 loader 条目不存在`);
        const previous = rawConfig(entry);
        const nextConfig = { ...previous };
        for (const [field, value] of Object.entries(patch)) {
          if (value === undefined || field === 'serverName' || field === 'enabled' || field === 'persist') continue;
          if (field === 'deleteHeaders' || field === 'deleteEnv') continue;
          if (field === 'url' && value === '') continue; // 留空 = 保持原值
          if (value === null) {
            delete nextConfig[field];
            continue;
          }
          if (field === 'reconnect' && isPlainObject(value) && isPlainObject(nextConfig.reconnect)) {
            nextConfig.reconnect = { ...nextConfig.reconnect, ...value };
            continue;
          }
          nextConfig[field] = value;
        }
        if (patch.deleteHeaders === true) delete nextConfig.headers;
        if (patch.deleteEnv === true) delete nextConfig.env;
        await ctx.loader.update(entry.id ?? entry.options?.id, { config: nextConfig });
        return {
          persisted: false,
          warning: '这是 profile 静态声明的行：修改只在本次运行生效；需要持久化请用 mcp_manager_export 导出 patch。',
          server: resolve(server.serverName),
        };
      });
    },
    /** 移除：受管 → 删记录+条目；profile → 仅运行时移除。 */
    async remove(key) {
      return enqueue(async () => {
        const server = resolve(key);
        if (isManaged(server)) {
          await store.mutate((draft) => {
            delete draft.servers[server.serverName];
            return null;
          });
          const removed = await removeEntry(ctx, server.serverName);
          provisionFailures.delete(server.serverName);
          // 市场溯源要和记录一起清：留着的话市场页会一直把这条算成「已安装」
          // （`marketUninstall` 里也是这么做的，走清单删除同样要清）。
          await prefs.patchServer(server.serverName, { market: null }).catch(() => {});
          return {
            removed: true, // 受管记录已删除（条目可能本来就不存在）
            entryRemoved: removed.removed === true,
            persisted: true,
            serverName: server.serverName,
          };
        }
        const entry = entryOf(server);
        if (entry === undefined) return { removed: false, persisted: false, serverName: server.serverName };
        await ctx.loader.remove(entry.id ?? entry.options?.id);
        // 静态行也可能带市场溯源（老版本安装落到 profile 的情况）：同样清掉，
        // 否则同名服务下次出现时，这条残留标记会让市场页又把它算成「已安装」。
        await prefs.patchServer(server.serverName, { market: null }).catch(() => {});
        return {
          removed: true,
          persisted: false,
          warning: '这是 profile 静态声明的行：仅本次运行移除，重启后会恢复；需要持久删除请改 profile 的 cordis.patch.yml。',
          serverName: server.serverName,
        };
      });
    },
    /** MCP 握手探针（不修改任何东西）。 */
    probe(key, options = {}) {
      const server = resolve(key);
      const cacheKey = server.serverName;
      if (probeInFlight.has(cacheKey)) return probeInFlight.get(cacheKey);
      const promise = withProbeSlot(async () => {
        const target = probeTarget(server);
        const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.min(Math.max(options.timeoutMs, 1000), 60000) : undefined;
        const probeOptions = timeoutMs === undefined ? {} : { timeoutMs };
        let result = await probeRecord(target, probeOptions);
        // 401 说明手里这个 token 服务端不认：如果它是可续期的 OAuth 凭据，
        // 先换一个再探一次。否则用户只能看到「token 还有一小时有效期却一直 401」。
        if (isAuthRejection(result) && await renewAfterRejection(server.serverName)) {
          result = await probeRecord(probeTarget(server), probeOptions);
        }
        const output = {
          serverName: server.serverName,
          transport: server.transport,
          ok: result.ok === true,
          reachable: result.ok === true,
          latencyMs: result.latencyMs ?? 0,
          ...(Number.isFinite(result.toolCount) ? { toolCount: result.toolCount } : {}),
          ...(result.protocolVersion !== undefined ? { protocolVersion: String(result.protocolVersion) } : {}),
          ...(result.serverInfo !== undefined ? { serverInfo: result.serverInfo } : {}),
          ...(result.serverInfo?.name !== undefined ? { serverNameRemote: String(result.serverInfo.name) } : {}),
          ...(Array.isArray(result.tools) ? { tools: result.tools } : {}),
          ...(result.error !== undefined ? { error: String(result.error) } : {}),
          ...(result.errorCode !== undefined ? { errorCode: String(result.errorCode) } : {}),
          ...(result.warning !== undefined ? { warning: String(result.warning) } : {}),
          ...(result.stderr !== undefined ? { stderr: String(result.stderr) } : {}),
          ...(Number.isInteger(result.exitCode) ? { exitCode: result.exitCode } : {}),
        };
        if (options.persist !== false) {
          const recorded = await recordProbeHistory(output);
          if (recorded !== undefined) output.history = recorded.history;
        }
        return output;
      }).finally(() => probeInFlight.delete(cacheKey));
      probeInFlight.set(cacheKey, promise);
      return promise;
    },
    /**
     * 批量探针：默认探测所有已启用的服务（按 serverName 去重）。
     *
     * @param {object} [options]
     * @param {string[]} [options.servers] - 指定服务/条目 key 列表。
     * @param {boolean} [options.includeDisabled] - 为 true 时连停用服务也探（默认跳过）。
     * @param {number} [options.concurrency] - 并发（默认 3，上限 8）。
     * @param {number} [options.timeoutMs] - 单个探针超时。
     * @returns {Promise<object>} { total, ok, failed, results }
     */
    async probeMany(options = {}) {
      let targets;
      if (Array.isArray(options.servers) && options.servers.length > 0) {
        const seen = new Set();
        targets = [];
        for (const key of options.servers) {
          const server = resolve(key);
          if (seen.has(server.serverName)) continue;
          seen.add(server.serverName);
          targets.push(server);
        }
      } else {
        targets = [...uniqueServers().values()].filter((server) => options.includeDisabled === true || server.enabled);
      }
      const concurrency = Number.isFinite(options.concurrency)
        ? Math.min(Math.max(Math.trunc(options.concurrency), 1), 8)
        : 3;
      const results = new Array(targets.length);
      let cursor = 0;
      const worker = async () => {
        while (cursor < targets.length) {
          const index = cursor;
          cursor += 1;
          const server = targets[index];
          try {
            results[index] = await manager.probe(server.serverName, { timeoutMs: options.timeoutMs });
          } catch (error) {
            results[index] = {
              serverName: server.serverName,
              transport: server.transport,
              ok: false,
              reachable: false,
              latencyMs: 0,
              error: errorText(error),
              errorCode: 'probe-failed',
            };
            await recordProbeHistory(results[index]);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(targets.length, 1)) }, worker));
      const ok = results.filter((result) => result?.ok === true).length;
      return { total: results.length, ok, failed: results.length - ok, results };
    },
    /** 扫描本机其它 MCP 客户端配置（只读，不回显凭据），并标注与现有服务的冲突。 */
    async scan(options = {}) {
      const result = await scanImports(options);
      for (const source of result.sources) {
        if (typeof source?.file === 'string' && source.file !== '') trustedImportFiles.add(source.file);
      }
      const known = new Map(snapshot().servers.map((server) => [server.serverName, server.origin]));
      return {
        ...result,
        candidates: result.candidates.map((candidate) => {
          const origin = known.get(candidate.serverName);
          return origin === undefined
            ? candidate
            : { ...candidate, conflict: true, conflictWith: origin };
        }),
      };
    },
    /**
     * 从 JSON/文件导入。先给出「计划」（新增 / 冲突），确认后再写。
     *
     * `options.onConflict`：
     *   - `skip`（默认）：跳过同名条目；
     *   - `overwrite`：覆盖受管记录（profile 静态行不允许覆盖，会跳过并说明）；
     *   - `rename`：自动改名为 `<name>-2`、`<name>-3`… 后导入。
     */
    async import(input, options = {}) {
      if (isPlainObject(input) && typeof input.file === 'string' && input.file !== '' && !trustedImportFiles.has(input.file)) {
        throw new ManagerError(
          'import-file-untrusted',
          '只允许导入本会话扫描到的客户端配置文件：请先调用 mcp_manager_scan（面板里点「扫描本机配置」），再传它返回的 file 路径。',
        );
      }
      const parsed = await readImportSource(input);
      const known = new Map(snapshot().servers.map((server) => [server.serverName, server.origin]));
      const records = Object.values(parsed.records);

      if (options.apply !== true) {
        return {
          preview: true,
          records: records.map((record) => {
            const conflict = known.get(record.serverName);
            return {
              serverName: record.serverName,
              transport: record.transport,
              endpoint: endpointOf(record) || undefined,
              hasSecrets: record.headers !== undefined || record.env !== undefined,
              ...(conflict !== undefined ? { conflict } : {}),
            };
          }),
          errors: parsed.errors,
          skipped: parsed.skipped,
        };
      }

      const onConflict = ['skip', 'overwrite', 'rename'].includes(options.onConflict) ? options.onConflict : 'skip';
      const enabled = options.enabled !== false;
      const imported = [];
      const skipped = [...parsed.skipped];
      const errors = [...parsed.errors];
      const uniqueName = (base) => {
        for (let index = 2; index < 100; index += 1) {
          const candidate = `${base}-${index}`.slice(0, 32);
          if (!known.has(candidate)) return candidate;
        }
        throw new ManagerError('rename-exhausted', `无法为 ${base} 生成不冲突的服务名`);
      };

      for (const record of records) {
        const conflict = known.get(record.serverName);
        try {
          if (conflict === undefined) {
            const added = await manager.add({ ...record, enabled }, { persist: true });
            imported.push({ serverName: record.serverName, toolCount: added.toolCount, updated: false });
            known.set(record.serverName, 'managed');
            continue;
          }
          if (onConflict === 'skip') {
            skipped.push(`${record.serverName}（已存在：${conflict}）`);
            continue;
          }
          if (onConflict === 'overwrite') {
            if (conflict !== 'managed') {
              skipped.push(`${record.serverName}（profile 静态声明不允许被导入覆盖）`);
              continue;
            }
            const updated = await manager.update(record.serverName, { ...record, enabled });
            imported.push({ serverName: record.serverName, toolCount: updated.toolCount ?? 0, updated: true });
            continue;
          }
          // rename
          const renamed = uniqueName(record.serverName);
          const added = await manager.add({ ...record, serverName: renamed, enabled }, { persist: true });
          imported.push({ serverName: renamed, toolCount: added.toolCount, updated: false });
          known.set(renamed, 'managed');
        } catch (error) {
          errors.push(`${record.serverName}: ${errorText(error)}`);
        }
      }
      return { preview: false, imported, errors, skipped };
    },
    /**
     * 导出：patch（cordis.patch.yml）/ json（mcpServers）/ markdown（清单）/ diagnostics（诊断报告）。
     *
     * 选择范围：`server` 单个服务；`servers` 多个服务（服务名/条目 id）；都不传则导出全部。
     */
    async export(input = {}) {
      const format = ['json', 'markdown', 'diagnostics'].includes(input.format) ? input.format : 'patch';
      const { servers, summary } = snapshot();
      const redact = input.redact !== false;

      if (format === 'diagnostics') {
        const text = exportDiagnostics({
          servers,
          summary,
          prefs: prefs.snapshot(),
          storePath: store.path,
          prefsPath: prefs.path,
          provisionFailures: Object.fromEntries(provisionFailures),
          generatedAt: new Date().toISOString(),
        });
        return { format, content: text, warnings: [], recordCount: servers.length };
      }

      let selected = servers;
      if (typeof input.server === 'string' && input.server !== '') {
        const only = resolve(input.server).serverName;
        selected = servers.filter((server) => server.serverName === only);
      }
      if (Array.isArray(input.servers) && input.servers.length > 0) {
        const wanted = new Set(input.servers.map((key) => resolve(key).serverName));
        selected = selected.filter((server) => wanted.has(server.serverName));
      }
      const selectionWarnings = [];
      if (format === 'patch' && input.includeProfile !== true) {
        const profileRows = selected.filter((server) => server.origin === 'profile');
        if (profileRows.length > 0) {
          selectionWarnings.push(
            `patch 导出默认只含受管记录：已跳过 ${profileRows.length} 个 profile 静态行`
            + '（它们已经在 cordis.patch.yml 里，再 insert 会产生重复 loader id）。需要覆盖式片段请传 includeProfile=true。',
          );
        }
        selected = selected.filter((server) => server.origin === 'managed');
      }
      const { records, warnings } = collectExportRecords(selected, {
        records: store.list(),
        entryOf,
      });
      if (format === 'json') {
        const out = exportMcpServersJson(records, { redact });
        return { format, content: out.json, warnings: [...selectionWarnings, ...warnings, ...out.warnings], recordCount: records.length };
      }
      if (format === 'markdown') {
        const out = exportMarkdown(selected, summary);
        return { format, content: out, warnings: [...selectionWarnings, ...warnings], recordCount: records.length };
      }
      const out = exportPatchYaml(records, { redact });
      return { format, content: out.yaml, warnings: [...selectionWarnings, ...warnings, ...out.warnings], recordCount: records.length };
    },
    /** 编辑表单用的配置视图：非敏感字段给原值，凭据只给 key 列表。 */
    configForEdit(key) {
      const server = resolve(key);
      const view = {
        id: server.id,
        serverName: server.serverName,
        origin: server.origin,
        transport: server.transport,
        enabled: server.enabled,
        toolCallTimeoutMs: undefined,
        hasHeaders: false,
        headerKeys: [],
        hasEnv: false,
        envKeys: [],
        advanced: {},
      };
      const record = isManaged(server) ? recordOf(server) : undefined;
      const source = record ?? (entryOf(server) ? liveConfig(entryOf(server)) : undefined);
      if (source !== undefined) {
        if (source.transport === 'streamable-http') {
          if (typeof source.url === 'string') {
            const display = redactUrl(source.url);
            view.url = display ?? source.url;
            view.urlMasked = display !== undefined && display !== source.url;
          }
          view.hasHeaders = isPlainObject(source.headers) && Object.keys(source.headers).length > 0;
          view.headerKeys = isPlainObject(source.headers) ? Object.keys(source.headers) : [];
        } else {
          view.command = typeof source.command === 'string' ? source.command : undefined;
          view.args = Array.isArray(source.args) ? source.args : [];
          view.cwd = typeof source.cwd === 'string' ? source.cwd : '';
          view.hasEnv = isPlainObject(source.env) && Object.keys(source.env).length > 0;
          view.envKeys = isPlainObject(source.env) ? Object.keys(source.env) : [];
        }
        if (Number.isFinite(source.toolCallTimeoutMs)) view.toolCallTimeoutMs = source.toolCallTimeoutMs;
        // 高级项：重连策略 / 启动失败策略 / 指令字节上限（dsh-mcp-client 支持的字段）
        const advanced = {};
        if (isPlainObject(source.reconnect)) advanced.reconnect = { ...source.reconnect };
        if (typeof source.failOnStartupError === 'boolean') advanced.failOnStartupError = source.failOnStartupError;
        if (Number.isFinite(source.maxInstructionBytes)) advanced.maxInstructionBytes = source.maxInstructionBytes;
        view.advanced = advanced;
      }
      return view;
    },
    /**
     * 体检：只读静态诊断（不联网、不改配置）。
     *
     * @param {object} [options]
     * @param {string} [options.server] - 只看某个服务（服务名/条目 id/唯一子串）。
     * @param {'error'|'warn'|'info'} [options.severity] - 只看某个严重度。
     * @param {boolean} [options.includeInfo] - 是否包含 info（默认 true）。
     * @returns {object} 报告 { generatedAt, summary, findings }。
     */
    doctor(options = {}) {
      const { servers, summary } = snapshot();
      const report = buildDoctorReport({
        servers,
        summary,
        declaredOf,
        prefsServers: prefs.snapshot().servers,
        provisionFailures: Object.fromEntries(provisionFailures),
        storeError: store.loadError?.message,
        prefsError: prefs.loadError?.message,
      });
      let findings = report.findings;
      if (options.includeInfo === false) findings = findings.filter((finding) => finding.severity !== 'info');
      if (typeof options.severity === 'string' && options.severity !== '') {
        findings = findings.filter((finding) => finding.severity === options.severity);
      }
      if (typeof options.server === 'string' && options.server !== '') {
        const only = resolve(options.server).serverName;
        findings = findings.filter((finding) => finding.serverName === undefined || finding.serverName === only);
      }
      const counts = { error: 0, warn: 0, info: 0 };
      for (const finding of findings) counts[finding.severity] += 1;
      return {
        ...report,
        findings,
        summary: {
          ...report.summary,
          ...counts,
          findings: findings.length,
          filtered: findings.length !== report.findings.length,
        },
      };
    },
    /**
     * Token 账本：每个服务的工具 schema 估算吃多少上下文。
     *
     * @param {object} [options]
     * @param {string} [options.server] - 只看某个服务。
     * @param {number} [options.top] - 返回最贵的 N 个工具（默认 10，上限 50）。
     * @returns {object} { totalTokens, servers, topTools, ... }
     */
    tokens(options = {}) {
      // 与 state() 同口径：schema 只取一遍，清单与账本共用。
      const schemas = toolSchemas(ctx);
      const { servers } = snapshot({ schemas });
      const only = typeof options.server === 'string' && options.server !== ''
        ? resolve(options.server).serverName
        : undefined;
      const report = buildTokenReport({
        schemas: schemas.filter((schema) => typeof schema?.name === 'string' && schema.name.startsWith('mcp__')),
        serverNames: servers.map((server) => server.serverName),
        ...(only !== undefined ? { only } : {}),
        ...(Number.isFinite(options.top) ? { limitTools: options.top } : {}),
      });
      const byName = new Map(servers.map((server) => [server.serverName, server]));
      return {
        ...report,
        servers: report.servers.map((bucket) => {
          const server = byName.get(bucket.serverName);
          return {
            ...bucket,
            ...(server === undefined ? {} : {
              status: server.status,
              enabled: server.enabled,
              app: server.app?.name,
              transport: server.transport,
            }),
          };
        }),
      };
    },
    /**
     * 接入片段：把选中服务生成「别的客户端可粘贴/可执行」的配置。
     *
     * @param {object} [input]
     * @param {string} [input.target] - `dsh-patch` / `cursor` / `vscode` / `claude-code` / `codex`。
     * @param {string} [input.server] - 单个服务。
     * @param {string[]} [input.servers] - 多个服务。
     * @param {boolean} [input.redact] - 是否脱敏（默认 true）。
     * @returns {object} { target, label, content, recordCount, warnings, targets }
     */
    snippet(input = {}) {
      const { servers } = snapshot();
      const selected = selectServers(servers, input);
      const { records, warnings } = collectExportRecords(selected, { records: store.list(), entryOf });
      const out = buildSnippet(records, {
        target: typeof input.target === 'string' ? input.target : undefined,
        redact: input.redact !== false,
      });
      return { ...out, warnings: [...warnings, ...out.warnings], targets: SNIPPET_TARGETS };
    },
    // ------------------------------------------------------------------
    // 自助市场
    // ------------------------------------------------------------------

    /** 当前生效的目录源（含自定义源）与市场缓存位置。 */
    marketSources() {
      const ui = prefs.snapshot().ui ?? {};
      return {
        sources: catalog.sources(),
        registries: Array.isArray(ui.registries) ? ui.registries : [],
        cachePath: catalog.cachePath,
      };
    },

    /** 新增/更新一个自定义目录源（url 相同视为更新 label）。 */
    async marketAddSource(input = {}) {
      const url = typeof input.url === 'string' ? input.url.trim() : '';
      if (!/^https?:\/\//i.test(url)) {
        throw new ManagerError('registry-url-invalid', '目录地址必须是 http(s) 的 JSON 地址。');
      }
      const label = typeof input.label === 'string' && input.label.trim() !== '' ? input.label.trim() : undefined;
      // 已经生效的源（含内置源）不再重复登记，否则会出现「加了但没多一个源」的困惑。
      const existing = catalog.sources().find((source) => source.url === url);
      if (existing !== undefined) {
        throw new ManagerError(
          'registry-duplicate',
          `该目录源已存在：${existing.label ?? existing.id}（${url}）${existing.custom ? '' : '，属于内置源'}。`,
        );
      }
      const ui = prefs.snapshot().ui ?? {};
      const current = Array.isArray(ui.registries) ? [...ui.registries] : [];
      const index = current.findIndex((item) => item?.url === url);
      if (index >= 0) current[index] = { ...current[index], ...(label !== undefined ? { label } : {}), enabled: true };
      else current.push({ ...(label !== undefined ? { label } : {}), url, enabled: true });
      const next = await prefs.setUi({ registries: current });
      return { registries: next.registries ?? [], sources: catalog.sources() };
    },

    /** 删除一个自定义目录源（内置源不可删，只能通过配置 registryUrls 覆盖）。 */
    async marketRemoveSource(input = {}) {
      const url = typeof input.url === 'string' ? input.url : '';
      const ui = prefs.snapshot().ui ?? {};
      const current = Array.isArray(ui.registries) ? ui.registries : [];
      const target = catalog.sources().find((source) => source.url === url);
      if (target !== undefined && target.custom !== true) {
        return { removed: false, builtin: true, registries: current, sources: catalog.sources() };
      }
      const next = await prefs.setUi({ registries: current.filter((item) => item?.url !== url) });
      return { removed: true, registries: next.registries ?? [], sources: catalog.sources() };
    },

    /**
     * 市场列表：目录条目 + 是否已安装。
     *
     * @param {object} [input]
     * @param {boolean} [input.refresh] 强制重拉（忽略本地缓存）
     * @param {string} [input.source] 只看某个源 id
     */
    async marketList(input = {}) {
      // 「已安装」以现存服务为准：prefs 里的市场标记会在面板里删掉服务后残留，
      // 只读标记会让市场页永远显示「已安装」。
      const live = new Set(snapshot().servers.map((server) => server.serverName));
      const [{ entries, sources, fromCache }, installed] = await Promise.all([
        catalog.list({ refresh: input.refresh === true }),
        catalog.installed({ live }),
      ]);
      const wanted = typeof input.source === 'string' && input.source !== '' ? input.source : undefined;
      const list = entries
        .filter((entry) => wanted === undefined || entry.sourceId === wanted)
        .map((entry) => {
          const hit = installed.get(entry.id);
          return {
            ...entry,
            ...(hit !== undefined
              ? { installed: true, installedServerName: hit.serverName, installedAt: hit.installedAt }
              : { installed: false }),
            needsVariables: Array.isArray(entry.promptVariables) && entry.promptVariables.length > 0,
            requiresAuth: entry.auth !== undefined && entry.auth.mode !== undefined && entry.auth.mode !== 'none',
          };
        });
      return { entries: list, sources, fromCache, cachePath: catalog.cachePath };
    },

    /**
     * 从市场安装一个条目。
     *
     * @param {object} input
     * @param {string} [input.catalogId] 目录条目 id（`sourceId:id` 或裸 id）
     * @param {object} [input.entry] 直接给条目（自定义表单 / 预览安装时用）
     * @param {string} [input.serverKey] 多 server 条目里选哪个
     * @param {string} [input.serverName] 覆盖 serverName
     * @param {Record<string,string>} [input.variables] 目录里 `${KEY}` 占位符的取值
     * @param {Record<string,string>} [input.headers] 额外/覆盖请求头
     * @param {Record<string,string>} [input.env] 额外/覆盖环境变量
     * @param {boolean} [input.enabled]
     * @param {boolean} [input.persist]
     */
    async marketInstall(input = {}) {
      const entry = isPlainObject(input.entry)
        ? input.entry
        : await catalog.find(String(input.catalogId ?? ''));
      if (entry === undefined || !Array.isArray(entry.servers) || entry.servers.length === 0) {
        throw new ManagerError('catalog-entry-missing', '目录里没有这个条目（可能已下架），请刷新市场后重试。');
      }
      const descriptor = typeof input.serverKey === 'string' && input.serverKey !== ''
        ? entry.servers.find((item) => item.serverKey === input.serverKey)
        : entry.servers[0];
      if (descriptor === undefined) {
        throw new ManagerError('catalog-server-missing', `条目 ${entry.id} 里没有 serverKey=${input.serverKey} 的服务。`);
      }
      const variables = isPlainObject(input.variables) ? input.variables : {};
      const substitute = (value) => {
        if (typeof value !== 'string') return value;
        return value.replace(/\$\{([A-Za-z0-9_]+)\}|\{\{([A-Za-z0-9_]+)\}\}/g, (whole, a, b) => {
          const key = a ?? b;
          const replacement = variables[key];
          return typeof replacement === 'string' ? replacement : whole;
        });
      };

      const serverName = typeof input.serverName === 'string' && input.serverName !== ''
        ? input.serverName
        : (descriptor.serverName !== undefined ? descriptor.serverName : entry.id.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 32));
      const headers = {};
      for (const [key, value] of Object.entries(descriptor.headers ?? {})) headers[key] = substitute(value);
      for (const [key, value] of Object.entries(isPlainObject(input.headers) ? input.headers : {})) headers[key] = String(value);
      const env = {};
      for (const [key, value] of Object.entries(isPlainObject(input.env) ? input.env : {})) env[key] = String(value);

      const record = {
        serverName,
        transport: descriptor.transport,
        ...(descriptor.url !== undefined ? { url: substitute(descriptor.url) } : {}),
        ...(descriptor.command !== undefined ? { command: descriptor.command } : {}),
        ...(Array.isArray(descriptor.args) && descriptor.args.length > 0 ? { args: descriptor.args.map((item) => substitute(item)) } : {}),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(input.enabled === false ? { enabled: false } : {}),
      };

      const result = await manager.add(record, { persist: input.persist !== false });
      const meta = {
        market: {
          id: entry.id,
          ...(entry.name !== undefined ? { name: entry.name } : {}),
          ...(entry.vendor !== undefined ? { vendor: entry.vendor } : {}),
          ...(entry.category !== undefined ? { category: entry.category } : {}),
          ...(entry.version !== undefined ? { version: entry.version } : {}),
          ...(entry.sourceId !== undefined ? { sourceId: entry.sourceId } : {}),
          // 目录标签只作为市场元信息保留，不灌进用户标签，避免标签筛选条被目录词条淹没。
          ...(Array.isArray(entry.tags) && entry.tags.length > 0 ? { tags: entry.tags.slice(0, 8) } : {}),
          installedAt: Date.now(),
        },
      };
      await prefs.patchServer(serverName, meta);
      return { ...result, catalogId: entry.id, market: meta.market };
    },

    /** 从市场卸载：删受管记录 + 条目 + 市场溯源。 */
    async marketUninstall(input = {}) {
      const key = typeof input.server === 'string' && input.server !== '' ? input.server : String(input.catalogId ?? '');
      if (key === '') throw new ManagerError('market-uninstall-no-target', '请指定要卸载的服务。');
      const result = await manager.remove(key);
      const serverName = result.serverName ?? key;
      await prefs.patchServer(serverName, { market: null }).catch(() => {});
      return result;
    },

    /** Web UI 的状态快照。 */
    state() {
      // state 被面板每 15s 轮询一次：工具 schema 只取一遍，清单与 token 账本共用。
      const schemas = toolSchemas(ctx);
      const { servers, summary } = snapshot({ schemas });
      const tokenReport = buildTokenReport({
        schemas,
        serverNames: servers.map((server) => server.serverName),
        limitTools: 5,
      });
      const tokenByServer = new Map(tokenReport.servers.map((bucket) => [bucket.serverName, bucket]));
      const prefsSnapshot = prefs.snapshot();
      const prefsServers = isPlainObject(prefsSnapshot.servers) ? prefsSnapshot.servers : {};
      // 15s 轮询的 payload 要克制：历史只给最近 8 条（UI 色点数量），完整历史走 action=prefs。
      const trimmedPrefs = Object.fromEntries(Object.entries(prefsServers).map(([serverName, meta]) => [
        serverName,
        isPlainObject(meta) && Array.isArray(meta.history)
          ? { ...meta, history: meta.history.slice(-8) }
          : meta,
      ]));
      const mergedServers = servers.map((server) => {
          const bucket = tokenByServer.get(server.serverName);
          const meta = isPlainObject(prefsServers[server.serverName]) ? prefsServers[server.serverName] : undefined;
          return {
            ...server,
            tools: [],
            ...(bucket !== undefined ? { schemaTokens: bucket.tokens, schemaTokensAvg: bucket.avgTokens } : {}),
            // 标签/收藏/备注/市场溯源已由 inventory.decorateServers 贴好，这里只补探针结果。
            ...(isPlainObject(meta?.probe) ? { lastProbe: meta.probe } : {}),
            // 授权状态：vault 里有没有凭据、声明态里是否已经内联了敏感头
            auth: authSnapshot(server),
            authInline: inlineSecretKeys(server),
          };
      });
      return {
        ok: true,
        // 面板轮询只需要 toolNames；工具说明体积大且可按需走 action=tools 取。
        // 收藏/标签/备注/最近探针按 serverName 合并进服务对象，UI 不必自己再拼一次。
        servers: mergedServers,
        apps: groupServersByApp(mergedServers),
        // 「按标签」视图的分组：用户标签 + 由连接域名自动派生的域名标签。
        tagGroups: groupServersByTag(mergedServers),
        summary,
        tokens: {
          totalTokens: tokenReport.totalTokens,
          totalChars: tokenReport.totalChars,
          toolCount: tokenReport.toolCount,
          avgTokensPerTool: tokenReport.avgTokensPerTool,
          servers: tokenReport.servers.map((bucket) => ({
            serverName: bucket.serverName,
            toolCount: bucket.toolCount,
            tokens: bucket.tokens,
            avgTokens: bucket.avgTokens,
            share: bucket.share,
          })),
          topTools: tokenReport.topTools,
          estimator: tokenReport.estimator,
        },
        storePath: store.path,
        prefsPath: prefs.path,
        credentialsPath: credentials.path,
        market: {
          sources: catalog.sources(),
          registries: Array.isArray(prefsSnapshot.ui?.registries) ? prefsSnapshot.ui.registries : [],
          cachePath: catalog.cachePath,
        },
        prefs: { ...prefsSnapshot, servers: trimmedPrefs },
        storeError: store.loadError === undefined ? undefined : store.loadError.message,
        prefsError: prefs.loadError === undefined ? undefined : prefs.loadError.message,
        provisionFailures: Object.fromEntries(provisionFailures),
        toolCount: summary.toolCount,
      };
    },
  };
  return manager;
}

/** 插件配置归一化（不引入 schemastery，保持零依赖）。 */
export /**
 * 老凭据（0.4.2 之前授权）没有 scope 诊断信息：启动后补一次，
 * 只做只读发现 + 写偏好，失败静默。
 */
async function backfillScopeInfo(manager, ctx) {
  try {
    const { servers } = manager.snapshot();
    for (const server of servers) {
      const view = manager.authView(server.serverName);
      if (view?.kind !== 'oauth') continue;
      if (view?.scopeInfo?.required) continue;
      if (typeof view?.oauthUrl !== 'string' || view.oauthUrl === '') continue;
      const resource = await discoverResource(view.oauthUrl).catch(() => undefined);
      const required = Array.isArray(resource?.scopes_supported) ? resource.scopes_supported.join(' ') : '';
      if (required === '') continue;
      await manager.patchPrefs(server.serverName, {
        scopeInfo: { granted: view.tokenScope ?? '', required },
      });
    }
  } catch (error) {
    ctx.logger?.debug?.(`[mcp-hub] scope 诊断补全跳过：${error?.message ?? error}`);
  }
}

function normalizePluginConfig(input) {
  const config = isPlainObject(input) ? input : {};
  const registryUrls = Array.isArray(config.registryUrls)
    ? config.registryUrls.filter((item) => typeof item === 'string' || isPlainObject(item))
    : undefined;
  return {
    webApi: config.webApi !== false,
    includeDescriptions: config.includeDescriptions !== false,
    storePath: typeof config.storePath === 'string' && config.storePath !== '' ? config.storePath : undefined,
    prefsPath: typeof config.prefsPath === 'string' && config.prefsPath !== '' ? config.prefsPath : undefined,
    credentialsPath: typeof config.credentialsPath === 'string' && config.credentialsPath !== '' ? config.credentialsPath : undefined,
    catalogPath: typeof config.catalogPath === 'string' && config.catalogPath !== '' ? config.catalogPath : undefined,
    // 一键授权时是否自动打开系统浏览器（测试/无 GUI 环境可关掉，UI 里仍有可点链接）。
    openBrowser: config.openBrowser !== false,
    // 授权成功后是否把 DSH 应用窗口拉回前台（桌面端省掉「切回应用」这一步）。
    focusAppOnAuth: config.focusAppOnAuth !== false,
    appName: typeof config.appName === 'string' && config.appName !== '' ? config.appName : undefined,
    // OAuth 令牌到期前自动续期（定时器 + 面板轮询 + 调用工具前），默认开启。
    autoRefresh: config.autoRefresh !== false,
    // 按域名在线查归属（注册局 RDAP / WHOIS）给服务打厂商标签，默认开启。
    domainLookup: config.domainLookup !== false,
    ...(registryUrls !== undefined && registryUrls.length > 0 ? { registryUrls } : {}),
  };
}

export const name = 'mcp-hub';
export const inject = ['tools', 'loader'];

/**
 * Cordis 插件入口。
 *
 * @param {object} ctx - Cordis 上下文。
 * @param {object} [input] - 插件行 config。
 */
export async function apply(ctx, input) {
  const config = normalizePluginConfig(input);
  // token 注入必须最先同步注册：桌面端只在 Host ready 时收集一次注入表，
  // 晚于那次收集（例如 init 里 provisioning 较慢）页面就拿不到 token。
  const apiToken = createApiToken(ctx, config);
  const manager = createManager(ctx, config);
  await manager.init();
  ctx.effect?.(() => () => manager.stopAutoRefresh(), 'mcp-hub: auto refresh timer');
  void backfillScopeInfo(manager, ctx);
  registerTools(ctx, manager);
  mountWebApi(ctx, manager, config, apiToken);
  const { summary } = manager.snapshot();
  ctx.logger?.info?.(
    `[mcp-hub] 已加载：${summary.total} 个条目 / ${summary.uniqueServers} 个服务；`
    + `来源 profile=${summary.byOrigin?.profile ?? 0} managed=${summary.byOrigin?.managed ?? 0}`
    + ` market=${summary.byOrigin?.market ?? 0}；受管存储 ${manager.store.path}`,
  );
}
