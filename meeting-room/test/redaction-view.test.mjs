import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { registerSecret } from '../src/env.mjs';
import { tmp } from './helpers.mjs';

const KEY = 'ROOMSECRET' + 'ABCDEFGHIJKLMNOPQRSTUVWX'; // 34 个字符，故意不是 sk- 开头
const PREFIX = KEY.slice(0, 9);

const waitFor = async (fn, ms = 3000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('等待超时');
};

test('打码：流式中的房间详情、消息查询和 SSE 初始快照都不能带出 key 前缀', async () => {
  registerSecret(KEY);
  const dir = tmp();
  const membersFile = join(dir, 'members.json');
  writeFileSync(membersFile, JSON.stringify({ members: [] }));
  let release;
  const gate = new Promise(r => { release = r; });
  const streamer = { id: 'streamer', name: '流式成员', color: '#123456', adapter: 'fake', maxChars: 300, timeoutSec: 5, enabled: true };
  const fakeSpeak = async ({ onDelta }) => {
    onDelta(PREFIX);
    await gate;
    return { text: KEY };
  };
  const app = createApp({
    rootDir: process.cwd(), env: { PATH: process.env.PATH }, membersFile, dataDir: join(dir, 'data'),
    extraMembers: [streamer], speak: fakeSpeak,
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, p, b) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, text: await r.text() };
  };
  try {
    const room = JSON.parse((await call('POST', '/api/rooms', { topic: '打码测试', mode: 'chat', memberIds: ['streamer'], moderatorId: 'streamer' })).text).room;
    await call('POST', `/api/rooms/${room.id}/messages`, { content: '你好' });
    await waitFor(async () => {
      const r = await call('GET', `/api/rooms/${room.id}`);
      return JSON.parse(r.text).messages.some(m => m.status === 'streaming');
    });

    const detail = (await call('GET', `/api/rooms/${room.id}`)).text;
    const messages = (await call('GET', `/api/rooms/${room.id}/messages?since=0`)).text;
    assert.ok(!detail.includes(PREFIX), '房间详情泄漏了 key 前缀');
    assert.ok(!messages.includes(PREFIX), '消息查询泄漏了 key 前缀');

    const ac = new AbortController();
    const ev = await fetch(`${base}/api/rooms/${room.id}/events`, { signal: ac.signal });
    const reader = ev.body.getReader();
    const first = await reader.read();
    ac.abort();
    const snapshot = new TextDecoder().decode(first.value || new Uint8Array());
    assert.ok(!snapshot.includes(PREFIX), 'SSE 初始快照泄漏了 key 前缀');
  } finally {
    release();
    app.server.closeAllConnections();
    app.server.close();
  }
});
