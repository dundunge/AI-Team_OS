import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { redact, log } from '../src/env.mjs';
import { renderMarkdown } from '../web/markdown.js';
import { tmp } from './helpers.mjs';

const KEY1 = 'sk-' + 'fixture'.repeat(4) + '10';
const KEY2 = 'gpt-relay-SECRET-abcdefghij';

async function start() {
  const dir = tmp();
  const membersFile = join(dir, 'members.json');
  writeFileSync(membersFile, JSON.stringify({ members: [
    { id: 'ds', name: 'DeepSeek', adapter: 'openai-chat', model: 'deepseek-chat', baseUrlEnv: 'DS_BASE', apiKeyEnv: 'DS_KEY' },
    // 指向一个会把 key 回显到错误信息里的地址
    { id: 'gpt', name: 'GPT', adapter: 'openai-responses', model: 'gpt-5', baseUrlEnv: 'GPT_BASE', apiKeyEnv: 'GPT_KEY' },
  ] }));
  const { createServer } = await import('node:http');
  const echo = createServer((req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: `bad key ${req.headers.authorization}` } })); });
  await new Promise(r => echo.listen(0, '127.0.0.1', r));
  const echoBase = `http://127.0.0.1:${echo.address().port}/v1`;
  const env = { DS_BASE: echoBase, DS_KEY: KEY1, GPT_BASE: echoBase, GPT_KEY: KEY2, PATH: process.env.PATH };
  const app = createApp({ rootDir: process.cwd(), env, membersFile, dataDir: join(dir, 'data') });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  return { app, base, close: () => { app.server.closeAllConnections(); app.server.close(); echo.close(); } };
}

test('任何 API 响应和日志里都不出现 key', async () => {
  const { base, close } = await start();
  const logs = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a) => logs.push(a.join(' '));
  try {
    const bodies = [];
    const get = async p => { const r = await fetch(base + p); const t = await r.text(); bodies.push(t); return t; };
    const post = async (p, b) => { const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }); const t = await r.text(); bodies.push(t); return JSON.parse(t); };
    const everyone = JSON.parse(await get('/api/members')).members;
    assert.ok(everyone.every(m => !('apiKey' in m)));
    const members = everyone.filter(m => m.id === 'ds' || m.id === 'gpt');
    assert.equal(members.length, 2);
    assert.ok(members.every(m => m.configured === true && m.keySource === 'env'));
    const providers = JSON.parse(await get('/api/providers')).providers;
    assert.ok(providers.every(p => !('apiKey' in p)));
    // 成员测试：服务端会把 Authorization 回显到错误里
    const t1 = await post('/api/members/ds/test', {});
    assert.equal(t1.ok, false);
    assert.match(t1.error, /401/);
    await post('/api/members/gpt/test', {});
    // 跑一场会议，让错误进入消息和日志
    const { room } = await post('/api/rooms', { topic: '安全测试', memberIds: ['ds', 'gpt'], moderatorId: 'ds' });
    await post(`/api/rooms/${room.id}/control`, { action: 'start' });
    for (let i = 0; i < 100; i++) {
      const s = JSON.parse(await get(`/api/rooms/${room.id}`));
      if (s.room.flow.status === 'done') break;
      await new Promise(r => setTimeout(r, 30));
    }
    await get(`/api/rooms/${room.id}/minutes`);
    await get(`/api/rooms/${room.id}/messages`);
    await get('/api/rooms');
    const all = bodies.join('\n') + '\n' + logs.join('\n');
    assert.ok(all.includes('401'), '应该确实触发了错误');
    assert.ok(!all.includes(KEY1), 'DeepSeek key 泄漏');
    assert.ok(!all.includes(KEY2), 'GPT key 泄漏');
  } finally { Object.assign(console, orig); close(); }
});

