/**
 * OAuth 2.1（授权码 + PKCE）一键授权。
 *
 * 为什么需要：目录里 22 个条目声明 `auth.mode: "oauth2-pkce"`，用户手动去服务商后台
 * 申请 token 体验很差。这里按 MCP 规范（2025-06-18 的授权章节）走标准流程：
 *
 *   1. 资源元数据   GET {resource}/.well-known/oauth-protected-resource → authorization_servers
 *   2. 授权服务器元数据 GET {issuer}/.well-known/oauth-authorization-server（或 openid-configuration）
 *   3. 动态客户端注册 POST {registration_endpoint}（RFC 7591，可选：服务器没提供就报错让用户手填）
 *   4. 本地回环监听 http://127.0.0.1:<随机端口>/callback
 *   5. 浏览器打开授权页 → 用户同意 → 回调里用 code + code_verifier 换 token
 *
 * 只监听 127.0.0.1，不对外暴露；超时（默认 180s）自动关端口。
 * 拿到的 token 交给 CredentialStore（kind: 'oauth'），注入时与手动凭据走同一条路径。
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

import { ManagerError, isPlainObject } from './util.js';

export const OAUTH_TIMEOUT_MS = 180_000;
const WELL_KNOWN_RESOURCE = '/.well-known/oauth-protected-resource';
const WELL_KNOWN_SERVER = '/.well-known/oauth-authorization-server';
const WELL_KNOWN_OIDC = '/.well-known/openid-configuration';
const CALLBACK_PATH = '/callback';

function base64url(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function stripSlash(text) {
  return text.replace(/\/+$/, '');
}

/**
 * 资源元数据的候选地址。规范要求把资源路径拼在 well-known 之后；
 * 但很多实现只挂在根上，所以两个都试。
 *
 * @param {string} serverUrl - MCP 服务 URL（streamable-http）。
 * @returns {string[]} 候选地址（按优先级）。
 */
export function resourceMetadataCandidates(serverUrl) {
  let parsed;
  try {
    parsed = new URL(serverUrl);
  } catch {
    throw new ManagerError('oauth-invalid-url', `服务 URL 不是合法地址：${serverUrl}`);
  }
  const path = stripSlash(parsed.pathname);
  const out = [];
  if (path !== '') out.push(`${parsed.origin}${WELL_KNOWN_RESOURCE}${path}`);
  out.push(`${parsed.origin}${WELL_KNOWN_RESOURCE}`);
  return out;
}

/** 授权服务器元数据候选地址（RFC 8414 支持 issuer 带路径）。 */
export function serverMetadataCandidates(issuer) {
  let parsed;
  try {
    parsed = new URL(issuer);
  } catch {
    throw new ManagerError('oauth-invalid-url', `授权服务器地址不合法：${issuer}`);
  }
  const path = stripSlash(parsed.pathname);
  const out = [];
  if (path !== '') {
    out.push(`${parsed.origin}${WELL_KNOWN_SERVER}${path}`);
    out.push(`${parsed.origin}${path}${WELL_KNOWN_SERVER}`);
  }
  out.push(`${parsed.origin}${WELL_KNOWN_SERVER}`);
  out.push(`${parsed.origin}${WELL_KNOWN_OIDC}`);
  if (path !== '') out.push(`${parsed.origin}${path}${WELL_KNOWN_OIDC}`);
  return out;
}

async function fetchJson(url, { fetchImpl = fetch, method = 'GET', body, headers, timeoutMs = 10_000 } = {}) {
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      body,
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new ManagerError('oauth-network', `请求 ${url} 失败：${error?.message ?? error}`);
  }
  const text = await response.text();
  let json;
  try {
    json = text === '' ? {} : JSON.parse(text);
  } catch {
    throw new ManagerError('oauth-bad-response', `${url} 返回的不是 JSON（HTTP ${response.status}）`);
  }
  if (!response.ok) {
    const detail = typeof json?.error === 'string' ? `${json.error}${json.error_description ? `：${json.error_description}` : ''}` : `HTTP ${response.status}`;
    throw new ManagerError('oauth-http-error', `${url} 拒绝了请求（${detail}）`);
  }
  return json;
}

