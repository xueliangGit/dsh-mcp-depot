import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { normalizeCatalogEntry, extractEntries, createCatalog } from '../lib/catalog.js';
import { autoTagsOf, decorateServers, facetTagCounts } from '../lib/inventory.js';
import { detectApp, groupServersByApp, detectVendor, groupServersByTag } from '../lib/apps.js';
import { parseRdapEntities, parseWhoisText, ownerFromEntityName, ownerFromCertSubject, parseRdapBootstrap, createDomainLookup } from '../lib/domain-lookup.js';
import { normalizeMarket, normalizeRegistries, applyPrefsPatch, emptyPrefs } from '../lib/prefs.js';
import { normalizeCredential, maskSecret, credentialView, credentialHeaders, CredentialStore } from '../lib/credentials.js';
import * as oauth from '../lib/oauth.js';
import { applyCredential } from '../lib/config.js';
import { registerTools } from '../lib/tools.js';

test('对话工具名统一用 mcp_depot_ 前缀，不再与社区版 mcp_manager_* 撞名', () => {
  const registered = [];
  const ctx = {
    tools: { register: (definition) => { registered.push(definition.name); return () => {}; } },
    effect: (fn) => fn(),
  };
  registerTools(ctx, { /* 工具注册阶段不碰 manager */ });

  assert.ok(registered.length > 15, `应注册一批工具，实际 ${registered.length}`);
  for (const name of registered) {
    assert.ok(name.startsWith('mcp_depot_'), `工具名应以 mcp_depot_ 开头：${name}`);
    assert.ok(!name.startsWith('mcp_manager_'), `不该再出现旧前缀：${name}`);
  }
  // 关键工具一个都不能少（改名是破坏性变更，得盯着）
  for (const expected of [
    'mcp_depot_list', 'mcp_depot_probe', 'mcp_depot_add', 'mcp_depot_remove',
    'mcp_depot_set_enabled', 'mcp_depot_scan', 'mcp_depot_import', 'mcp_depot_export',
    'mcp_depot_market_list', 'mcp_depot_market_install',
  ]) {
    assert.ok(registered.includes(expected), `缺少工具 ${expected}`);
  }
});

test('extractEntries 兼容三种目录形态', () => {
  assert.equal(extractEntries({ connectors: [{ id: 'a' }] }).length, 1);
  assert.equal(extractEntries({ items: [{ id: 'a' }, { id: 'b' }] }).length, 2);
  assert.equal(extractEntries([{ id: 'a' }]).length, 1);
  assert.equal(extractEntries({ nope: true }).length, 0);
});

