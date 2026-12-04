import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeCatalogEntry, extractEntries } from '../lib/catalog.js';
import { autoTagsOf, decorateServers } from '../lib/inventory.js';
import { normalizeMarket, normalizeRegistries, applyPrefsPatch, emptyPrefs } from '../lib/prefs.js';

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