test('拒绝非本机 Host 和非 JSON 的写请求', async () => {
  const { base, close } = await start();
  try {
    const { request } = await import('node:http');
    const status = await new Promise(r => {
      const u = new URL(base + '/api/members');
      request({ host: u.hostname, port: u.port, path: u.pathname, headers: { host: 'evil.example.com' } }, res => { res.resume(); r(res.statusCode); }).end();
    });
    assert.equal(status, 403);
    const r2 = await fetch(base + '/api/rooms', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"topic":"x"}' });
    assert.equal(r2.status, 415);
  } finally { close(); }
});

test('redact 打码', () => {
  assert.equal(redact('token sk-abcdefghijklmnop end'), 'token *** end');
  assert.equal(redact('Authorization: Bearer abc.def.ghijklmn'), 'Authorization: Bearer ***');
});

test('Markdown 渲染防 XSS', () => {
  const html = renderMarkdown('<script>alert(1)</script>\n**粗** [x](javascript:alert(1)) [ok](https://a.com) <img src=x onerror=alert(1)>\n- 列表');
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('href="javascript'));
  assert.ok(html.includes('<strong>粗</strong>'));
  assert.ok(html.includes('href="https://a.com"'));
  assert.ok(html.includes('<li>列表</li>'));
  assert.ok(renderMarkdown('1. 甲\n- 子项\n2. 乙').includes('<ol start="2">'), '编号不能重新从 1 开始');
  const tbl = renderMarkdown('| 议题 | Claude |\n|---|---|\n| 路线 | <b>x</b> |');
  assert.ok(tbl.includes('<th>议题</th>') && tbl.includes('<td>路线</td>') && !tbl.includes('<b>'));
  const attr = renderMarkdown('[a](https://x.com/"onmouseover="alert(1))');
  assert.ok(!/href="[^"]*"onmouseover/.test(attr));
});

test('审计#5：纪要下载（字符串响应）也打码；key 被拆到多个流式片段里时也拼不出来', async () => {
  const { registerSecret, redactStreaming } = await import('../src/env.mjs');
  const { Engine } = await import('../src/engine/protocol.mjs');
  const { Store } = await import('../src/store.mjs');
  const KEY = 'sk-' + 'fixture'.repeat(4) + '109';
  registerSecret(KEY);
  // 1) 流式：key 被拆成两半
  const events = [];
  const members = new Map([['a', { id: 'a', name: '甲', adapter: 'fake', maxChars: 200, timeoutSec: 5 }]]);
  const speak = async ({ onDelta }) => {
    for (const piece of ['我的 key 是 ', KEY.slice(0, 9), KEY.slice(9), ' 完']) onDelta(piece);
    return { text: `我的 key 是 ${KEY} 完` };
  };
  const engine = new Engine({ store: new Store(tmp()), members, speak, emit: (id, ev, d) => events.push({ ev, d: JSON.parse(JSON.stringify(d)) }), sandboxRoot: tmp() });
  const room = engine.createRoom({ topic: 't', mode: 'chat', memberIds: ['a'], moderatorId: 'a' });
  await engine.post(room.id, { content: '说说' });
  const streamed = events.filter(e => e.ev === 'delta' || (e.ev === 'message' && e.d.status === 'streaming'));
  assert.ok(streamed.length >= 3);
  for (const e of streamed) {
    const c = e.d.content;
    assert.ok(!c.includes(KEY), '流式内容里出现了完整的 key');
    assert.ok(!c.includes(KEY.slice(0, 9)), `流式内容里出现了 key 的前半截：${c}`);
  }
  assert.equal(redactStreaming('abc sk-split-SE'), 'abc ***');
  // 2) 纪要下载：消息里有 key，下载下来的 Markdown 已打码
  const { base, close } = await start();
  try {
    const { room: r } = await (await fetch(base + '/api/rooms', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topic: `议题里贴了 ${KEY1}` }) })).json();
    const md = await (await fetch(`${base}/api/rooms/${r.id}/minutes`)).text();
    assert.ok(md.includes('议题里贴了'));
    assert.ok(!md.includes(KEY1), '纪要下载没有打码');
  } finally { close(); }
});
