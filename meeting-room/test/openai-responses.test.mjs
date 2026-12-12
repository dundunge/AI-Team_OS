import { test } from 'node:test';
import assert from 'node:assert/strict';
import { speak } from '../src/adapters/openai-responses.mjs';
import { fakeServer, sse, member } from './helpers.mjs';

const transcript = [{ role: 'user', name: '用户', content: '议题' }, { role: 'assistant', content: '旧话' }, { role: 'user', content: '请发言' }];
const m = (s, o = {}) => member({ baseUrl: s.base, apiKey: 'sk-' + 'fixture'.repeat(4) + '7', model: 'gpt-5', ...o });

test('普通 JSON 返回（output 数组）', async () => {
  const s = await fakeServer((req, body, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: '方案A' }] }], usage: { total_tokens: 5 } }));
  });
  try {
    const r = await speak({ member: m(s), system: 'SYS', transcript });
    assert.equal(r.text, '方案A');
    assert.equal(s.reqs[0].url, '/v1/responses');
    assert.equal(s.reqs[0].body.instructions, 'SYS');
    assert.deepEqual(s.reqs[0].body.input.map(x => x.role), ['user', 'assistant', 'user']);
  } finally { await s.close(); }
});

test('流式 SSE：output_text.delta 拼接 + completed 取 usage', async () => {
  const s = await fakeServer((req, body, res) => sse(res, [
    'event: response.created\ndata: {"type":"response.created"}\n\n',
    { type: 'response.output_text.delta', delta: '第一' },
    { type: 'response.output_text.delta', delta: '第二' },
    { type: 'response.completed', response: { usage: { total_tokens: 9 }, output: [] } },
  ], { delay: 5 }));
  try {
    const deltas = [];
    const r = await speak({ member: m(s), system: 'S', transcript, onDelta: d => deltas.push(d) });
    assert.equal(r.text, '第一第二');
    assert.deepEqual(deltas, ['第一', '第二']);
    assert.equal(r.usage.total_tokens, 9);
  } finally { await s.close(); }
});

test('流里只有 completed（没有 delta）时取最终文本', async () => {
  const s = await fakeServer((req, body, res) => sse(res, [
    { type: 'response.completed', response: { output_text: '整段' } },
  ]));
  try {
    const r = await speak({ member: m(s), system: 'S', transcript });
    assert.equal(r.text, '整段');
  } finally { await s.close(); }
});

test('response.failed 变成错误', async () => {
  const s = await fakeServer((req, body, res) => sse(res, [
    { type: 'response.failed', response: { error: { message: 'model overloaded' } } },
  ]));
  try {
    await assert.rejects(speak({ member: m(s), system: 'S', transcript }), e => /overloaded/.test(e.message));
  } finally { await s.close(); }
});

test('4xx / 5xx', async () => {
  const s = await fakeServer((req, body, res) => {
    res.writeHead(req.headers['x-nope'] ? 500 : 404, { 'content-type': 'application/json' });
    res.end('{"error":{"message":"model not found"}}');
  });
  try {
    await assert.rejects(speak({ member: m(s), system: 'S', transcript }), e => e.code === 'http_4xx' && /404/.test(e.message) && /model not found/.test(e.message));
  } finally { await s.close(); }
  const s2 = await fakeServer((req, body, res) => { res.writeHead(503); res.end(); });
  try {
    await assert.rejects(speak({ member: m(s2), system: 'S', transcript }), e => e.code === 'http_5xx');
  } finally { await s2.close(); }
});

test('中止', async () => {
  const s = await fakeServer((req, body, res) => sse(res, [{ type: 'response.output_text.delta', delta: 'x' }], { end: false }));
  try {
    const ctl = new AbortController();
    await assert.rejects(speak({ member: m(s), system: 'S', transcript, signal: ctl.signal, onDelta: () => ctl.abort() }), e => e.code === 'aborted');
  } finally { await s.close(); }
});