/** 逐个候选地址探测，第一个能解析出对象的胜出；全失败返回 undefined。 */
async function probeCandidates(candidates, options) {
  for (const url of candidates) {
    try {
      const json = await fetchJson(url, options);
      if (isPlainObject(json)) return { url, json };
    } catch (error) {
      options?.logger?.debug?.(`[mcp-hub] OAuth 元数据探测失败 ${url}：${error?.message ?? error}`);
    }
  }
  return undefined;
}

/**
 * 读取资源服务器元数据（RFC 9728）。
 *
 * @returns {Promise<object|undefined>} 元数据；服务端不支持时返回 undefined。
 */
export async function discoverResource(serverUrl, options = {}) {
  const found = await probeCandidates(resourceMetadataCandidates(serverUrl), options);
  return found?.json;
}

/**
 * 读取授权服务器元数据（RFC 8414 / OIDC Discovery）。
 *
 * @throws {ManagerError} 拿不到元数据时抛出（无法继续）。
 */
export async function discoverAuthServer(issuer, options = {}) {
  const found = await probeCandidates(serverMetadataCandidates(issuer), options);
  if (found === undefined) {
    throw new ManagerError('oauth-discovery-failed', `无法从 ${issuer} 读取授权服务器元数据（.well-known/oauth-authorization-server）`);
  }
  return found.json;
}

/** 动态客户端注册（RFC 7591）。服务器不支持时抛错，提示改用手动填写。 */
export async function registerClient(metadata, redirectUri, clientName, options = {}) {
  const endpoint = typeof metadata.registration_endpoint === 'string' ? metadata.registration_endpoint : '';
  if (endpoint === '') {
    throw new ManagerError(
      'oauth-no-registration',
      '该授权服务器不支持动态客户端注册，无法自动发起授权；请点「手动填写」粘贴服务商给你的 token',
    );
  }
  const methods = Array.isArray(metadata.token_endpoint_auth_methods_supported)
    ? metadata.token_endpoint_auth_methods_supported
    : ['none'];
  const authMethod = methods.includes('none') ? 'none' : methods.includes('client_secret_post') ? 'client_secret_post' : 'client_secret_basic';
  const json = await fetchJson(endpoint, {
    ...options,
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: authMethod,
    }),
  });
  if (typeof json.client_id !== 'string' || json.client_id === '') {
    throw new ManagerError('oauth-registration-failed', '动态客户端注册没有返回 client_id');
  }
  return {
    clientId: json.client_id,
    clientSecret: typeof json.client_secret === 'string' ? json.client_secret : undefined,
    authMethod: typeof json.token_endpoint_auth_method === 'string' ? json.token_endpoint_auth_method : authMethod,
  };
}

