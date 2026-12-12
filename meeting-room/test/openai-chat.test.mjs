import { test } from 'node:test';
import assert from 'node:assert/strict';
import { speak, toChatMessages } from '../src/adapters/openai-chat.mjs';
import { fakeServer, sse, member } from './helpers.mjs';

const transcript = [
  { role: 'user', name: '用户', content: '议题' },
  { role: 'user', name: 'GPT', content: 'GPT 的话' },
  { role: 'assistant', name: '我', content: '我之前说的' },
  { role: 'user', name: '主持', content: '请发言' },
];

test('合并连续同角色消息，system 在最前', () => {
  const msgs = toChatMessages('SYS', transcript);
  assert.deepEqual(msgs.map(m => m.role), ['system', 'user', 'assistant', 'user']);
  assert.match(msgs[1].content, /议题[\s\S]*GPT 的话/);
});

test('普通 JSON 返回', async () => {
  const s = await fakeServer((req, body, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '你好' } }], usage: { total_tokens: 3 } }));
  });
  try {
    const r = await speak({ member: member({ baseUrl: s.base, apiKey: 'sk-testkey-123456', model: 'deepseek-chat' }), system: 'S', transcript });
    assert.equal(r.text, '你好');
    assert.equal(s.reqs[0].url, '/v1/chat/completions');
    assert.equal(s.reqs[0].headers.authorization, 'Bearer sk-testkey-123456');
    assert.equal(s.reqs[0].body.model, 'deepseek-chat');
    assert.equal(s.reqs[0].body.messages[0].role, 'system');
  } finally { await s.close(); }
});

test('流式 SSE 拼接（含跨 chunk 切分和 [DONE]）', async () => {
  const s = await fakeServer((req, body, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const a = `data: ${JSON.stringify({ choices: [{ delta: { content: '你' } }] })}\n\n`;
    const b = `data: ${JSON.stringify({ choices: [{ delta: { content: '好呀' } }] })}\n\n`;
    const all = a + ': comment\n\n' + b + 'data: [DONE]\n\n';
    res.write(all.slice(0, 10)); // 故意从中间切开
    setTimeout(() => { res.write(all.slice(10)); res.end(); }, 20);
  });
  try {
    const deltas = [];
    const r = await speak({ member: member({ baseUrl: s.base, apiKey: 'k-123456', model: 'x' }), system: 'S', transcript, onDelta: d => deltas.push(d) });
    assert.equal(r.text, '你好呀');
    assert.deepEqual(deltas, ['你', '好呀']);
    assert.equal(s.reqs[0].body.stream, true);
  } finally { await s.close(); }
});