test('市场「已安装」以现存服务为准：清单里删掉后不能还显示已安装', async () => {
  const catalog = createCatalog({
    config: {
      catalogPath: join(tmpdir(), `hub-catalog-${randomUUID()}.json`),
      registryUrls: [{ id: 'r', label: 'R', url: 'https://example.com/catalog.json' }],
    },
    prefs: {
      snapshot: () => ({
        ui: {},
        servers: {
          ghost: { market: { id: 'pkg-ghost', sourceId: 'r' } },
          real: { market: { id: 'pkg-real', sourceId: 'r' } },
        },
      }),
    },
  });

  // 只给 prefs 里的市场标记：两个都算「已安装」（老行为，会留下幽灵）
  assert.equal((await catalog.installed()).size, 2);

  // 传了现存服务名单：只有还活着的才算
  const installed = await catalog.installed({ live: new Set(['real']) });
  assert.equal(installed.has('pkg-ghost'), false, '服务已删，市场标记只是残留，不能再算已安装');
  assert.equal(installed.has('pkg-real'), true);
  assert.equal(installed.size, 1);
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

test('标签分面计数：单选时显示各自总数，多选（交集）时才显示「加上它之后还剩几个」', () => {
  const servers = [
    { id: 'a', serverName: 'a', tags: ['内网', '研发'], status: 'connected' },
    { id: 'b', serverName: 'b', tags: ['内网', '生产'], status: 'connected' },
    { id: 'c', serverName: 'c', tags: ['研发'], status: 'connected' },
    { id: 'd', serverName: 'd', tags: ['研发', '生产'], status: 'connected' },
  ];

  // 不带任何筛选：全局个数
  const all = facetTagCounts(servers, { selected: [] });
  const byTag = new Map(all.map((item) => [item.tag, item.count]));
  assert.equal(byTag.get('内网'), 2);
  assert.equal(byTag.get('研发'), 3);
  assert.equal(byTag.get('生产'), 2);

  // 单选模式：只选了一个标签 —— 数字仍是各自总数，不跳数
  const withResearch = facetTagCounts(servers, { selected: ['研发'] });
  const after = new Map(withResearch.map((item) => [item.tag, item.count]));
  assert.equal(after.get('内网'), 2, '单选时「内网」仍显示自己的总数 2');
  assert.equal(after.get('生产'), 2, '单选时「生产」仍显示自己的总数 2');
  assert.equal(after.get('研发'), 3, '选中标签的计数保持自身总数，不因其它筛选跳变');

  // 多选模式（选了 2 个及以上）= 交集：未选中的标签显示「再加它之后还剩几个」
  const multi = facetTagCounts(servers, { selected: ['内网', '生产'] });
  const multiMap = new Map(multi.map((item) => [item.tag, item.count]));
  assert.equal(multiMap.get('研发'), 0, '交集模式下「研发」应显示交叉后剩余 0 个');
  assert.equal(multiMap.get('内网'), 2, '交集模式下已选中的标签显示自身总数，保持稳定');
  assert.equal(multiMap.get('生产'), 2, '交集模式下已选中的标签显示自身总数，保持稳定');
});

test('分面计数先过掉基线筛选（状态/来源/服务商），标签本身最后算', () => {
  const servers = [
    { serverName: 'a', tags: ['内网', '研发'], status: 'connected', origin: 'managed' },
    { serverName: 'b', tags: ['内网'], status: 'failed', origin: 'managed' },
    { serverName: 'c', tags: ['研发'], status: 'connected', origin: 'market' },
  ];
  const connectedOnly = (server) => server.status === 'connected';

  const plain = new Map(facetTagCounts(servers, { selected: [] }).map((i) => [i.tag, i.count]));
  assert.equal(plain.get('内网'), 2, '不带基线筛选时按全局算');
  assert.equal(plain.get('研发'), 2);

  const scoped = new Map(
    facetTagCounts(servers, { selected: [], baseFilter: connectedOnly }).map((i) => [i.tag, i.count]),
  );
  assert.equal(scoped.get('内网'), 1, '基线只留 connected，「内网」应只剩 a');
  assert.equal(scoped.get('研发'), 2, 'a 和 c 都是 connected 且带「研发」');
});

test('插件不内置任何具体 MCP：没有产品目录', async () => {
  const apps = await import('../lib/apps.js');
  assert.equal('VENDOR_CATALOG' in apps, false, '不应再有内置厂商目录');
  assert.equal('APP_CATALOG' in apps, false, '不应再有内置应用目录');
  assert.equal('suggestTags' in apps, false, '标签建议依赖内置厂商信息，已随目录移除');
});

test('域名归属：证书 subject 里只有公司名才算数', () => {
  assert.equal(ownerFromCertSubject({ O: 'Microsoft Corporation', CN: 'www.microsoft.com' }), 'Microsoft');
  // 通配符证书的 O 是域名，不是公司
  assert.equal(ownerFromCertSubject({ O: '*.chanjet.com', CN: '*.chanjet.com' }), '');
  // O 里直接填域名也不是公司名
  assert.equal(ownerFromCertSubject({ O: 'github.com', CN: 'github.com' }), '');
  // O 不可用时看 CN，但 CN 是域名同样不算
  assert.equal(ownerFromCertSubject({ CN: 'api.openai.com' }), '');
  assert.equal(ownerFromCertSubject(null), '');
});

test('域名归属：RDAP 里能取出持有者组织名', () => {
  const payload = {
    entities: [
      { roles: ['registrar'], vcardArray: ['vcard', [['fn', {}, 'text', 'Alibaba Cloud Computing (Beijing) Co., Ltd.']]] },
      {
        roles: ['registrant'],
        vcardArray: ['vcard', [['fn', {}, 'text', '畅捷通信息技术股份有限公司'], ['org', {}, 'text', '畅捷通信息技术股份有限公司']]],
      },
    ],
  };
  const info = parseRdapEntities(payload);
  assert.equal(info.owner, '畅捷通信息技术股份有限公司');
  assert.equal(info.registrar, 'Alibaba Cloud Computing');
});

test('域名归属：只有注册商时 owner 留空，不拿注册商顶替', () => {
  const payload = {
    entities: [
      { roles: ['registrar'], vcardArray: ['vcard', [['fn', {}, 'text', 'MarkMonitor Inc.']]] },
    ],
  };
  // microsoft.com / github.com 都是这个形状：registrar 是 MarkMonitor，
  // 拿它当持有者会把一堆大公司误标成同一家。
  const info = parseRdapEntities(payload);
  assert.equal(info.owner, '');
  assert.equal(info.registrar, 'MarkMonitor');
});

test('域名归属：持有者被隐私保护时 owner 留空', () => {
  const payload = {
    entities: [
      { roles: ['registrar'], vcardArray: ['vcard', [['fn', {}, 'text', 'MarkMonitor Inc.']]] },
      { roles: ['registrant'], vcardArray: ['vcard', [['fn', {}, 'text', 'REDACTED FOR PRIVACY']]] },
    ],
  };
  const info = parseRdapEntities(payload);
  assert.equal(info.owner, '');
  assert.equal(info.registrar, 'MarkMonitor');
});

test('域名归属：WHOIS 文本（.cn 走 CNNIC）能取出持有者', () => {
  const text = `
Domain Name: chanjet.com.cn
Registrant: 畅捷通信息技术股份有限公司
Registrant Contact Email: xcw@chanjet.com
Sponsoring Registrar: Alibaba Cloud Computing (Beijing) Co., Ltd.
`;
  const info = parseWhoisText(text);
  assert.equal(info.owner, '畅捷通信息技术股份有限公司');
  assert.equal(info.registrar, 'Alibaba Cloud Computing');
});

test('域名归属：WHOIS 里的 REDACTED 要当作没查到', () => {
  const text = `
Domain Name: google.com
Registrant Organization: REDACTED FOR PRIVACY
Registrar: Markmonitor Inc.
`;
  const info = parseWhoisText(text);
  assert.equal(info.owner, '');
  assert.equal(info.registrar, 'Markmonitor');
});

test('域名归属：实体名要清洗成可读的公司名', () => {
  assert.equal(ownerFromEntityName('Alibaba Cloud Computing (Beijing) Co., Ltd.'), 'Alibaba Cloud Computing');
  assert.equal(ownerFromEntityName('阿里云计算有限公司（万网）'), '阿里云计算有限公司');
  assert.equal(ownerFromEntityName('REDACTED FOR PRIVACY'), '');
  assert.equal(ownerFromEntityName('Data Redacted for Privacy'), '');
  // 泛称不是公司名（x.ai 的 registrant 就是 Domain Administrator）
  assert.equal(ownerFromEntityName('Domain Administrator'), '');
  assert.equal(ownerFromEntityName('  '), '');
});

test('域名归属：查不到就返回空，不猜', () => {
  const empty = { owner: '', registrar: '' };
  assert.deepEqual(parseRdapEntities({ entities: [] }), empty);
  assert.deepEqual(parseRdapEntities(null), empty);
  assert.deepEqual(parseWhoisText(''), empty);
  assert.deepEqual(parseWhoisText('No match for "NOWHERE.TLD".'), empty);
});

test('域名归属：查表带缓存，同一个域名只查一次', async () => {
  const calls = [];
  const lookup = createDomainLookup({
    fetchImpl: async (url) => {
      calls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          entities: [
            { roles: ['registrant'], vcardArray: ['vcard', [['fn', {}, 'text', 'Example Inc.']]] },
            { roles: ['registrar'], vcardArray: ['vcard', [['fn', {}, 'text', 'MarkMonitor Inc.']]] },
          ],
        }),
      };
    },
  });
  const first = await lookup('example.com');
  const second = await lookup('example.com');
  assert.deepEqual(first, { owner: 'Example', registrar: 'MarkMonitor' });
  assert.deepEqual(second, first);
  assert.equal(calls.length, 1, '同一个域名只应查一次');
  assert.ok(calls[0].includes('example.com'));
});

