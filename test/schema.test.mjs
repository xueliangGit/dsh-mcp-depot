/**
 * 工具输出 ↔ 声明 schema 的一致性回归测试。
 *
 * 背景：Harness 会拿工具声明的 `output.schema` 校验真实返回值，任何
 * 「返回了但 schema 没声明」的字段都会让整次调用直接失败：
 *   Error: tool "mcp_depot_list" returned invalid output:
 *   "value.servers[3].app.domain" is not a declared property (additionalProperties: false)
 *
 * 这类 bug 很隐蔽——功能看起来对，只是工具「用不了」。所以这里不看假数据，
 * 直接造一个真实 manager（真实 loader 条目 + 真实连接存储 + 真实偏好），
 * 让只读工具跑真实产出，再按它们自己声明的 schema 校验。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createManager } from '../lib/index.js';
import {
  registerTools,
  appItemSchema,
  appGroupSchema,
  serverItemSchema,
  summarySchema,
  prefsUiSchema,
  serverPrefsSchema,
} from '../lib/tools.js';

/**
 * 极简 JSON Schema 校验器：只覆盖本插件用到的子集。
 * 支持 type / properties / required / additionalProperties / items / enum /
 * oneOf / anyOf / nullable。
 *
 * @param {unknown} value - 待校验值。
 * @param {object} schema - JSON Schema。
 * @param {string} path - 错误路径前缀。
 * @returns {string[]} 错误列表（空数组表示通过）。
 */
export function validateAgainstSchema(value, schema, path = 'value') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return errors;

  if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
    const branches = schema.oneOf ?? schema.anyOf;
    const matched = branches.some((branch) => validateAgainstSchema(value, branch, path).length === 0);
    if (!matched) errors.push(`${path}: 不匹配 oneOf/anyOf 的任何分支`);
    return errors;
  }

  if (value === null) {
    if (schema.nullable !== true) errors.push(`${path}: 不允许 null`);
    return errors;
  }

  if (schema.type === 'object') {
    if (typeof value !== 'object' || Array.isArray(value)) {
      errors.push(`${path}: 期望 object，实际 ${Array.isArray(value) ? 'array' : typeof value}`);
      return errors;
    }
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${path}.${key}: 缺少必填字段`);
    }
    const properties = schema.properties ?? {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(properties, key)) {
          errors.push(`${path}.${key}: is not a declared property (additionalProperties: false)`);
        }
      }
    }
    for (const [key, subSchema] of Object.entries(properties)) {
      if (Object.hasOwn(value, key)) {
        errors.push(...validateAgainstSchema(value[key], subSchema, `${path}.${key}`));
      }
    }
    return errors;
  }

  if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      errors.push(`${path}: 期望 array，实际 ${typeof value}`);
      return errors;
    }
    if (schema.items) {
      value.forEach((item, index) => {
        errors.push(...validateAgainstSchema(item, schema.items, `${path}[${index}]`));
      });
    }
    return errors;
  }

  if (schema.type === 'string' && typeof value !== 'string') {
    errors.push(`${path}: 期望 string，实际 ${typeof value}`);
    return errors;
  }
  if (schema.type === 'integer' && !Number.isInteger(value)) {
    errors.push(`${path}: 期望 integer，实际 ${JSON.stringify(value)}`);
    return errors;
  }
  if (schema.type === 'number' && typeof value !== 'number') {
    errors.push(`${path}: 期望 number，实际 ${typeof value}`);
    return errors;
  }
  if (schema.type === 'boolean' && typeof value !== 'boolean') {
    errors.push(`${path}: 期望 boolean，实际 ${typeof value}`);
    return errors;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: ${JSON.stringify(value)} 不在 enum ${JSON.stringify(schema.enum)} 里`);
  }
  return errors;
}

/**
 * 造一个真实 manager：两条 profile 静态行、一条受管记录、一个市场标记。
 *
 * 覆盖三种来源（profile / managed / market）与两种应用维度（域名 host、本地 self），
 * 这正是 list/apps 输出里最容易漏进 schema 的字段来源。
 *
 * @returns {Promise<object>} `{ manager, definitions }`。
 */
