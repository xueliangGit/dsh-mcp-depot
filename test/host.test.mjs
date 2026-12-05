import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeCatalogEntry, extractEntries } from '../lib/catalog.js';
import { autoTagsOf, decorateServers } from '../lib/inventory.js';
import { normalizeMarket, normalizeRegistries, applyPrefsPatch, emptyPrefs } from '../lib/prefs.js';
import { normalizeCredential, maskSecret, credentialView, credentialHeaders, CredentialStore } from '../lib/credentials.js';
import * as oauth from '../lib/oauth.js';
import { applyCredential } from '../lib/config.js';

test('extractEntries 兼容三种目录形态', () => {
  assert.equal(extractEntries({ connectors: [{ id: 'a' }] }).length, 1);
  assert.equal(extractEntries({ items: [{ id: 'a' }, { id: 'b' }] }).length, 2);
  assert.equal(extractEntries([{ id: 'a' }]).length, 1);
  assert.equal(extractEntries({ nope: true }).length, 0);
});

test('normalizeCatalogEntry 归一 transport 并丢弃非法条目', () => {
  const entry = normalizeCatalogEntry({
    id: 'demo',
    name: 'Demo',
    servers: [{ serverName: 'demo', transport: 'http', url: 'https://example.com/mcp' }],
  }, 'src');
  assert.equal(entry.servers[0].transport, 'streamable-http');
  assert.equal(entry.sourceId, 'src');
  assert.equal(normalizeCatalogEntry({ id: 'bad', servers: [] }, 'src'), undefined);
  assert.equal(normalizeCatalogEntry({ id: 'bad', servers: [{ serverName: '横线 不合法', transport: 'stdio', command: 'x' }] }, 'src'), undefined);
});

test('autoTagsOf 产出来源/传输/状态标签', () => {
  const tags = autoTagsOf({ origin: 'market', transport: 'streamable-http', status: 'connected' });
  assert.deepEqual(tags, ['origin:market', 'transport:streamable-http', 'status:connected']);
});

test('decorateServers 让市场记录优先于受管来源', () => {
  const servers = [{ serverName: 'demo', origin: 'managed', transport: 'stdio', status: 'connected' }];
  const prefsServers = { demo: { market: { id: 'demo', name: 'Demo' }, tags: ['自建'] } };
  const [decorated] = decorateServers(servers, prefsServers);
  assert.equal(decorated.origin, 'market');
  assert.equal(decorated.market.id, 'demo');
  assert.deepEqual(decorated.customTags, ['自建']);
  assert.ok(decorated.tags.includes('origin:market'));
});

test('normalizeMarket 保留目录标签但不接受非法 id', () => {
  const market = normalizeMarket({ id: 'demo', name: 'Demo', tags: ['a', 'a', 'b'] });
  assert.deepEqual(market.tags, ['a', 'b']);
  assert.equal(normalizeMarket({ name: 'no id' }), undefined);
});

test('normalizeRegistries 去重并限制数量', () => {
  const list = normalizeRegistries([
    { url: 'https://a.example.com/c.json' },
    { url: 'https://a.example.com/c.json' },
    { url: 'ftp://nope' },
  ]);
  assert.equal(list.length, 1);
  assert.equal(list[0].enabled, true);
});

test('applyPrefsPatch 只认白名单字段', () => {
  const base = emptyPrefs().servers.demo ?? { tags: [] };
  const next = applyPrefsPatch(base, { note: 'hello', evil: 1 });
  assert.equal(next.note, 'hello');
  assert.equal('evil' in next, false);
});


test('normalizeCredential 校验类型/头名/变量名', () => {
  assert.deepEqual(normalizeCredential({ kind: 'header', header: 'X-Api-Key', value: '  abc123  ' }), {
    kind: 'header', header: 'X-Api-Key', scheme: '', value: 'abc123',
  });
  assert.equal(normalizeCredential({ kind: 'header', value: 'a' }).header, 'Authorization');
  assert.throws(() => normalizeCredential({ kind: 'header', header: 'bad header', value: 'x' }), /不合法/);
  assert.throws(() => normalizeCredential({ kind: 'env', name: '1BAD', value: 'x' }), /不合法/);
  assert.throws(() => normalizeCredential({ kind: 'header', value: '   ' }), /不能为空/);
  assert.throws(() => normalizeCredential({ kind: 'nope', value: 'x' }), /不支持的凭据类型/);
});