test('审计#4：response.incomplete（已有部分文字）→ 保留文字，标成不完整', async () => {
  const s = await fakeServer((req, body, res) => sse(res, [
    { type: 'response.output_text.delta', delta: '方案写到一半' },
    { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } },
  ]));
  try {
    const r = await speak({ member: m(s), system: 'S', transcript });
    assert.equal(r.text, '方案写到一半');
    assert.equal(r.incomplete, 'max_output_tokens');
  } finally { await s.close(); }
});

test('审计#4：流中途断开、没有 response.completed → 标成不完整', async () => {
  const s = await fakeServer((req, body, res) => sse(res, [{ type: 'response.output_text.delta', delta: '说到一半' }]));
  try {
    const r = await speak({ member: m(s), system: 'S', transcript });
    assert.equal(r.text, '说到一半');
    assert.equal(r.incomplete, 'stream_ended');
  } finally { await s.close(); }
});

test('审计#4：正常 completed 不标不完整；非流式 status=incomplete 标成不完整', async () => {
  const ok = await fakeServer((req, body, res) => sse(res, [{ type: 'response.output_text.delta', delta: '完整' }, { type: 'response.completed', response: {} }]));
  try { assert.equal((await speak({ member: m(ok), system: 'S', transcript })).incomplete, null); } finally { await ok.close(); }
  const nj = await fakeServer((req, body, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output_text: '半截' })); });
  try { assert.equal((await speak({ member: m(nj), system: 'S', transcript })).incomplete, 'max_output_tokens'); } finally { await nj.close(); }
});

test('推理强度：模型声明并选择了档位时，Responses 请求体带 reasoning.effort；没选就不带', async () => {
  const s = await fakeServer((req, body, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: '好' }] }] }));
  });
  try {
    await speak({ member: m(s, { effort: 'xhigh' }), system: 'SYS', transcript });
    assert.deepEqual(s.reqs.at(-1).body.reasoning, { effort: 'xhigh' });
    await speak({ member: m(s, { effort: null }), system: 'SYS', transcript });
    assert.equal('reasoning' in s.reqs.at(-1).body, false);
  } finally { await s.close(); }
});

test('Responses 非流式终态：completed 成功，failed/cancelled 报错，incomplete 保留文字，缺 status 兼容旧行为', async () => {
  const mk = async (payload) => {
    const s = await fakeServer((req, body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
    try { return await speak({ member: m(s), system: 'SYS', transcript }); } finally { await s.close(); }
  };
  const text = { output: [{ type: 'message', content: [{ type: 'output_text', text: '半截回答' }] }] };
  const failed = await mk({ ...text, status: 'failed', error: { message: '上游炸了' } }).then(() => null, e => e);
  assert.ok(failed, 'failed 必须失败');
  assert.equal(failed.code, 'http_5xx');
  assert.match(failed.message, /上游炸了/);
  const cancelled = await mk({ ...text, status: 'cancelled' }).then(() => null, e => e);
  assert.ok(cancelled, 'cancelled 必须失败');
  assert.equal(cancelled.code, 'http_5xx');
  const incomplete = await mk({ ...text, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } });
  assert.equal(incomplete.text, '半截回答');
  assert.equal(incomplete.incomplete, 'max_output_tokens');
  const completed = await mk({ ...text, status: 'completed' });
  assert.equal(completed.text, '半截回答');
  assert.equal(completed.incomplete, null);
  const legacy = await mk(text);
  assert.equal(legacy.text, '半截回答');
  assert.equal(legacy.incomplete, null);
});


test('Responses 流式 response.cancelled 也要报错', async () => {
  const s = await fakeServer((req, body, res) => sse(res, [
    { type: 'response.output_text.delta', delta: '半截' },
    { type: 'response.cancelled', response: { error: { message: '用户取消' } } },
  ]));
  try {
    await assert.rejects(
      speak({ member: m(s), system: 'SYS', transcript }),
      e => e.code === 'http_5xx' && /生成失败|用户取消/.test(e.message),
    );
  } finally { await s.close(); }
});
