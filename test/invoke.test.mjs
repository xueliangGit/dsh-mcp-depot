import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveTool, invokeTool, foldResult, INVOKE_LIMITS } from '../lib/invoke.js';
import { toolSchemas } from '../lib/inventory.js';

const definition = {
  name: 'mcp__demo__echo',
  description: '回显输入',
  parameters: { type: 'object', properties: { text: { type: 'string' } } },
};

function ctxWith(defs, execute) {
  return {
    logger: { warn() {} },
    tools: {
      getAll: () => defs,
      get: (name) => defs.find((d) => d.name === name),
      execute,
    },
  };
}

test('toolSchemas 用 getAll() 并按 name 去重', () => {
  const ctx = ctxWith([definition, { ...definition }, { name: 'mcp__demo__two' }]);
  const schemas = toolSchemas(ctx);
  assert.equal(schemas.length, 2, '同名条目应去重');
  assert.ok(schemas.some((d) => d.name === 'mcp__demo__echo'));
  assert.ok(schemas.some((d) => d.name === 'mcp__demo__two'));
});

test('toolSchemas 在没有 getAll() 的宿主上降级为空（不再调用 schemas()）', () => {
  const ctx = { tools: { schemas: () => [definition] } };
  assert.deepEqual(toolSchemas(ctx), []);
});

test('resolveTool 从 getAll() 里找到 mcp 工具并返回参数 schema', () => {
  const ctx = ctxWith([definition]);
  const resolved = resolveTool(ctx, 'demo', 'echo');
  assert.equal(resolved.publicName, 'mcp__demo__echo');
  assert.equal(resolved.toolName, 'echo');
  assert.equal(resolved.description, '回显输入');
  assert.deepEqual(resolved.parameters, definition.parameters);
});

test('resolveTool 拒绝属于其他服务的带前缀工具名', () => {
  const ctx = ctxWith([definition]);
  assert.throws(
    () => resolveTool(ctx, 'other', 'mcp__demo__echo'),
    (err) => err?.code === 'invalid-target',
  );
});

test('invokeTool 走 0.3.0 批次 API：arguments 是 JSON 字符串，并解包 results[0].result', async () => {
  let captured;
  const raw = {
    isError: false,
    content: [{ type: 'text', text: 'pong' }],
    value: { ok: true },
  };
  const ctx = ctxWith([definition], async (input) => {
    captured = input;
    return { results: [{ callId: input.calls[0].id, result: raw }], additionalContexts: [], concluded: false };
  });

  const result = await invokeTool(ctx, { serverName: 'demo', toolName: 'echo', arguments: { text: 'ping' } });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'pong');
  assert.equal(result.value, JSON.stringify({ ok: true }));

  assert.ok(Array.isArray(captured.calls), 'execute 应收到 calls 批次');
  assert.equal(captured.calls.length, 1);
  const call = captured.calls[0];
  assert.equal(call.type, 'tool-call');
  assert.equal(call.name, 'mcp__demo__echo');
  assert.equal(typeof call.arguments, 'string', 'arguments 必须是 JSON 字符串');
  assert.deepEqual(JSON.parse(call.arguments), { text: 'ping' });
  assert.ok(captured.signal instanceof AbortSignal, '应透传 AbortSignal');
});

test('invokeTool 解包按 callId 匹配的结果，而非总是取第一条', async () => {
  const ctx = ctxWith([definition], async (input) => ({
    results: [
      { callId: 'some-other-call', result: { isError: false, content: [{ type: 'text', text: 'wrong' }] } },
      { callId: input.calls[0].id, result: { isError: false, content: [{ type: 'text', text: 'right' }] } },
    ],
  }));
  const result = await invokeTool(ctx, { serverName: 'demo', toolName: 'echo', arguments: {} });
  assert.equal(result.text, 'right');
});

test('invokeTool 把失败结果归一为稳定错误码', async () => {
  const ctx = ctxWith([definition], async (input) => ({
    results: [{
      callId: input.calls[0].id,
      result: { isError: true, error: { message: '工具炸了', info: { name: 'Error', code: 'E_TOOL' } }, content: [] },
    }],
  }));
  const result = await invokeTool(ctx, { serverName: 'demo', toolName: 'echo', arguments: {} });
  assert.equal(result.ok, false);
  assert.equal(result.isError, true);
  assert.equal(result.error.code, 'E_TOOL');
  assert.match(result.error.message, /工具炸了/);
});

test('invokeTool 在无 results 的响应上返回 invoke-failed', async () => {
  const ctx = ctxWith([definition], async () => ({}));
  const result = await invokeTool(ctx, { serverName: 'demo', toolName: 'echo', arguments: {} });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'invoke-failed');
});

test('invokeTool 有 execute 但不接受批次形态时仍能解包（兼容校验）', async () => {
  // 参数对象是 plain object，应被接受；非 plain object 应被拒。
  const ctx = ctxWith([definition], async (input) => ({
    results: [{ callId: input.calls[0].id, result: { isError: false, content: [], value: null } }],
  }));
  const bad = await invokeTool(ctx, { serverName: 'demo', toolName: 'echo', arguments: ['not', 'object'] });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'invalid-arguments');
});

test('foldResult 保留 INVOKE_LIMITS 截断边界', () => {
  const long = 'x'.repeat(INVOKE_LIMITS.textChars + 500);
  const result = foldResult({ isError: false, content: [{ type: 'text', text: long }] }, 0, { toolName: 'echo' });
  assert.equal(result.truncated, true);
  assert.ok(result.text.length <= INVOKE_LIMITS.textChars + 1);
});