test('域名归属：网络失败返回空结果，不抛错', async () => {
  const lookup = createDomainLookup({
    fetchImpl: async () => { throw new Error('network down'); },
  });
  assert.deepEqual(await lookup('example.com'), { owner: '', registrar: '' });
});

test('域名归属：IANA bootstrap 能解析出 TLD → 注册局地址', () => {
  const payload = {
    services: [
      [['com', 'net'], ['https://rdap.verisign.com/com/v1/']],
      [['io'], ['http://insecure.example/rdap/', 'https://rdap.identitydigital.services/rdap/']],
    ],
  };
  const map = parseRdapBootstrap(payload);
  assert.equal(map.get('com'), 'https://rdap.verisign.com/com/v1/');
  assert.equal(map.get('net'), 'https://rdap.verisign.com/com/v1/');
  // 优先 https，并补上结尾的 /
  assert.equal(map.get('io'), 'https://rdap.identitydigital.services/rdap/');
  assert.equal(parseRdapBootstrap(null).size, 0);
  assert.equal(parseRdapBootstrap({ services: [] }).size, 0);
});

test('域名归属：内置表里的 TLD 不去读 bootstrap（省掉一次慢请求）', async () => {
  const calls = [];
  const lookup = createDomainLookup({
    fetchImpl: async (url) => {
      calls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({ services: [[['com'], ['https://bootstrap.example/']]] }),
      };
    },
  });
  await lookup('example.com');
  assert.equal(calls.length, 1, '只应请求注册局，不应请求 bootstrap');
  assert.ok(calls[0].startsWith('https://rdap.verisign.com/com/v1/domain/example.com'));
});

test('域名归属：查到持有者就自动加归属标签', () => {
  const servers = [
    { serverName: 'chanjet', origin: 'managed', transport: 'http', status: 'connected', app: { domain: 'chanjet.com.cn' } },
    { serverName: 'unknown', origin: 'managed', transport: 'http', status: 'connected', app: { domain: 'nowhere.example' } },
  ];
  decorateServers(servers, {}, { 'chanjet.com.cn': { owner: '畅捷通信息技术股份有限公司', registrar: '阿里云计算' } });
  assert.ok(servers[0].tags.includes('owner:畅捷通信息技术股份有限公司'), '应带归属标签');
  assert.equal(servers[0].app.registrar, '阿里云计算', '注册商单独挂在 app 上，用于回答「哪个服务商」');
  // 查不到就只有域名标签，不硬凑归属
  assert.equal(servers[1].tags.some((tag) => tag.startsWith('owner:')), false);
  assert.ok(servers[1].tags.includes('domain:nowhere.example'));
});

test('域名归属：目录里的厂商和在线查到的归属互不覆盖', () => {
  const servers = [
    {
      serverName: 'chanjet',
      origin: 'managed',
      transport: 'http',
      status: 'connected',
      app: { domain: 'chanjet.com.cn' },
      market: { vendor: '畅捷通' },
    },
  ];
  decorateServers(servers, {}, { 'chanjet.com.cn': { owner: '畅捷通信息技术股份有限公司' } });
  // 目录厂商是人工核过的元信息，在线归属是域名注册信息，两者并存、各用各的前缀
  assert.ok(servers[0].tags.includes('vendor:畅捷通'));
  assert.ok(servers[0].tags.includes('owner:畅捷通信息技术股份有限公司'));
});

test('按域名自动分组：同一可注册域名的不同主机归到一组', () => {
  const a = detectVendor({ serverName: 'svc-a', url: 'https://mcp.example.com/v1' });
  const b = detectVendor({ serverName: 'svc-b', url: 'https://api.example.com/v2' });
  assert.equal(a.id, 'host:example.com');
  assert.equal(b.id, a.id, '同域名下的不同主机归为一组');
  assert.equal(a.name, 'example.com', '标题就是域名——来自用户自己的连接地址');
  assert.equal(a.source, 'host');
  // 二级公共后缀要整段保留
  const cn = detectVendor({ serverName: 'x', url: 'https://mcp.foo.com.cn/v1' });
  assert.equal(cn.id, 'host:foo.com.cn');
  // 没有 URL 的本地服务退到服务名，不硬凑域名
  const local = detectVendor({ serverName: 'codegraph' });
  assert.equal(local.source, 'self');
});

test('按域名分组：同域多主机合并成一张卡，不同域名分开', () => {
  const servers = [
    { serverName: 'svc-a', url: 'https://mcp.example.com/a', status: 'connected', toolCount: 2 },
    { serverName: 'svc-b', url: 'https://mcp.example.com/b', status: 'no-tools', toolCount: 0 },
    { serverName: 'other', url: 'https://api.example.org/c', status: 'connected', toolCount: 5 },
  ];
  const withApp = servers.map((server) => ({ ...server, app: detectVendor({ serverName: server.serverName, url: server.url }) }));
  const groups = groupServersByApp(withApp);
  const byId = new Map(groups.map((group) => [group.id, group]));
  assert.equal(groups.length, 2);
  assert.equal(byId.get('host:example.com').total, 2);
  assert.equal(byId.get('host:example.org').total, 1);
});