test('4xx 错误变成可读消息，并且不泄漏 key', async () => {
  const key = 'sk-' + 'fixture'.repeat(4) + '53';
  const s = await fakeServer((req, body, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Invalid key ${key}` } }));
  });
  try {
    await assert.rejects(
      speak({ member: member({ baseUrl: s.base, apiKey: key, model: 'x' }), system: 'S', transcript }),
      e => e.code === 'http_4xx' && /401/.test(e.message) && /点「配置」检查 key/.test(e.message) && !e.message.includes(key));
  } finally { await s.close(); }
});

test('5xx 错误', async () => {
  const s = await fakeServer((req, body, res) => { res.writeHead(502); res.end('bad gateway'); });
  try {
    await assert.rejects(speak({ member: member({ baseUrl: s.base, apiKey: 'k-123456', model: 'x' }), system: 'S', transcript }),
      e => e.code === 'http_5xx' && /502/.test(e.message));
  } finally { await s.close(); }
});

test('中止正在进行的流式请求', async () => {
  const s = await fakeServer((req, body, res) => {
    sse(res, [{ choices: [{ delta: { content: 'a' } }] }], { end: false }); // 永不结束
  });
  try {
    const ctl = new AbortController();
    const p = speak({ member: member({ baseUrl: s.base, apiKey: 'k-123456', model: 'x' }), system: 'S', transcript, signal: ctl.signal, onDelta: () => ctl.abort() });
    await assert.rejects(p, e => e.code === 'aborted');
  } finally { await s.close(); }
});

test('超时', async () => {
  const s = await fakeServer(() => { /* 不回应 */ });
  try {
    await assert.rejects(speak({ member: member({ baseUrl: s.base, apiKey: 'k-123456', model: 'x', timeoutSec: 0.2 }), system: 'S', transcript }),
      e => e.code === 'timeout');
  } finally { await s.close(); }
});

test('未配置：提示指向成员面板，缺哪项说哪项，.env 放在括号里', async () => {
  const { httpStatus } = await import('../src/adapters/http-util.mjs');
  await assert.rejects(speak({ member: member({ name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY', model: 'deepseek-chat' }), system: 'S', transcript }),
    e => e.code === 'not_configured' && e.message === 'DeepSeek 未配置：请在成员面板点「配置」填写 API key（也可以写在 .env 的 DEEPSEEK_API_KEY 里）');
  await assert.rejects(speak({ member: member({ baseUrlEnv: 'X_BASE', apiKeyEnv: 'X_KEY', model: 'x' }), system: 'S', transcript }),
    e => /点「配置」填写 API 地址、API key（也可以写在 \.env 的 X_BASE、X_KEY 里）/.test(e.message) && !/模型/.test(e.message));
  const st = httpStatus(member({ baseUrlEnv: 'G_BASE', apiKeyEnv: 'G_KEY', modelEnv: 'G_MODEL' }));
  assert.equal(st.configured, false);
  assert.equal(st.hint, '点「配置」填写 API 地址、API key、模型（也可以写在 .env 的 G_BASE、G_KEY、G_MODEL 里）');
  assert.ok(st.hint.indexOf('点「配置」') < st.hint.indexOf('.env'), '面板必须放在前面');
  // 面板里新增的成员没有对应的环境变量，就不提 .env
  assert.equal(httpStatus(member({ baseUrl: 'https://a.com', model: 'm' })).hint, '点「配置」填写 API key');
});

test('审计#4：Chat 协议 finish_reason=length → 保留文字，标成不完整；正常 stop 不标', async () => {
  const s = await fakeServer((req, body, res) => sse(res, [
    { choices: [{ delta: { content: '写到' } }] },
    { choices: [{ delta: { content: '一半' }, finish_reason: 'length' }] },
    'data: [DONE]\n\n',
  ]));
  try {
    const r = await speak({ member: member({ baseUrl: s.base, apiKey: 'k-123456', model: 'x' }), system: 'S', transcript });
    assert.equal(r.text, '写到一半');
    assert.equal(r.incomplete, 'length');
  } finally { await s.close(); }
  const ok = await fakeServer((req, body, res) => sse(res, [{ choices: [{ delta: { content: '完整' }, finish_reason: 'stop' }] }]));
  try { assert.equal((await speak({ member: member({ baseUrl: ok.base, apiKey: 'k-123456', model: 'x' }), system: 'S', transcript })).incomplete, null); } finally { await ok.close(); }
  // 既没有 finish_reason 也没有 [DONE]：流中途断开
  const cut = await fakeServer((req, body, res) => sse(res, [{ choices: [{ delta: { content: '半' } }] }]));
  try { assert.equal((await speak({ member: member({ baseUrl: cut.base, apiKey: 'k-123456', model: 'x' }), system: 'S', transcript })).incomplete, 'stream_ended'); } finally { await cut.close(); }
});

test('审计#11：上游 307/308 重定向不跟随，会议正文不会被转发到别的主机', async () => {
  const { listModels } = await import('../src/adapters/http-util.mjs');
  const other = await fakeServer((req, body, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"choices":[{"message":{"content":"x"}}],"data":[]}'); });
  const s = await fakeServer((req, body, res) => { res.writeHead(req.url.endsWith('/models') ? 308 : 307, { location: other.base + req.url.replace('/v1', '') }); res.end(); });
  try {
    await assert.rejects(speak({ member: member({ baseUrl: s.base, apiKey: 'k-123456', model: 'x' }), system: 'S', transcript: [{ role: 'user', content: '机密会议内容' }] }),
      e => e.code === 'redirect' && /307/.test(e.message) && /没有跟随/.test(e.message));
    await assert.rejects(listModels({ baseUrl: s.base, apiKey: 'k-123456' }), e => e.code === 'redirect' && /308/.test(e.message));
    assert.equal(other.reqs.length, 0, '重定向的目标主机不应收到任何请求');
  } finally { await s.close(); await other.close(); }
});

test('推理强度：模型声明并选择了档位时，Chat 请求体带 reasoning_effort；没选就不带', async () => {
  const s = await fakeServer((req, body, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '好' } }] }));
  });
  try {
    await speak({ member: member({ baseUrl: s.base, apiKey: 'sk-testkey-123456', model: 'deepseek-reasoner', effort: 'high' }), system: 'S', transcript });
    assert.equal(s.reqs.at(-1).body.reasoning_effort, 'high');
    await speak({ member: member({ baseUrl: s.base, apiKey: 'sk-testkey-123456', model: 'deepseek-reasoner', effort: null }), system: 'S', transcript });
    assert.equal('reasoning_effort' in s.reqs.at(-1).body, false);
  } finally { await s.close(); }
});
