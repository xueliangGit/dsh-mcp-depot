/**
 * 同源 HTTP API：给设置页 UI 用（也可被外部脚本 curl）。
 *
 *   GET  /mcp-manager/api/state              → 服务清单 + 汇总 + 存储路径
 *   POST /mcp-manager/api/action {method,...} → 白名单动作
 *
 * 安全：只接受回环 Host，且（若带 Origin）必须与 Host 同源；不返回任何凭据值。
 * `webApi: false` 或宿主没有 webServer 时静默跳过。
 */
import { randomBytes } from 'node:crypto';
import { errorText } from './util.js';

const ACTION_WHITELIST = new Set([
  'list', 'inspect', 'config', 'setEnabled', 'add', 'update', 'remove',
  'probe', 'probeMany', 'scan', 'import', 'export',
  'tools', 'toolDetail', 'invoke', 'prefs', 'patchPrefs', 'setUiPrefs', 'repairStore', 'apps', 'renameApp', 'tagFacets',
  'authView', 'authSet', 'authClear',
  'oauthStart', 'oauthStatus', 'oauthCancel',
  'doctor', 'tokens', 'snippet',
  'marketList', 'marketSources', 'marketAddSource', 'marketRemoveSource', 'marketInstall', 'marketUninstall',
]);

function headerValue(request, name) {
  const value = request.headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

function isTrustedRequest(request) {
  const host = headerValue(request, 'host');
  if (typeof host !== 'string' || host === '') return false;
  let hostUrl;
  try {
    hostUrl = new URL(`http://${host}`);
  } catch {
    return false;
  }
  const hostname = hostUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loopback = hostname === 'localhost'
    || hostname === '127.0.0.1'
    || hostname === '::1'
    || hostname === '0:0:0:0:0:0:0:1'
    || hostname === '::ffff:127.0.0.1'
    || hostname === 'localhost.localdomain'
    || hostname.endsWith('.localhost');
  if (!loopback) return false;
  if (headerValue(request, 'sec-fetch-site') === 'cross-site') return false;
  const origin = headerValue(request, 'origin');
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === hostUrl.host;
  } catch {
    return false;
  }
}

function writeJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
}

async function readJsonBody(request, limit = 2_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}

/** POST 动作分发：只暴露白名单方法。 */
async function dispatch(manager, method, params) {
  if (!ACTION_WHITELIST.has(method)) throw new Error(`未知方法 "${method}"（可用：${[...ACTION_WHITELIST].join('、')}）`);
  switch (method) {
    case 'list': return manager.list(params ?? {});
    case 'inspect': return manager.inspect(params?.server);
    case 'config': return manager.configForEdit(params?.server);
    case 'setEnabled': return manager.setEnabled(params?.server, params?.enabled === true);
    case 'add': return manager.add(params ?? {}, { persist: params?.persist !== false });
    case 'update': return manager.update(params?.server, params?.changes ?? {});
    case 'remove': return manager.remove(params?.server);
    case 'probe': return manager.probe(params?.server, { timeoutMs: params?.timeoutMs });
    case 'probeMany': return manager.probeMany(params ?? {});
    case 'tools': return manager.toolCatalog(params ?? {});
    case 'toolDetail': return manager.toolDetail(params?.server, params?.tool);
    case 'invoke': return manager.invokeTool(params ?? {});
    case 'prefs': return manager.prefsView();
    case 'patchPrefs': return manager.patchPrefs(params?.server, params?.patch ?? {});
    case 'setUiPrefs': return manager.setUiPrefs(params?.patch ?? {});
    case 'authView': return manager.authView(params?.server);
    case 'authSet': return manager.authSet(params?.server, params?.auth ?? params);
    case 'authClear': return manager.authClear(params?.server);
    case 'oauthStart': return manager.oauthStart(params?.server, params ?? {});
    case 'oauthStatus': return manager.oauthStatus(params?.flowId);
    case 'oauthCancel': return manager.oauthCancel(params?.flowId);
    case 'repairStore': return manager.repairStore({ backup: params?.backup !== false });
    case 'apps': return manager.apps();
    case 'tagFacets': return manager.tagFacets(params ?? {});
    case 'renameApp': return manager.renameApp(params?.app, params?.name ?? null);
    case 'scan': return manager.scan(params ?? {});
    case 'import': return manager.import(params ?? {}, {
      apply: params?.apply === true,
      onConflict: params?.onConflict,
      enabled: params?.enabled,
    });
    case 'export': return manager.export(params ?? {});
    case 'doctor': return manager.doctor(params ?? {});
    case 'tokens': return manager.tokens(params ?? {});
    case 'snippet': return manager.snippet(params ?? {});
    case 'marketList': return manager.marketList(params ?? {});
    case 'marketSources': return manager.marketSources();
    case 'marketAddSource': return manager.marketAddSource(params ?? {});
    case 'marketRemoveSource': return manager.marketRemoveSource(params ?? {});
    case 'marketInstall': return manager.marketInstall(params ?? {});
    case 'marketUninstall': return manager.marketUninstall(params ?? {});
    default: throw new Error(`未实现的方法：${method}`);
  }
}