test('按域名分组：查到归属就把持有者和注册商带到应用卡上', () => {
  const servers = [
    {
      serverName: 'svc-a',
      status: 'connected',
      toolCount: 1,
      app: { id: 'host:chanjet.com.cn', name: 'chanjet.com.cn', domain: 'chanjet.com.cn', source: 'host', owner: '畅捷通信息技术股份有限公司', registrar: '阿里云计算有限公司' },
    },
  ];
  const [group] = groupServersByApp(servers);
  assert.equal(group.owner, '畅捷通信息技术股份有限公司');
  assert.equal(group.registrar, '阿里云计算有限公司');
  // 名称仍是域名：这张卡讲的是「哪个域名」，归属是补充信息
  assert.equal(group.name, 'chanjet.com.cn');
});

test('域名自动打成标签：按标签视图不用手工打标就能按域名分组', () => {
  const tags = autoTagsOf({ origin: 'profile', transport: 'http', status: 'connected', app: { domain: 'example.com' } });
  assert.ok(tags.includes('domain:example.com'), '有域名就该派生 domain: 标签');
  // 本地服务没有域名，不该凭空造一个
  assert.equal(autoTagsOf({ origin: 'profile', transport: 'stdio', status: 'connected' }).some((tag) => tag.startsWith('domain:')), false);

  const groups = groupServersByTag([
    { id: '1', serverName: 'svc-a', status: 'connected', tags: ['domain:example.com', '内网'] },
    { id: '2', serverName: 'svc-b', status: 'connected', tags: ['domain:example.com'] },
  ]);
  const domainGroup = groups.find((group) => group.id === 'tag:domain:example.com');
  assert.ok(domainGroup, '域名标签要参与分组');
  assert.equal(domainGroup.name, 'example.com', '组名去掉 domain: 前缀');
  assert.equal(domainGroup.total, 2);
  assert.ok(groups.some((group) => group.id === 'tag:内网'), '用户标签照旧成组');
});

test('域名归属标签：按标签视图能按持有公司分组，组名不带前缀', () => {
  const groups = groupServersByTag([
    { id: '1', serverName: 'mcphub-prod', status: 'connected', tags: ['owner:畅捷通信息技术股份有限公司', 'domain:chanjet.com'] },
    { id: '2', serverName: 'mcphub-inte', status: 'connected', tags: ['owner:畅捷通信息技术股份有限公司', 'domain:chanjet.com'] },
  ]);
  const ownerGroup = groups.find((group) => group.id === 'tag:owner:畅捷通信息技术股份有限公司');
  assert.ok(ownerGroup, '归属标签要参与分组');
  assert.equal(ownerGroup.name, '畅捷通信息技术股份有限公司', '组名去掉 owner: 前缀');
  assert.equal(ownerGroup.total, 2);
});

test('detectApp 仍向后兼容：返回的分组描述带域名', () => {
  const app = detectApp({ serverName: 'svc', endpoint: 'https://mcp.example.com/a' });
  assert.equal(app.id, 'host:example.com');
  assert.equal(app.name, 'example.com');
  assert.equal(app.domain, 'example.com');
  assert.equal(app.source, 'host');
});

test('按域名分组：只有 1 个服务的域名也独立成组', () => {
  const servers = [
    { serverName: 'svc', status: 'connected', toolCount: 3, app: detectVendor({ serverName: 'svc', url: 'https://mcp.example.com/a' }) },
    { serverName: 'codegraph', status: 'connected', toolCount: 1, app: detectVendor({ serverName: 'codegraph' }) },
  ];
  const groups = groupServersByApp(servers);
  const byName = new Map(groups.map((group) => [group.name, group]));
  assert.ok(byName.has('example.com'), '单个服务的域名也要成组，UI 才能给它一张卡片');
  assert.equal(byName.get('example.com').total, 1);
  assert.equal(servers[1].app.source, 'self', '本地服务自成一组');
});

test('按标签分组：市场元数据标签（category: / vendor:）不参与分组，避免同一服务出现在多个组里', () => {
  // 市场安装时会把目录里的 category / vendor 写成自动标签：
  //   tags: ['AgentNative', 'category:调研分析', 'vendor:CaziMedia（独立服务）']
  // 这些和「按服务商」视图的信息重复，把服务复制到几个组里，看着就像同一个服务出现了两次。
  const servers = [
    {
      serverName: 'agentnative-government-open-data',
      tags: ['AgentNative', 'category:调研分析', 'vendor:CaziMedia AgentNative（独立服务）'],
      status: 'connected',
      toolCount: 22,
    },
  ];
  const groups = groupServersByTag(servers);
  const ids = groups.map((group) => group.id);

  assert.equal(ids.filter((id) => id === 'tag:category:调研分析').length, 0, 'category: 不该成为分组');
  assert.equal(ids.filter((id) => id.startsWith('tag:vendor:')).length, 0, 'vendor: 不该成为分组');
  // 只剩用户/目录自有的标签这一个分组，服务只出现一次
  assert.equal(groups.length, 1);
  assert.equal(groups[0].id, 'tag:AgentNative');
  assert.equal(groups[0].total, 1);
});