test('maskSecret 只留末 4 位，很短时全遮', () => {
  assert.equal(maskSecret('sk-1234567890abcd'), '••••••abcd');
  assert.equal(maskSecret('short'), '•••••');
  assert.equal(maskSecret(''), '');
});

test('credentialView 不含明文', () => {
  const view = credentialView({ kind: 'header', header: 'Authorization', scheme: 'Bearer ', value: 'super-secret' });
  assert.equal(view.configured, true);
  assert.equal(view.masked.includes('secret'), false);
  assert.equal(JSON.stringify(view).includes('super-secret'), false);
});

test('applyCredential 按 transport 注入 headers / env', () => {
  const http = applyCredential({ transport: 'streamable-http', headers: { A: '1' } },
    { kind: 'header', header: 'Authorization', scheme: 'Bearer ', value: 'tok' });
  assert.deepEqual(http.headers, { A: '1', Authorization: 'Bearer tok' });
  const stdio = applyCredential({ transport: 'stdio' }, { kind: 'env', name: 'API_KEY', value: 'k' });
  assert.deepEqual(stdio.env, { API_KEY: 'k' });
  // 类型与 transport 不匹配时原样返回
  assert.equal(applyCredential({ transport: 'stdio' }, { kind: 'header', header: 'A', value: 'x' }).headers, undefined);
  assert.equal(applyCredential({ transport: 'streamable-http' }, undefined).headers, undefined);
});

test('CredentialStore 往返：0600 落盘、读回、清除', async () => {
  const { mkdtemp, stat } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'mcp-hub-cred-'));
  const path = join(dir, 'credentials-test.json');
  const store = new CredentialStore({ path, logger: { warn: () => {} } });
  await store.load();
  await store.set('demo', { kind: 'header', header: 'Authorization', scheme: 'Bearer ', value: 'abc123456' });
  assert.equal(store.view('demo').masked, '••••••3456');
  assert.equal((await stat(path)).mode & 0o777, 0o600);

  const again = new CredentialStore({ path, logger: { warn: () => {} } });
  await again.load();
  assert.equal(again.get('demo').value, 'abc123456');

  await again.clear('demo');
  assert.equal(again.has('demo'), false);
});

test('OAuth：PKCE 与授权 URL 参数齐全', () => {
  const { createPkce, buildAuthorizeUrl, resourceMetadataCandidates } = oauth;
  const pkce = createPkce();
  assert.ok(pkce.verifier.length >= 43);
  assert.notEqual(pkce.challenge, pkce.verifier);
  const url = new URL(buildAuthorizeUrl({
    authorization_endpoint: 'https://auth.example.com/authorize',
  }, {
    clientId: 'cid',
    redirectUri: 'http://127.0.0.1:1234/callback',
    scope: 'read write',
    state: 'st',
    challenge: pkce.challenge,
    resource: 'https://mcp.example.com/mcp',
  }));
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('scope'), 'read write');
  assert.equal(url.searchParams.get('resource'), 'https://mcp.example.com/mcp');
  assert.deepEqual(resourceMetadataCandidates('https://mcp.example.com/mcp'), [
    'https://mcp.example.com/.well-known/oauth-protected-resource/mcp',
    'https://mcp.example.com/.well-known/oauth-protected-resource',
  ]);
});