function jsonResponse(status, value) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    },
  });
}

/**
 * 注册进程级 token 的 index 注入行。
 *
 * 必须在插件 `apply` 的最前面**同步**调用：桌面端只在 Host ready 时收集一次注入表
 * （`collectIndexInjections`），若注册晚于那次收集，页面拿不到 token，面板会退化成 401。
 * 这条注入是 `/mcp-manager/api` 兜底通道的前提；首选通道（connection）不依赖它。
 *
 * @param {object} ctx - Cordis 上下文。
 * @param {object} [config] - 插件配置（webApi 开关）。
 * @returns {string} 本次进程的 token；`webApi: false` 时为空串。
 */
export function createApiToken(ctx, config = {}) {
  if (config.webApi === false) return '';
  const logger = ctx.logger ?? console;
  const token = randomBytes(24).toString('hex');
  try {
    ctx.on('webserver/index-inject', (table) => {
      if (!Array.isArray(table)) return;
      table.push({ kind: 'global', name: '__MCP_MANAGER_TOKEN__', value: token });
    });
  } catch (error) {
    logger.warn?.(`[mcp-hub] token 注入行注册失败：${errorText(error)}`);
  }
  return token;
}

/**
 * 挂载管理 API。
 *
 * 两条通道：
 * 1. `/api/mcp-hub/{state,action}` —— 走宿主的 `connection.fetch` 精确路由，
 *    页面请求自带宿主鉴权 cookie，桌面端（Electron + IPC boot）与 `dsh web` 都通，
 *    **不依赖 index 注入的时序**，也不需要额外 token。
 * 2. `/mcp-manager/api/*` —— 老宿主兜底：自带 token 校验的 webServer 前缀路由。
 *
 * @param {object} ctx - Cordis 上下文。
 * @param {object} manager - `createManager()` 的返回值。
 * @param {object} [config] - 插件配置（webApi 开关）。
 * @param {string} [token] - `createApiToken()` 的返回值。
 */