async function createFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'mcp-depot-schema-'));

  // 受管记录：enabled=false，避免 init 阶段去建条目/等工具（单测不碰网络与定时器）
  await writeFile(join(dir, 'connections.json'), JSON.stringify({
    version: 1,
    updatedAt: Date.now(),
    servers: {
      'managed-one': {
        transport: 'streamable-http',
        url: 'https://managed.example.org/mcp',
        enabled: false,
      },
    },
  }));

  // 市场标记：让 mcphub 的 origin 变成 market，并带上 tags
  await writeFile(join(dir, 'prefs.json'), JSON.stringify({
    servers: {
      mcphub: {
        market: { id: 'pkg-mcphub', name: 'McpHub', tags: ['内网'] },
        tags: ['内网'],
      },
    },
  }));

  const httpConfig = {
    serverName: 'mcphub',
    transport: 'streamable-http',
    url: 'https://mcphub.example.com/168/mcp',
  };
  const stdioConfig = {
    serverName: 'local-tools',
    transport: 'stdio',
    command: 'node',
    args: ['server.js'],
  };
  const entries = [
    {
      id: 'include:mcp-mcphub',
      options: { id: 'include:mcp-mcphub', name: '@deepseek-ai/dsh-mcp-client', config: { ...httpConfig } },
      fiber: { config: { ...httpConfig } },
    },
    {
      id: 'include:mcp-local-tools',
      options: { id: 'include:mcp-local-tools', name: '@deepseek-ai/dsh-mcp-client', config: { ...stdioConfig } },
      fiber: { config: { ...stdioConfig } },
    },
  ];

  const registeredSchemas = [{
    name: 'mcp__mcphub__alpha',
    description: '示例工具 alpha',
    parameters: { type: 'object', properties: {} },
  }];

  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    loader: {
      entries: () => entries,
      resolve: (id) => {
        const entry = entries.find((item) => item.id === id);
        if (!entry) throw new Error('missing entry');
        return entry;
      },
      create: async () => {},
      update: async () => {},
      remove: async () => {},
    },
    tools: {
      getAll: () => registeredSchemas,
      get: (name) => registeredSchemas.find((schema) => schema.name === name),
    },
  };

  const manager = createManager(ctx, {
    storePath: join(dir, 'connections.json'),
    prefsPath: join(dir, 'prefs.json'),
    credentialsPath: join(dir, 'credentials.json'),
    domainLookup: false,
  });
  await manager.init();
  manager.stopAutoRefresh();

  const definitions = [];
  registerTools({
    logger: ctx.logger,
    tools: { register: (definition) => { definitions.push(definition); return () => {}; } },
    effect: (fn) => fn(),
  }, manager);

  return { manager, definitions };
}

const TOOL_ARGS = {
  mcp_depot_list: [{ verbose: true }],
  mcp_depot_apps: [{}],
  mcp_depot_tools: [{ includeSchema: false }],
  mcp_depot_inspect: [{ server: 'mcphub' }],
  // prefs 曾因 ui.registries / server.market 未声明而整个坏掉（m01400 的现场）
  mcp_depot_prefs: [{ action: 'get' }],
};

test('校验器本身要能拦住未声明字段（否则这组测试是空转）', () => {
  const errors = validateAgainstSchema(
    { id: 'a', name: 'a', source: 'host', surprise: 1 },
    appItemSchema(),
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /surprise: is not a declared property/);
});

test('只读工具在真实数据上的返回值符合各自声明的 schema', async () => {
  const { definitions } = await createFixture();
  const byName = new Map(definitions.map((definition) => [definition.name, definition]));

  for (const [name, [params]] of Object.entries(TOOL_ARGS)) {
    const definition = byName.get(name);
    assert.ok(definition, `工具应已注册：${name}`);
    assert.ok(definition.output?.schema, `${name} 应声明 output.schema`);

    const value = await definition.execute(params);
    const errors = validateAgainstSchema(value, definition.output.schema);
    assert.deepEqual(errors, [], `${name} 输出不符合 schema：\n${errors.join('\n')}`);
  }
});

test('list 输出带域名、三种来源分面与标签计数（原 bug 的现场）', async () => {
  const { definitions } = await createFixture();
  const list = definitions.find((definition) => definition.name === 'mcp_depot_list');
  const value = await list.execute({ verbose: true });

  // app.domain 曾漏在 schema 外：只要有 url 的 profile 行就会产出它
  const mcphub = value.servers.find((server) => server.serverName === 'mcphub');
  assert.equal(mcphub.app.domain, 'example.com');
  assert.ok(value.apps.some((app) => app.domain === 'example.com'));

  // 来源分面：profile / managed / market 三种都要有
  assert.equal(value.summary.byOrigin.profile >= 1, true);
  assert.equal(value.summary.byOrigin.managed >= 1, true);
  assert.equal(value.summary.byOrigin.market >= 1, true);
  assert.ok(value.summary.tags.some((item) => item.tag === '内网'));
});

