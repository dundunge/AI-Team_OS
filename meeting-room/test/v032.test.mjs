import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { LoginManager } from '../src/login.mjs';
import { registerSecret } from '../src/env.mjs';
import { Registry, resolveEffort, cleanModels } from '../src/registry.mjs';
import { speak as responses } from '../src/adapters/openai-responses.mjs';
import { fakeServer, tmp, member } from './helpers.mjs';

const waitFor = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await new Promise(r => setTimeout(r, 15));
  }
  return null;
};
const cli = (dir, body) => {
  const bin = join(dir, 'fake-cli');
  writeFileSync(bin, `#!${process.execPath}\n${body}\n`);
  chmodSync(bin, 0o755);
  return bin;
};
async function appFor(options = {}) {
  const dir = tmp('mr-v032-');
  const membersFile = join(dir, 'seed.json');
  writeFileSync(membersFile, JSON.stringify({ members: options.seed || [] }));
  const app = createApp({ rootDir: process.cwd(), membersFile, dataDir: join(dir, 'data'), env: { PATH: process.env.PATH }, ...options });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, json: () => JSON.parse(text) };
  };
  return { app, dir, base, call, close() { app.server.closeAllConnections(); app.server.close(); } };
}

for (const [name, left, right] of [['angle', '<', '>'], ['paren', '(', ')'], ['quote', '"', '"'], ['single', "'", "'"], ['backtick', '`', '`'], ['bracket', '[', ']'], ['idle', '', '']]) {
  test(`v032 #1 登录网址 ${name}：显示网址且接受完整手动回调`, async () => {
    const dir = tmp();
    const record = join(dir, 'callback');
    const bin = cli(dir, `
      const http = require('http'), fs = require('fs');
      const srv = http.createServer((req, res) => {
        fs.writeFileSync(${JSON.stringify(record)}, req.url);
        res.end('ok');
      });
      srv.listen(0, '127.0.0.1', () => {
        const redirect = 'http://127.0.0.1:' + srv.address().port + '/auth/callback';
        process.stdout.write(${JSON.stringify(left)} + 'https://auth.openai.com/oauth/authorize?state=fake-state&redirect_uri=' + encodeURIComponent(redirect) + ${JSON.stringify(right)});
      });
    `);
    const mgr = new LoginManager({ timeoutMs: 5000, urlIdleMs: 40 });
    const session = mgr.start({ providerId: 'codex', bin, args: [], env: {}, manualCallback: true });
    try {
      const ready = await waitFor(() => mgr.view(session.id).canManualCallback && mgr.view(session.id));
      assert.ok(ready, `${name}: 登录网址必须显示并启用手动回调`);
      const urls = ready.notices.filter(n => n.url);
      assert.equal(urls.length, 1);
      const redirect = new URL(new URL(urls[0].url).searchParams.get('redirect_uri'));
      await mgr.submitCallback(session.id, `${redirect}?code=fake-code&state=fake-state`);
      assert.match(readFileSync(record, 'utf8'), /^\/auth\/callback\?code=fake-code&state=fake-state$/);
    } finally { mgr.cancel(session.id); }
  });
}

test('v032 #1 登录网址停顿后继续输出：只留完整通知并更新 callback path', async () => {
  const dir = tmp();
  const marker = join(dir, 'continue');
  const bin = cli(dir, `
    const fs = require('fs');
    process.stdout.write('https://auth.openai.com/oauth/authorize?state=fake-state&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2F');
    const timer = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(marker)})) { clearInterval(timer); process.stdout.write('callback\\n'); }
    }, 10);
    setInterval(() => {}, 1000);
  `);
  const mgr = new LoginManager({ timeoutMs: 5000, urlIdleMs: 40 });
  const session = mgr.start({ providerId: 'codex', bin, args: [], env: {}, manualCallback: true });
  try {
    assert.ok(await waitFor(() => mgr.view(session.id).canManualCallback), '停顿后应显示暂定网址');
    writeFileSync(marker, 'continue');
    const ready = await waitFor(() => mgr.view(session.id).notices.some(n => n.url?.endsWith('callback')) && mgr.view(session.id));
    assert.ok(ready, '完整网址应替换暂定网址');
    assert.equal(ready.notices.filter(n => n.url).length, 1, '不能新增重复通知');
    assert.equal(mgr.sessions.get(session.id).callback.path, '/auth/callback');
  } finally { mgr.cancel(session.id); }
  assert.equal(mgr.sessions.get(session.id).urlTimer, null, '结束时清理网址定时器');
});