/** 生成 PKCE 参数（S256）。 */
export function createPkce() {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

/** 拼授权页 URL。 */
export function buildAuthorizeUrl(metadata, { clientId, redirectUri, scope, state, challenge, resource }) {
  const endpoint = typeof metadata.authorization_endpoint === 'string' ? metadata.authorization_endpoint : '';
  if (endpoint === '') throw new ManagerError('oauth-no-authorize', '授权服务器元数据里没有 authorization_endpoint');
  const url = new URL(endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (typeof scope === 'string' && scope !== '') url.searchParams.set('scope', scope);
  if (typeof resource === 'string' && resource !== '') url.searchParams.set('resource', resource);
  return url.toString();
}

/** 归一化 token 端点响应。 */
export function normalizeTokenResponse(json) {
  const accessToken = typeof json?.access_token === 'string' ? json.access_token : '';
  if (accessToken === '') throw new ManagerError('oauth-token-failed', 'token 端点没有返回 access_token');
  const expiresIn = Number(json?.expires_in);
  return {
    accessToken,
    refreshToken: typeof json?.refresh_token === 'string' ? json.refresh_token : undefined,
    tokenType: typeof json?.token_type === 'string' ? json.token_type : 'Bearer',
    scope: typeof json?.scope === 'string' ? json.scope : undefined,
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined,
  };
}

function tokenEndpointBody(params) {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') body.set(key, String(value));
  }
  return body;
}

function tokenEndpointHeaders(clientId, clientSecret, authMethod) {
  const headers = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (authMethod === 'client_secret_basic' && clientSecret !== undefined) {
    headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`;
  }
  return headers;
}

/** 用授权码换 token。 */
export async function exchangeCode(metadata, params, options = {}) {
  const endpoint = typeof metadata.token_endpoint === 'string' ? metadata.token_endpoint : '';
  if (endpoint === '') throw new ManagerError('oauth-no-token', '授权服务器元数据里没有 token_endpoint');
  const body = tokenEndpointBody({
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
    client_id: params.clientId,
    code_verifier: params.verifier,
    resource: params.resource,
    client_secret: params.authMethod === 'client_secret_post' ? params.clientSecret : undefined,
  });
  const json = await fetchJson(endpoint, {
    ...options,
    method: 'POST',
    headers: tokenEndpointHeaders(params.clientId, params.clientSecret, params.authMethod),
    body,
  });
  return normalizeTokenResponse(json);
}

/** 用 refresh_token 续期。 */
export async function refreshAccessToken(credential, options = {}) {
  const endpoint = typeof credential?.tokenEndpoint === 'string' ? credential.tokenEndpoint : '';
  const refreshToken = typeof credential?.refreshToken === 'string' ? credential.refreshToken : '';
  if (endpoint === '' || refreshToken === '') {
    throw new ManagerError('oauth-no-refresh', '这条授权没有 refresh_token，无法自动续期；请重新点「一键授权」');
  }
  // RFC 8707：resource 必须与授权时一致，scope 也不能少。
  // 少了 resource，授权服务器会按默认受众签发——token 本身有效，
  // 但资源端校验 audience 时直接判 invalid_token（表现就是「刚续的 token 立刻 401」）。
  const body = tokenEndpointBody({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: credential.clientId,
    resource: credential.resource,
    scope: credential.scope,
    client_secret: credential.authMethod === 'client_secret_post' ? credential.clientSecret : undefined,
  });
  const json = await fetchJson(endpoint, {
    ...options,
    method: 'POST',
    headers: tokenEndpointHeaders(credential.clientId, credential.clientSecret, credential.authMethod),
    body,
  });
  const next = normalizeTokenResponse(json);
  return {
    ...next,
    refreshToken: next.refreshToken ?? refreshToken,
    // 有些授权服务器续期响应不回 scope：沿用原来申请到的，别把 scope 弄丢
    scope: next.scope ?? credential.scope,
  };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

/**
 * 回调落地页：成功后自动把标签页送回 DSH（origin），并尝试关掉自己；
 * 两条都失败时（浏览器策略限制）留一个可点的返回按钮，不让用户停在死页面。
 */
function callbackPage(ok, title, detail, origin) {
  const color = ok ? '#2f9e6e' : '#c0392b';
  const back = ok && typeof origin === 'string' && /^https?:\/\//.test(origin) ? origin : '';
  const backBlock = back === ''
    ? ''
    : `<p class="back"><a href="${escapeHtml(back)}">返回 DeepSeek Harness</a> · 1 秒后自动返回</p>`;
  const script = back === ''
    ? "<script>setTimeout(function(){try{window.close()}catch(e){}},900)</script>"
    : `<script>setTimeout(function(){try{location.replace(${JSON.stringify(back)})}catch(e){}},1000);`
      + "setTimeout(function(){try{window.close()}catch(e){}},1600)</script>";
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>
  body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
       font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;background:#fafafa;color:#1b1d21}
  .card{max-width:420px;padding:36px 32px;background:#fff;border-radius:16px;text-align:center;
        box-shadow:0 1px 2px rgba(16,24,40,.06),0 12px 32px rgba(16,24,40,.08)}
  .dot{width:44px;height:44px;border-radius:50%;margin:0 auto 18px;display:flex;align-items:center;
       justify-content:center;font-size:24px;color:#fff;background:${color}}
  h1{font-size:17px;margin:0 0 8px}
  p{margin:0;color:#61666b;font-size:13.5px}
  .back{margin-top:16px;font-size:12.5px}
  .back a{color:#4d6bfe;text-decoration:none}
</style></head><body><div class="card">
<div class="dot">${ok ? '✓' : '!'}</div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p>
${backBlock}
</div>${script}</body></html>`;
}

/** 把 DSH 应用窗口拉到前台（macOS / Windows 尽力而为，失败只记日志）。 */
export function activateApplication(appName, logger) {
  const name = typeof appName === 'string' && appName !== '' ? appName : 'DeepSeek Harness';
  const command = process.platform === 'darwin'
    ? ['open', ['-a', name]]
    : process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', name]]
      : undefined;
  if (command === undefined) return false;
  try {
    const child = spawn(command[0], command[1], { stdio: 'ignore', detached: true });
    child.on('error', (error) => logger?.debug?.(`[mcp-hub] 唤起应用失败：${error.message}`));
    child.unref();
    return true;
  } catch (error) {
    logger?.debug?.(`[mcp-hub] 唤起应用失败：${error?.message ?? error}`);
    return false;
  }
}

/** 尽力打开系统浏览器；失败只记日志（UI 里还有可点的链接）。 */
export function openExternal(url, logger) {
  const command = process.platform === 'darwin'
    ? ['open', [url]]
    : process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]];
  try {
    const child = spawn(command[0], command[1], { stdio: 'ignore', detached: true });
    child.on('error', (error) => logger?.warn?.(`[mcp-hub] 打开浏览器失败：${error.message}`));
    child.unref();
    return true;
  } catch (error) {
    logger?.warn?.(`[mcp-hub] 打开浏览器失败：${error?.message ?? error}`);
    return false;
  }
}