test('schema 覆盖应用归属字段与 tag 来源（域名查询在线补齐的部分）', () => {
  // decorateServers 查到持有者后会往 app 上补 owner/registrar，
  // groupServersByApp 再把它们复制到分组；两者都必须在 schema 里。
  const app = {
    id: 'host:chanjet.com',
    name: 'chanjet.com',
    icon: '🌐',
    domain: 'chanjet.com',
    owner: '畅捷通信息技术股份有限公司',
    registrar: '阿里云计算',
    source: 'host',
    singleton: true,
  };
  assert.deepEqual(validateAgainstSchema(app, appItemSchema()), []);
  assert.deepEqual(validateAgainstSchema({ ...app, source: 'tag' }, appItemSchema()), []);

  const group = {
    ...app,
    serverIds: ['a'],
    serverNames: ['a'],
    total: 1,
    connected: 1,
    failed: 0,
    disabled: 0,
    toolCount: 3,
  };
  assert.deepEqual(validateAgainstSchema(group, appGroupSchema()), []);
});

test('serverItem 允许 market 来源，summary 允许 byOrigin/tags', () => {
  const server = {
    id: 'mcp-depot-x',
    origin: 'market',
    serverName: 'x',
    transport: 'streamable-http',
    enabled: true,
    status: 'connected',
    toolCount: 1,
  };
  assert.deepEqual(validateAgainstSchema(server, serverItemSchema()), []);

  const summary = {
    total: 1,
    uniqueServers: 1,
    duplicateServers: 0,
    enabled: 1,
    disabled: 0,
    connected: 1,
    failed: 0,
    managed: 1,
    toolCount: 1,
    byOrigin: { profile: 0, managed: 0, market: 1 },
    tags: [{ tag: '内网', count: 1 }],
  };
  assert.deepEqual(validateAgainstSchema(summary, summarySchema()), []);
});

test('prefs 的 patch / ui 分支返回真实形状也符合 schema', async () => {
  const { definitions } = await createFixture();
  const prefs = definitions.find((definition) => definition.name === 'mcp_depot_prefs');

  // patch：返回的 server 是 normalizeServerPrefs 的产出（fixture 里 mcphub 带 market）
  const patched = await prefs.execute({ action: 'patch', server: 'mcphub', patch: { pinned: true } });
  assert.deepEqual(validateAgainstSchema(patched, prefs.output.schema), []);
  assert.equal(patched.server.pinned, true);
  assert.equal(patched.server.market.id, 'pkg-mcphub');

  // ui：返回的 ui 带 registries（曾漏声明，导致 action=get/patch/ui 三个分支全挂）
  const withRegistry = await prefs.execute({
    action: 'ui',
    ui: { autoProbe: true, registries: [{ url: 'https://registry.example.org/mcp.json', label: '示例源' }] },
  });
  assert.deepEqual(validateAgainstSchema(withRegistry, prefs.output.schema), []);
  assert.equal(withRegistry.ui.registries.length, 1);
  assert.equal(withRegistry.ui.registries[0].enabled, true);
});

test('prefsUi / serverPrefs 覆盖全部产出字段（含 probe / scopeInfo / history）', () => {
  const ui = {
    autoProbe: false,
    registries: [{ url: 'https://a.example.org/x.json', id: 'a', label: 'A', enabled: false }],
  };
  assert.deepEqual(validateAgainstSchema(ui, prefsUiSchema()), []);

  const probe = { at: 1_700_000_000_000, ok: true, latencyMs: 42, toolCount: 3 };
  const server = {
    pinned: true,
    tags: ['内网'],
    note: '备注',
    app: '接口服务',
    market: {
      id: 'pkg-x',
      name: 'X',
      vendor: '厂商',
      category: '开发工具',
      version: '1.0.0',
      sourceId: 'qcc',
      tags: ['内网'],
      installedAt: 1_700_000_000_000,
    },
    scopeInfo: { granted: 'read write', required: 'read' },
    probe,
    history: [probe, { at: 1_700_000_001_000, ok: false, errorCode: 'timeout', error: '连接超时' }],
  };
  assert.deepEqual(validateAgainstSchema(server, serverPrefsSchema()), []);

  // 校验器确实在拦：多一个未声明字段必须报错
  assert.match(
    validateAgainstSchema({ ...server, surprise: 1 }, serverPrefsSchema())[0],
    /surprise: is not a declared property/,
  );
});