const KEY = 'ROOMSECRET' + 'ABCDEFGHIJKLMNOPQRSTUVWX';
const PREFIX = KEY.slice(0, 9);
for (const mode of ['aborted', 'error', 'stream_ended', 'truncated']) {
  test(`v032 #2 ${mode}：收尾、所有读取出口及旧消息均遮住至少 4 字符 key 前缀`, async () => {
    registerSecret(KEY);
    let release;
    const gate = new Promise(r => { release = r; });
    const streamer = member({ id: 'streamer', name: '流式成员', adapter: 'fake', maxChars: 100 });
    const t = await appFor({ extraMembers: [streamer], speak: async ({ onDelta }) => {
      onDelta(mode === 'truncated' ? 'x'.repeat(291) + KEY + 'long'.repeat(20) : PREFIX);
      await gate;
      if (mode === 'aborted' || mode === 'error') throw Object.assign(new Error('fake interruption'), { code: mode === 'aborted' ? 'aborted' : 'http_5xx' });
      return { text: mode === 'truncated' ? 'x'.repeat(291) + KEY + 'long'.repeat(20) : PREFIX, incomplete: mode === 'stream_ended' ? 'stream_ended' : null };
    } });
    const leaks = [];
    const check = (label, text) => { if (text.includes(KEY.slice(0, 4))) leaks.push(label); };
    let reader;
    try {
      const room = (await t.call('POST', '/api/rooms', { topic: 'fake redaction', mode: 'chat', memberIds: ['streamer'] })).json().room;
      const state = t.app.engine.get(room.id);
      const stream = await fetch(`${t.base}/api/rooms/${room.id}/events`, { signal: AbortSignal.timeout(5000) });
      reader = stream.body.getReader();
      await reader.read(); // 消费初始快照后再开始发言
      const speaking = t.app.engine.speakOne(state, { memberId: 'streamer', phase: 'chat', round: 1 });
      release();
      const message = await speaking;
      let buffer = '';
      await waitFor(async () => {
        buffer += new TextDecoder().decode((await reader.read()).value);
        return buffer.includes(`\"status\":\"${message.status}\"`) && buffer.includes('endedAt');
      });
      check('SSE 收尾 message', buffer);
      check('引擎收尾', message.content);
      check('落盘内容', readFileSync(join(t.dir, 'data/rooms', room.id, 'messages.jsonl'), 'utf8'));
      // 重建一个修复前落盘的消息，确认输出兼容且不会回写。
      const legacy = { ...message, id: 'legacy', seq: message.seq + 1, content: mode === 'truncated' ? 'x'.repeat(291) + PREFIX + '\n\n……（超出字数上限 100 字的 3 倍，后面 105 字已截断）' : PREFIX };
      t.app.engine.store.appendMessage(room.id, legacy);
      t.app.engine.rooms.delete(room.id);
      const saved = readFileSync(join(t.dir, 'data/rooms', room.id, 'messages.jsonl'), 'utf8');
      check('房间详情', (await t.call('GET', `/api/rooms/${room.id}`)).text);
      check('消息查询', (await t.call('GET', `/api/rooms/${room.id}/messages`)).text);
      const snap = await fetch(`${t.base}/api/rooms/${room.id}/events`, { signal: AbortSignal.timeout(5000) });
      const snapReader = snap.body.getReader();
      check('SSE 初始快照', new TextDecoder().decode((await snapReader.read()).value));
      await snapReader.cancel();
      const minutes = (await t.call('GET', `/api/rooms/${room.id}/minutes`)).text;
      check('纪要', minutes);
      if (mode === 'aborted') assert.ok(!minutes.includes('流式成员**'), '中止发言不进纪要');
      assert.equal(readFileSync(join(t.dir, 'data/rooms', room.id, 'messages.jsonl'), 'utf8'), saved, '读取旧消息不能回写数据');
      assert.deepEqual(leaks, [], '泄漏 key 前缀的出口');
    } finally { release(); await reader?.cancel().catch(() => {}); t.close(); }
  });
}

test('v032 #3 previewMember 超时与保存和正式 resolve 完全一致（默认、边界、180 秒）', () => {
  const dir = tmp();
  const seed = join(dir, 'seed.json');
  writeFileSync(seed, '{"members":[]}');
  const registry = new Registry({ dataDir: join(dir, 'data'), seedFile: seed, env: {} });
  registry.createProvider({ id: 'local', name: 'fake', type: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'm' }] });
  for (const [index, timeoutSec] of [180, undefined, 900, 1200, 5, 0, 12.9].entries()) {
    const draft = { id: `m-${index}`, providerId: 'local', model: 'm', ...(timeoutSec === undefined ? {} : { timeoutSec }) };
    registry.createMember(draft);
    assert.equal(registry.previewMember(draft).timeoutSec, registry.resolve(draft.id).timeoutSec, `timeoutSec=${timeoutSec}`);
  }
});