/**
 * 发起一次完整的授权流程。
 *
 * 返回时回环端口已在监听、授权 URL 已就绪；`result` 在用户完成授权后 resolve 出 token 集合。
 *
 * @param {object} options
 * @param {string} options.serverUrl - 资源（MCP 服务）URL。
 * @param {string} [options.issuer] - 已知授权服务器地址（目录里声明的优先）。
 * @param {string} [options.scope] - 申请的 scope。
 * @param {string} [options.clientName] - 动态注册时展示的应用名。
 * @param {number} [options.timeoutMs] - 等待用户授权的超时。
 * @param {Function} [options.fetchImpl] - 便于测试。
 * @returns {Promise<{authorizeUrl: string, redirectUri: string, issuer: string, clientId: string, result: Promise<object>, cancel: Function}>}
 */
export async function startAuthFlow(options) {
  const {
    serverUrl,
    issuer: issuerHint,
    scope,
    origin,
    clientName = 'DeepSeek Harness · MCP 中心',
    timeoutMs = OAUTH_TIMEOUT_MS,
    fetchImpl = fetch,
    logger,
  } = options;
  const resource = await discoverResource(serverUrl, { fetchImpl, logger });
  const issuer = issuerHint
    ?? (Array.isArray(resource?.authorization_servers) ? resource.authorization_servers[0] : undefined)
    ?? new URL(serverUrl).origin;
  const metadata = await discoverAuthServer(issuer, { fetchImpl, logger });
  // 资源端声明的 scopes_supported 就是「访问这个 MCP 需要的权限」，
  // 不带 scope 的话授权服务器可能发一个宽权限（如 auth_all）的 token，
  // 资源端反而会因为 scope 不匹配判成 invalid_token。
  const resourceScopes = Array.isArray(resource?.scopes_supported)
    ? resource.scopes_supported.filter((item) => typeof item === 'string' && item !== '')
    : [];
  const effectiveScope = typeof scope === 'string' && scope !== ''
    ? scope
    : resourceScopes.join(' ') || undefined;

  const httpServer = createServer();
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', resolve);
  });
  const address = httpServer.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;

  let settled = false;
  let timer;
  let resolveResult;
  let rejectResult;
  const result = new Promise((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  // 防止没人 await 时出现 unhandledRejection
  result.catch(() => {});

  const finish = (error, value) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    httpServer.close(() => {});
    if (error !== undefined && error !== null) rejectResult(error);
    else resolveResult(value);
  };

  let client;
  let pkce;
  let state;
  let authorizeUrl;
  try {
    client = await registerClient(metadata, redirectUri, clientName, { fetchImpl, logger });
    pkce = createPkce();
    state = base64url(randomBytes(16));
    authorizeUrl = buildAuthorizeUrl(metadata, {
      clientId: client.clientId,
      redirectUri,
      scope: effectiveScope,
      state,
      challenge: pkce.challenge,
      resource: serverUrl,
    });
  } catch (error) {
    httpServer.close(() => {});
    throw error;
  }

  httpServer.on('request', async (request, response) => {
    const url = new URL(request.url ?? '/', redirectUri);
    if (url.pathname !== CALLBACK_PATH) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }
    const errorCode = url.searchParams.get('error');
    if (errorCode !== null) {
      const description = url.searchParams.get('error_description') ?? errorCode;
      response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
        .end(callbackPage(false, '授权未完成', description));
      finish(new ManagerError('oauth-denied', `授权被拒绝：${description}`));
      return;
    }
    if (url.searchParams.get('state') !== state) {
      response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
        .end(callbackPage(false, '回调校验失败', 'state 不匹配，可能是伪造的回调请求。'));
      return;
    }
    const code = url.searchParams.get('code');
    if (code === null || code === '') {
      response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
        .end(callbackPage(false, '授权未完成', '没有拿到授权码。'));
      finish(new ManagerError('oauth-no-code', '回调里没有授权码'));
      return;
    }
    // 先回页面，避免用户等 token 交换
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      .end(callbackPage(true, '授权完成', '正在返回 MCP 中心…如果没有自动跳转，点下面的链接。', origin));
    try {
      const tokens = await exchangeCode(metadata, {
        code,
        redirectUri,
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        authMethod: client.authMethod,
        verifier: pkce.verifier,
        resource: serverUrl,
      }, { fetchImpl, logger });
      finish(null, {
        ...tokens,
        tokenEndpoint: metadata.token_endpoint,
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        authMethod: client.authMethod,
        issuer,
        scope: tokens.scope ?? scope,
      });
    } catch (error) {
      finish(error);
    }
  });

  timer = setTimeout(() => {
    finish(new ManagerError('oauth-timeout', `等待授权超时（${Math.round(timeoutMs / 1000)} 秒），请重试`));
  }, timeoutMs);
  timer.unref?.();

  return {
    authorizeUrl,
    redirectUri,
    issuer,
    scope: effectiveScope ?? '',
    resourceScopes,
    clientId: client.clientId,
    result,
    cancel(reason = '用户取消了授权') {
      finish(new ManagerError('oauth-cancelled', reason));
    },
  };
}

/**
 * 取 JWT 里的 scope 声明（不校验签名）。授权服务器可能无视我们请求的 scope，
 * 这里只用来在 UI 里把「它到底发了什么」讲清楚。
 */
export function decodeJwtScope(token) {
  if (typeof token !== 'string') return undefined;
  const parts = token.split('.');
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return typeof payload?.scope === 'string' ? payload.scope : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 判断凭据是否即将过期（默认提前 90 秒续期）。
 *
 * @param {object} credential - 已保存的凭据。
 * @param {number} [skewMs] - 提前量。
 * @returns {boolean} 需要续期时为 true。
 */
export function isExpiring(credential, skewMs = 90_000) {
  if (!isPlainObject(credential) || credential.kind !== 'oauth') return false;
  const expiresAt = Number(credential.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return false;
  return Date.now() >= expiresAt - skewMs;
}