test('OAuth 凭据：归一化、掩码、注入 Authorization、过期判定', async () => {
  const credential = normalizeCredential({
    kind: 'oauth',
    accessToken: 'at-abcdefgh1234',
    refreshToken: 'rt-1',
    expiresAt: Date.now() + 60_000,
    tokenEndpoint: 'https://auth.example.com/token',
    clientId: 'cid',
  });
  assert.equal(credential.value, 'at-abcdefgh1234');
  assert.equal(credential.tokenType, 'Bearer');
  const view = credentialView(credential);
  assert.equal(view.kind, 'oauth');
  assert.ok(!JSON.stringify(view).includes('abcdefgh'));
  assert.equal(view.refreshable, true);
  assert.deepEqual(credentialHeaders(credential), { Authorization: 'Bearer at-abcdefgh1234' });
  // 60s 后过期 → 提前 90s 就认为该续期
  assert.equal(oauth.isExpiring(credential), true);
  assert.equal(oauth.isExpiring({ ...credential, expiresAt: Date.now() + 600_000 }), false);

  const config = applyCredential({ transport: 'streamable-http' }, credential);
  assert.equal(config.headers.Authorization, 'Bearer at-abcdefgh1234');
});

test('OAuth：完整授权码 + PKCE 流程（本地 mock 授权服务器）', async () => {
  const { createServer } = await import('node:http');
  let challenge = '';
  const mock = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const port = mock.address().port;
    const json = (status, body) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (url.pathname === '/.well-known/oauth-protected-resource') return json(200, { authorization_servers: [`http://127.0.0.1:${port}`] });
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, {
        authorization_endpoint: `http://127.0.0.1:${port}/authorize`,
        token_endpoint: `http://127.0.0.1:${port}/token`,
        registration_endpoint: `http://127.0.0.1:${port}/register`,
        token_endpoint_auth_methods_supported: ['none'],
      });
    }
    if (url.pathname === '/register') return json(201, { client_id: 'cid', token_endpoint_auth_method: 'none' });
    if (url.pathname === '/authorize') {
      challenge = url.searchParams.get('code_challenge') ?? '';
      response.writeHead(302, { location: `${url.searchParams.get('redirect_uri')}?code=c1&state=${url.searchParams.get('state')}` }).end();
      return;
    }
    if (url.pathname === '/token') {
      let body = '';
      for await (const chunk of request) body += chunk;
      const params = new URLSearchParams(body);
      if (params.get('code') !== 'c1' || params.get('code_verifier') === null) return json(400, { error: 'invalid_grant' });
      return json(200, { access_token: 'at-live', refresh_token: 'rt-live', expires_in: 120, token_type: 'Bearer' });
    }
    response.writeHead(404).end('no');
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  try {
    const port = mock.address().port;
    const flow = await oauth.startAuthFlow({ serverUrl: `http://127.0.0.1:${port}/mcp` });
    assert.ok(flow.authorizeUrl.includes('code_challenge_method=S256'));
    const step = await fetch(flow.authorizeUrl, { redirect: 'manual' });
    await fetch(step.headers.get('location'));
    const tokens = await flow.result;
    assert.equal(tokens.accessToken, 'at-live');
    assert.equal(tokens.refreshToken, 'rt-live');
    assert.notEqual(challenge, '');
    assert.ok(tokens.expiresAt > Date.now());
  } finally {
    mock.close();
  }
});

test('scopeInfo：授权 scope 诊断信息可持久化且驱动 UI 判定', async () => {
  const { normalizeServerPrefs, applyPrefsPatch } = await import('../lib/prefs.js');
  const merged = applyPrefsPatch({}, { scopeInfo: { granted: 'auth_all', required: 'mcp' } });
  assert.deepEqual(merged.scopeInfo, { granted: 'auth_all', required: 'mcp' });
  const long = normalizeServerPrefs({ scopeInfo: { granted: 'x'.repeat(500), required: '' } });
  assert.equal(long.scopeInfo.granted.length, 200);
});

test('decodeJwtScope：能读出 JWT 的 scope 声明', async () => {
  const { decodeJwtScope } = await import('../lib/oauth.js');
  const payload = Buffer.from(JSON.stringify({ scope: 'auth_all' })).toString('base64url');
  const token = `a.${payload}.c`;
  assert.equal(decodeJwtScope(token), 'auth_all');
  assert.equal(decodeJwtScope('not-a-jwt'), undefined);
});