test('按标签分组：打标的服务按标签聚类，没打标的进「未分组」', () => {
  const servers = [
    { serverName: 'gateway-prod', tags: ['内网', '接口'], status: 'connected', toolCount: 5 },
    { serverName: 'gateway-inte', tags: ['内网'], status: 'no-tools', toolCount: 0 },
    { serverName: 'yunxiao', tags: ['研发'], status: 'connected', toolCount: 12 },
    { serverName: 'jira', tags: [], status: 'connected', toolCount: 55 },
  ];
  const groups = groupServersByTag(servers);
  const byId = new Map(groups.map((group) => [group.id, group]));

  // 有两个标签的服务会在每个标签组里各出现一次（多维度视图，不是分桶）
  assert.equal(byId.get('tag:内网').total, 2);
  assert.deepEqual(byId.get('tag:内网').serverNames.sort(), ['gateway-inte', 'gateway-prod']);
  assert.equal(byId.get('tag:接口').total, 1);
  assert.equal(byId.get('tag:研发').total, 1);

  // 没打标签的不能凭空消失：单独进「未分组」
  const untagged = byId.get('tag:__untagged__');
  assert.ok(untagged, '没打标签的服务要有归处');
  assert.equal(untagged.total, 1);
  assert.deepEqual(untagged.serverNames, ['jira']);
  assert.equal(untagged.name, '未分组');

  // 自动标签（origin:xxx / status:xxx）不该被当成分组依据
  const withAuto = groupServersByTag([
    { serverName: 'a', tags: ['origin:profile', 'status:connected'], status: 'connected' },
    { serverName: 'b', tags: [], status: 'connected' },
  ]);
  assert.equal(withAuto.filter((group) => group.id.startsWith('tag:origin:')).length, 0);
  assert.equal(withAuto.filter((group) => group.id.startsWith('tag:status:')).length, 0);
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

test('credentialFreshness：区分无凭据/静态/新鲜/临期/过期', async () => {
  const { credentialFreshness, REFRESH_LEAD_MS } = await import('../lib/credentials.js');
  const now = 1_000_000;
  const oauth = (expiresAt, refreshToken = 'rt') => ({ kind: 'oauth', value: 'at', refreshToken, expiresAt });

  assert.equal(credentialFreshness(undefined).state, 'none');
  assert.equal(credentialFreshness({ kind: 'header', header: 'Authorization', value: 'x' }).state, 'static');
  // 服务端没给 expires_in 时不当作过期
  assert.equal(credentialFreshness({ kind: 'oauth', value: 'at' }).state, 'fresh');
  assert.equal(credentialFreshness(oauth(now + 3_600_000), { leadMs: REFRESH_LEAD_MS, now }).state, 'fresh');
  assert.equal(credentialFreshness(oauth(now + 60_000), { leadMs: REFRESH_LEAD_MS, now }).state, 'expiring');
  assert.equal(credentialFreshness(oauth(now - 1), { leadMs: REFRESH_LEAD_MS, now }).state, 'expired');
  assert.equal(credentialFreshness(oauth(now - 1, ''), { now }).refreshable, false);
});

test('AutoRefresher：临期才续、并发去重、失败记录并冷却', async () => {
  const { AutoRefresher } = await import('../lib/refresh.js');
  let clock = 1_000_000;
  const calls = [];
  let fail = false;
  const refresher = new AutoRefresher({
    renew: async (serverName) => {
      calls.push(serverName);
      if (fail) throw new Error('refresh_token 已失效');
    },
    now: () => clock,
    leadMs: 5 * 60_000,
    cooldownMs: 1_000,
    retryMs: 60_000,
  });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const expiring = { kind: 'oauth', value: 'at', refreshToken: 'rt', expiresAt: clock + 60_000 };
  const fresh = { kind: 'oauth', value: 'at', refreshToken: 'rt', expiresAt: clock + 3_600_000 };

  // 还早就不续；header/env 凭据没有续期概念
  refresher.ensure('s1', fresh);
  assert.equal(refresher.statusOf('s1').state, 'idle');
  assert.equal(refresher.shouldRenew({ kind: 'header', value: 'x' }), false);
  // 没有 refresh_token 也不能自动续
  assert.equal(refresher.shouldRenew({ kind: 'oauth', value: 'at', expiresAt: clock - 1 }), false);
  assert.equal(calls.length, 0);

  // 同一服务连续 ensure 只触发一次续期（面板 15s 轮询不会叠加请求）
  refresher.ensure('s1', expiring);
  refresher.ensure('s1', expiring);
  await tick();
  assert.deepEqual(calls, ['s1']);
  assert.equal(refresher.statusOf('s1').state, 'ok');

  // 成功后的冷却期内不重复续
  refresher.ensure('s1', expiring);
  await tick();
  assert.equal(calls.length, 1);

  // 失败：状态与原因可读，冷却期过后才重试
  fail = true;
  clock += 5_000;
  assert.equal(await refresher.sweep([{ serverName: 's2', credential: expiring }]), 0);
  assert.equal(refresher.statusOf('s2').state, 'failed');
  assert.match(refresher.statusOf('s2').error, /refresh_token/);

  clock += 1_000;
  await refresher.sweep([{ serverName: 's2', credential: expiring }]);
  assert.equal(calls.filter((name) => name === 's2').length, 1);

  // 过了重试间隔再扫：这次成功，状态回到 ok
  fail = false;
  clock += 120_000;
  assert.equal(await refresher.sweep([{ serverName: 's2', credential: expiring }]), 1);
  assert.equal(refresher.statusOf('s2').state, 'ok');

  // 手动换了凭据：上一次的失败结论清掉
  refresher.reset('s2');
  assert.equal(refresher.statusOf('s2').state, 'idle');
});

test('启动扫描：过期令牌换新并重新注入到运行中的连接', async () => {
  const { createServer } = await import('node:http');
  const { mkdtemp, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CredentialStore } = await import('../lib/credentials.js');
  const { createManager } = await import('../lib/index.js');

  let refreshCalls = 0;
  const tokenServer = createServer((request, response) => {
    refreshCalls += 1;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600, token_type: 'Bearer' }));
  });
  await new Promise((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
  const port = tokenServer.address().port;

  const dir = await mkdtemp(join(tmpdir(), 'mcp-hub-refresh-'));
  const baseConfig = { serverName: 'demo', transport: 'streamable-http', url: 'http://127.0.0.1:9/mcp' };
  // 模拟一条 profile 静态行：条目由宿主创建，不在受管存储里
  const entry = { id: 'mcp-demo', options: { id: 'mcp-demo', name: '@deepseek-ai/dsh-mcp-client', config: { ...baseConfig } }, fiber: { config: { ...baseConfig } } };
  const updates = [];
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    loader: {
      entries: () => [entry],
      resolve: (id) => {
        if (id !== entry.id) throw new Error('missing entry');
        return entry;
      },
      create: async () => {},
      update: async (id, patch) => {
        updates.push({ id, patch });
        Object.assign(entry.options, patch);
        // 宿主重建 fiber：运行配置要跟着变，探测才读得到新头
        entry.fiber.config = { ...(entry.fiber.config ?? {}), ...(patch.config ?? {}) };
      },
      remove: async () => {},
    },
    tools: { getAll: () => [], get: () => undefined },
  };

  try {
    const seed = new CredentialStore({ path: join(dir, 'credentials.json') });
    await seed.load();
    await seed.set('demo', {
      kind: 'oauth',
      value: 'at-old',
      refreshToken: 'rt-old',
      expiresAt: Date.now() - 1_000,
      tokenEndpoint: `http://127.0.0.1:${port}/token`,
      clientId: 'cid',
    });

    const manager = createManager(ctx, {
      storePath: join(dir, 'connections.json'),
      prefsPath: join(dir, 'prefs.json'),
      credentialsPath: join(dir, 'credentials.json'),
      // 单测不碰外网：域名归属会在 snapshot 时后台发起真实查询
      domainLookup: false,
    });
    await manager.init();
    manager.stopAutoRefresh();

    const deadline = Date.now() + 3_000;
    let saved;
    while (Date.now() < deadline) {
      saved = JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8'));
      if (saved?.servers?.demo?.value === 'at-new') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    assert.equal(refreshCalls, 1);
    assert.equal(saved.servers.demo.value, 'at-new');
    assert.equal(saved.servers.demo.refreshToken, 'rt-new');
    // 换完令牌必须重连一次，否则连接还带着旧的 Authorization 头
    const injected = updates.find((item) => item.patch?.config?.headers?.Authorization === 'Bearer at-new');
    assert.ok(injected, '新令牌应被注入到条目配置');
    assert.equal(injected.id, 'mcp-demo');
    assert.equal(entry.options.config.headers['X-Keep'], undefined);
  } finally {
    tokenServer.close();
  }
});

test('探针实测：服务可连但工具没进全局表时，面板显示实测工具数而不是 0', async () => {
  const { createServer } = await import('node:http');
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createManager } = await import('../lib/index.js');

  // 本地 mock MCP 服务：initialize + tools/list 都正常
  const mock = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      const payload = JSON.parse(body || '{}');
      const reply = (result) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
      };
      if (payload.method === 'initialize') {
        reply({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mock', version: '1' } });
        return;
      }
      if (payload.method === 'tools/list') {
        reply({ tools: [{ name: 'alpha' }, { name: 'beta' }, { name: 'gamma' }] });
        return;
      }
      reply({});
    });
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  const port = mock.address().port;

  const dir = await mkdtemp(join(tmpdir(), 'mcp-hub-tools-'));
  // 关键：这个服务的工具**没有**注册进全局工具表（ctx.tools.getAll() 为空），
  // 但服务本身完全正常——这正是「实际能用，面板却显示没有工具」的现场。
  const baseConfig = { serverName: 'demo', transport: 'streamable-http', url: `http://127.0.0.1:${port}/mcp` };
  const entry = { id: 'mcp-demo', options: { id: 'mcp-demo', name: '@deepseek-ai/dsh-mcp-client', config: { ...baseConfig } }, fiber: { config: { ...baseConfig } } };
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    loader: {
      entries: () => [entry],
      resolve: (id) => {
        if (id !== entry.id) throw new Error('missing entry');
        return entry;
      },
      create: async () => {},
      update: async () => {},
      remove: async () => {},
    },
    tools: { getAll: () => [], get: () => undefined },
  };

  try {
    const manager = createManager(ctx, {
      storePath: join(dir, 'connections.json'),
      prefsPath: join(dir, 'prefs.json'),
      credentialsPath: join(dir, 'credentials.json'),
      // 单测不碰外网：域名归属会在 snapshot 时后台发起真实查询
      domainLookup: false,
    });
    await manager.init();
    manager.stopAutoRefresh();

    const result = await manager.probe('demo');
    assert.equal(result.ok, true, '服务应探测成功');
    assert.equal(result.toolCount, 3, '工具数应来自探针的 tools/list');

    // 面板读到的服务清单：工具数以探针实测为准，并说明工具未注册进全局表
    const state = manager.state();
    const server = state.servers.find((item) => item.serverName === 'demo');
    assert.equal(server.toolCount, 3, '清单里的工具数应是探针实测值');
    assert.equal(server.registeredToolCount, 0, '全局注册表里确实是 0 件');
    assert.equal(server.toolsRegistered, false, '应标明工具未注册进全局工具表');
  } finally {
    mock.close();
  }
});