test('v032 #4 服务商测试、成员测试与正式调用都跟随同一模型默认档位', async () => {
  const upstream = await fakeServer((req, body, res) => { res.setHeader('content-type', 'application/json'); res.end('{"output_text":"fake ok","status":"completed"}'); });
  const t = await appFor();
  try {
    await t.call('POST', '/api/providers', { id: 'local', name: 'fake', type: 'openai-responses', baseUrl: upstream.base, apiKey: 'fake-key-only-12345', models: [{ id: 'think', reasoningEfforts: { high: 'high' }, defaultEffort: 'high' }] });
    await t.call('POST', '/api/members', { id: 'thinker', providerId: 'local', model: 'think', effort: '' });
    for (const model of ['think', '']) {
      assert.equal((await t.call('POST', '/api/providers/test', { providerId: 'local', model, effort: '' })).json().ok, true);
      assert.equal((await t.call('POST', '/api/members/test', { providerId: 'local', model, effort: '' })).json().ok, true);
      const room = t.app.engine.createRoom({ topic: 'fake', memberIds: ['thinker'], mode: 'chat' });
      await t.app.engine.speakOne(t.app.engine.get(room.id), { memberId: 'thinker', phase: 'chat', round: 1 });
    }
    assert.deepEqual(upstream.reqs.map(r => r.body.reasoning?.effort ?? null), Array(6).fill('high'));
    await t.call('POST', '/api/providers/test', { providerId: 'local', model: 'think', effort: 'constructor' });
    assert.equal(Object.hasOwn(upstream.reqs.at(-1).body, 'reasoning'), false, '原型属性不能变成推理参数');
  } finally { t.close(); await upstream.close(); }
});

test('v032 #4 原型上的档位不算声明：resolveEffort、保存成员、模型默认档', async () => {
  const t = await appFor();
  try {
    await t.call('POST', '/api/providers', { id: 'local', name: 'fake', type: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'm', reasoningEfforts: { high: 'high' } }] });
    for (const effort of ['constructor', 'toString']) {
      assert.deepEqual(resolveEffort({ reasoningEfforts: { high: 'high' } }, effort), { level: '', wire: null });
      assert.equal((await t.call('POST', '/api/members', { id: 'bad', providerId: 'local', model: 'm', effort })).status, 400);
      assert.throws(() => cleanModels([{ id: 'm', reasoningEfforts: { high: 'high' }, defaultEffort: effort }]), /默认档位/);
    }
  } finally { t.close(); }
});

test('v032 #5 退出失败且复查不确定：ok:false，成员仍已登录且可用', async () => {
  const dir = tmp();
  const flag = join(dir, 'failed-logout');
  const bin = cli(dir, `
    const fs = require('fs'), args = process.argv.slice(2);
    if (args[1] === 'logout') { fs.writeFileSync(${JSON.stringify(flag)}, '1'); process.exit(1); }
    if (args[1] === 'status') process.stdout.write(fs.existsSync(${JSON.stringify(flag)}) ? 'unknown' : '{"loggedIn":true}');
  `);
  const t = await appFor({ seed: [{ id: 'claude', name: 'fake Claude', adapter: 'claude-cli', enabled: true }] });
  try {
    await t.call('PUT', '/api/providers/claude', { bin });
    await t.call('POST', '/api/providers/claude/status', {});
    assert.equal((await t.call('GET', '/api/members')).json().members.find(m => m.id === 'claude').status, '已登录');
    assert.equal((await t.call('POST', '/api/providers/claude/logout', {})).json().ok, false);
    const result = (await t.call('GET', '/api/members')).json().members.find(m => m.id === 'claude');
    assert.equal(result.status, '已登录');
    assert.equal(result.configured, true);
  } finally { t.close(); }
});

for (const status of ['in_progress', 'queued', 'unknown', null, '']) {
  test(`v032 #6 Responses 非流式 ${String(status)} 带部分文字也必须报错`, async () => {
    const server = await fakeServer((req, body, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ status, output_text: '部分文字' })); });
    try {
      await assert.rejects(responses({ member: member({ model: 'fake', apiKey: 'fake-key-only-12345', baseUrl: server.base }), system: 'S', transcript: [] }), e => e.code === 'http_5xx' && e.message.includes(String(status)));
    } finally { await server.close(); }
  });
}