export function mountWebApi(ctx, manager, config = {}, token = '') {
  if (config.webApi === false) return;
  const logger = ctx.logger ?? console;

  const handleState = async () => {
    try {
      return jsonResponse(200, manager.state());
    } catch (error) {
      return jsonResponse(500, { ok: false, message: errorText(error) });
    }
  };
  const handleAction = async (request) => {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse(400, { ok: false, message: '请求体不是合法 JSON' });
    }
    try {
      const result = await dispatch(manager, body?.method, body?.params ?? {});
      return jsonResponse(200, { ok: true, result });
    } catch (error) {
      return jsonResponse(400, { ok: false, message: errorText(error) });
    }
  };

  // ── 首选通道：宿主 connection 的 exact Fetch 路由（/api/**）──
  try {
    ctx.inject(['connection'], (scope) => {
      scope.effect(() => {
        const disposers = [];
        try {
          disposers.push(scope.connection.fetch.register({
            path: '/api/mcp-hub/state',
            methods: ['GET'],
            requestBody: 'buffered',
            fetch: handleState,
          }));
          disposers.push(scope.connection.fetch.register({
            path: '/api/mcp-hub/action',
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: handleAction,
          }));
          logger.info?.('[mcp-hub] 管理 API 已挂载：/api/mcp-hub/*（宿主鉴权）');
        } catch (error) {
          logger.warn?.(`[mcp-hub] connection 通道未挂载：${errorText(error)}`);
        }
        return () => {
          for (const dispose of disposers) {
            try {
              dispose?.();
            } catch {
              /* ignore */
            }
          }
        };
      }, 'mcp-hub: connection fetch routes');
    });
  } catch (error) {
    logger.warn?.(`[mcp-hub] connection 通道注册失败：${errorText(error)}`);
  }

  // ── 兜底通道：自带 token 的 webServer 前缀路由 ──
  try {
    ctx.inject(['webServer'], (wctx) => {
      wctx.effect(() => {
        const disposers = [];
        // 兼容旧宿主的兜底：老版本没有结构化注入表时，仍用 tapIndex 直接改写 HTML
        try {
          if (typeof wctx.webServer.tapIndex === 'function') {
            disposers.push(wctx.webServer.tapIndex((html) => {
              // 双通道：meta 供 CSP/脚本被拦时兜底，script 供正常路径直接读全局
              const meta = `<meta name="mcp-manager-token" content="${token}" />`;
              const script = `<script>window.__MCP_MANAGER_TOKEN__=${JSON.stringify(token)}</script>`;
              const injected = `${meta}${script}`;
              return html.includes('</head>') ? html.replace('</head>', `${injected}</head>`) : `${injected}${html}`;
            }));
          }
        } catch (error) {
          logger.warn?.(`[mcp-hub] token 注入失败：${errorText(error)}`);
        }
        const apiDisposer = wctx.webServer.register({
          kind: 'prefix',
          path: '/mcp-manager/api',
          handler: async (request, response) => {
            if (!isTrustedRequest(request)) {
              writeJson(response, 403, { ok: false, message: 'forbidden' });
              return;
            }
            const supplied = headerValue(request, 'x-mcp-manager-token');
            if (typeof supplied !== 'string' || supplied !== token) {
              writeJson(response, 401, {
                ok: false,
                message: '缺少或错误的 x-mcp-manager-token（刷新页面后重试；本 API 只允许面板自身调用）',
              });
              return;
            }
            const url = new URL(request.url ?? '/', 'http://localhost');
            const pathname = url.pathname.replace(/^\/mcp-manager\/api/, '') || '/';

            if (pathname === '/state' && request.method === 'GET') {
              try {
                writeJson(response, 200, manager.state());
              } catch (error) {
                writeJson(response, 500, { ok: false, message: errorText(error) });
              }
              return;
            }

            if (pathname === '/action' && request.method === 'POST') {
              try {
                const body = await readJsonBody(request);
                const result = await dispatch(manager, body?.method, body?.params ?? {});
                writeJson(response, 200, { ok: true, result });
              } catch (error) {
                writeJson(response, 400, { ok: false, message: errorText(error) });
              }
              return;
            }

            writeJson(response, 404, { ok: false, message: 'not found' });
          },
        });
        logger.info?.('[mcp-hub] 兜底 API 已挂载：/mcp-manager/api（需 x-mcp-manager-token）');
        disposers.push(apiDisposer);
        return () => {
          for (const dispose of disposers) {
            try {
              dispose?.();
            } catch {
              /* ignore */
            }
          }
        };
      });
    });
  } catch (error) {
    logger.warn?.(`[mcp-hub] 兜底 API 未挂载：${errorText(error)}`);
  }
}