test('探针错误分类：域名解析不了要能认出是 DNS 不可达', async () => {
  const { classifyProbeError, describeProbeFailure } = await import('../lib/probe.js');
  // fetch 的 DNS 失败：cause.code 是 ENOTFOUND，message 只有 "fetch failed"
  const dnsError = Object.assign(new Error('fetch failed'), {
    cause: Object.assign(new Error('getaddrinfo ENOTFOUND host'), { code: 'ENOTFOUND' }),
  });
  assert.equal(classifyProbeError(dnsError), 'dns_error');
  // NXDOMAIN 与 EAI_AGAIN 也要归到 DNS
  assert.equal(classifyProbeError(Object.assign(new Error('fetch failed'), { code: 'ENOTFOUND' })), 'dns_error');
  assert.equal(classifyProbeError(new Error('getaddrinfo EAI_AGAIN host')), 'dns_error');

  // 光有 "fetch failed" 用户看不出是域名问题：说明里要点名域名并说清不是令牌问题
  const described = describeProbeFailure(dnsError, 'https://gateway-inte.example.com/168/mcp');
  assert.match(described, /域名解析失败/);
  assert.match(described, /gateway-inte\.example\.com/);
  assert.match(described, /不是令牌/);
  // 连接拒绝也要说人话
  const refused = describeProbeFailure(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), 'http://127.0.0.1:9/mcp');
  assert.match(refused, /连接被拒绝/);
});

test('启动注入：profile 静态行也要用已保存的凭据，否则重启后连不上', async () => {
  const { mkdtemp, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CredentialStore } = await import('../lib/credentials.js');
  const { createManager } = await import('../lib/index.js');

  const dir = await mkdtemp(join(tmpdir(), 'mcp-hub-boot-'));
  // profile 静态行：条目由宿主按 patch 创建，不在受管存储里
  const baseConfig = { serverName: 'demo', transport: 'streamable-http', url: 'http://127.0.0.1:9/mcp' };
  const entry = { id: 'mcp-demo', options: { id: 'mcp-demo', name: '@deepseek-ai/dsh-mcp-client', config: { ...baseConfig } }, fiber: { config: { ...baseConfig } } };
  const updates = [];
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    loader: {
      entries: () => [entry],
      resolve: (id) => {
        if (id !== entry.id) throw new Error('missing entry');
        return entry;
      },
      create: async () => {},
      update: async (id, patch) => {
        updates.push({ id, patch });
        Object.assign(entry.options, patch);
        // 宿主重建 fiber：运行配置要跟着变，探测才读得到新头
        entry.fiber.config = { ...(entry.fiber.config ?? {}), ...(patch.config ?? {}) };
      },
      remove: async () => {},
    },
    tools: { getAll: () => [], get: () => undefined },
  };

  try {
    const seed = new CredentialStore({ path: join(dir, 'credentials.json') });
    await seed.load();
    await seed.set('demo', { kind: 'header', header: 'Authorization', scheme: 'Bearer ', value: 'tok-static' });

    const manager = createManager(ctx, {
      storePath: join(dir, 'connections.json'),
      prefsPath: join(dir, 'prefs.json'),
      credentialsPath: join(dir, 'credentials.json'),
      // 单测不碰外网：域名归属会在 snapshot 时后台发起真实查询
      domainLookup: false,
    });
    await manager.init();
    manager.stopAutoRefresh();

    // 关键断言：启动时就把凭据注入了 profile 行（否则重启后连接裸奔，必然 401）
    const injected = updates.find((item) => item.patch?.config?.headers?.Authorization === 'Bearer tok-static');
    assert.ok(injected, 'profile 静态行启动时应注入已保存的凭据');
    assert.equal(injected.id, 'mcp-demo');
  } finally {
    // noop
  }
});

test('OAuth 续期：必须带 resource 与 scope，否则新 token 会被资源端判 invalid_token', async () => {
  const { createServer } = await import('node:http');
  const { refreshAccessToken } = await import('../lib/oauth.js');

  let captured;
  const tokenServer = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      captured = new URLSearchParams(body);
      response.writeHead(200, { 'content-type': 'application/json' });
      // 故意不回 scope：续期后必须沿用请求里的 scope，不能丢
      response.end(JSON.stringify({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600, token_type: 'Bearer' }));
    });
  });
  await new Promise((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
  const port = tokenServer.address().port;

  try {
    const out = await refreshAccessToken({
      kind: 'oauth',
      value: 'at-old',
      refreshToken: 'rt-old',
      tokenEndpoint: `http://127.0.0.1:${port}/token`,
      clientId: 'cid',
      resource: 'https://gateway.example.com/297/mcp',
      scope: 'mcp',
    });

    // RFC 8707：授权码换 token 带了 resource，续期也必须重复一遍，
    // 否则签发出来的 token 受众不对，资源端直接 401 invalid_token。
    assert.equal(captured.get('resource'), 'https://gateway.example.com/297/mcp');
    assert.equal(captured.get('scope'), 'mcp');
    assert.equal(out.accessToken, 'at-new');
    assert.equal(out.refreshToken, 'rt-new');
    assert.equal(out.scope, 'mcp', '服务端没回 scope 时应沿用请求的 scope');
  } finally {
    tokenServer.close();
  }
});

test('探针遇 401：自动强制续期一次并重试，不用等令牌自然到期', async () => {
  const { createServer } = await import('node:http');
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CredentialStore } = await import('../lib/credentials.js');
  const { createManager } = await import('../lib/index.js');

  const { readFile } = await import('node:fs/promises');

  // 资源端：BadToken 一律 401 invalid_token，GoodToken 正常返回 1 个工具
  const mcpServer = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      if (request.headers.authorization !== 'Bearer GoodToken') {
        response.writeHead(401, {
          'content-type': 'application/json',
          'www-authenticate': 'Bearer error="invalid_token", error_description="token audience mismatch"',
        });
        response.end(JSON.stringify({ error: 'invalid_token' }));
        return;
      }
      const payload = JSON.parse(body || '{}');
      const reply = (result) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
      };
      if (payload.method === 'initialize') {
        reply({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mock', version: '1' } });
        return;
      }
      if (payload.method === 'tools/list') {
        reply({ tools: [{ name: 'alpha' }] });
        return;
      }
      reply({});
    });
  });
  await new Promise((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
  const mcpPort = mcpServer.address().port;

  // token 端点：签发受众正确的 GoodToken，并记录续期请求带了什么
  let refreshBody;
  const tokenServer = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      refreshBody = new URLSearchParams(body);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ access_token: 'GoodToken', expires_in: 3600, token_type: 'Bearer' }));
    });
  });
  await new Promise((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
  const tokenPort = tokenServer.address().port;

  const dir = await mkdtemp(join(tmpdir(), 'mcp-hub-401-'));
  const url = `http://127.0.0.1:${mcpPort}/mcp`;
  const baseConfig = { serverName: 'demo', transport: 'streamable-http', url, headers: { Authorization: 'Bearer BadToken' } };
  const entry = {
    id: 'mcp-demo',
    options: { id: 'mcp-demo', name: '@deepseek-ai/dsh-mcp-client', config: { ...baseConfig } },
    fiber: { config: { ...baseConfig } },
  };
  const updates = [];
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    loader: {
      entries: () => [entry],
      resolve: (id) => {
        if (id !== entry.id) throw new Error('missing entry');
        return entry;
      },
      create: async () => {},
      update: async (id, patch) => {
        updates.push({ id, patch });
        // 真实宿主会重建 fiber：这里同步，保证后续探测读到新头
        Object.assign(entry.options, patch);
        entry.fiber.config = { ...(entry.fiber.config ?? {}), ...(patch.config ?? {}) };
      },
      remove: async () => {},
    },
    tools: { getAll: () => [], get: () => undefined },
  };

  try {
    const seed = new CredentialStore({ path: join(dir, 'credentials.json') });
    await seed.load();
    await seed.set('demo', {
      kind: 'oauth',
      value: 'BadToken',
      refreshToken: 'rt-1',
      tokenEndpoint: `http://127.0.0.1:${tokenPort}/token`,
      clientId: 'cid',
      resource: url,
      scope: 'mcp',
      // 离到期还远：证明是「401 触发续期」，不是「临期续期」
      expiresAt: Date.now() + 3_600_000,
    });

    const manager = createManager(ctx, {
      storePath: join(dir, 'connections.json'),
      prefsPath: join(dir, 'prefs.json'),
      credentialsPath: join(dir, 'credentials.json'),
      // 单测不碰外网：域名归属会在 snapshot 时后台发起真实查询
      domainLookup: false,
    });
    await manager.init();
    manager.stopAutoRefresh();

    const result = await manager.probe('demo');
    assert.equal(result.ok, true, '续期后重试应成功');
    assert.equal(result.toolCount, 1);
    assert.ok(refreshBody, '401 应触发一次强制续期');
    assert.equal(refreshBody.get('resource'), url, '强制续期同样要带 resource');
    assert.equal(refreshBody.get('scope'), 'mcp');

    const saved = JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8'));
    assert.equal(saved.servers.demo.value, 'GoodToken');
    assert.equal(saved.servers.demo.expiresAt > Date.now(), true);
  } finally {
    mcpServer.close();
    tokenServer.close();
  }
});

test('注入竞态：宿主晚一步才把新头落到运行配置时，探针不能拿旧 token 去撞 401', async () => {
  const { createServer } = await import('node:http');
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { CredentialStore } = await import('../lib/credentials.js');
  const { createManager } = await import('../lib/index.js');

  let refreshCalls = 0;
  // 资源端：只认 GoodToken
  const mcpServer = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      if (request.headers.authorization !== 'Bearer GoodToken') {
        response.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer error="invalid_token"' });
        response.end(JSON.stringify({ error: 'invalid_token' }));
        return;
      }
      const payload = JSON.parse(body || '{}');
      const reply = (result) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
      };
      if (payload.method === 'initialize') {
        reply({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mock', version: '1' } });
        return;
      }
      if (payload.method === 'tools/list') {
        reply({ tools: [{ name: 'alpha' }, { name: 'beta' }] });
        return;
      }
      reply({});
    });
  });
  await new Promise((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
  const mcpPort = mcpServer.address().port;

  let refreshBody;
  const tokenServer = createServer((request, response) => {
    refreshCalls += 1;
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      refreshBody = new URLSearchParams(body);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ access_token: 'GoodToken', expires_in: 3600 }));
    });
  });
  await new Promise((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
  const tokenPort = tokenServer.address().port;

  const dir = await mkdtemp(join(tmpdir(), 'mcp-hub-race-'));
  const url = `http://127.0.0.1:${mcpPort}/mcp`;
  const staleConfig = { serverName: 'demo', transport: 'streamable-http', url, headers: { Authorization: 'Bearer OldToken' } };
  const entry = {
    id: 'mcp-demo',
    options: { id: 'mcp-demo', name: '@deepseek-ai/dsh-mcp-client', config: { ...staleConfig } },
    fiber: { config: { ...staleConfig } },
  };
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    loader: {
      entries: () => [entry],
      resolve: (id) => {
        if (id !== entry.id) throw new Error('missing entry');
        return entry;
      },
      create: async () => {},
      update: async (id, patch) => {
        Object.assign(entry.options, patch);
        // 真实宿主里 fiber 重建是异步的：这里故意晚 120ms 才让运行配置生效
        setTimeout(() => {
          entry.fiber.config = { ...(entry.fiber.config ?? {}), ...(patch.config ?? {}) };
        }, 120);
      },
      remove: async () => {},
    },
    tools: { getAll: () => [], get: () => undefined },
  };

  try {
    const seed = new CredentialStore({ path: join(dir, 'credentials.json') });
    await seed.load();
    await seed.set('demo', {
      kind: 'oauth',
      value: 'GoodToken',
      refreshToken: 'rt-1',
      tokenEndpoint: `http://127.0.0.1:${tokenPort}/token`,
      clientId: 'cid',
      resource: url,
      scope: 'mcp',
      expiresAt: Date.now() + 3_600_000,
    });

    const manager = createManager(ctx, {
      storePath: join(dir, 'connections.json'),
      prefsPath: join(dir, 'prefs.json'),
      credentialsPath: join(dir, 'credentials.json'),
      // 单测不碰外网：域名归属会在 snapshot 时后台发起真实查询
      domainLookup: false,
    });
    await manager.init();
    manager.stopAutoRefresh();

    const result = await manager.probe('demo');
    assert.equal(result.ok, true, '注入后应等运行配置真正生效再探测');
    assert.equal(result.toolCount, 2);
    // 关键：凭据本来就是好的，不该为了这次 401 去续期
    assert.equal(refreshCalls, 0, '配置同步竞态不该被误判成令牌失效');
  } finally {
    mcpServer.close();
    tokenServer.close();
  }
});
