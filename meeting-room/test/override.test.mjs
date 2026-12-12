import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { fakeServer, tmp } from './helpers.mjs';

const waitFor = async (fn, ms = 3000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('等待超时');
};

async function start(dir) {
  const membersFile = join(dir, 'members.json');
  writeFileSync(membersFile, JSON.stringify({ members: [] }));
  const app = createApp({ rootDir: process.cwd(), env: { PATH: process.env.PATH, MEETING_FAKE_MEMBERS: '0' }, membersFile, dataDir: join(dir, 'data') });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, p, b) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
    return { status: r.status, json: await r.json() };
  };
  return { app, call, close: async () => { app.server.closeAllConnections(); app.server.close(); } };
}

test('房间里的覆盖设置：临时换模型和推理强度，只对这个房间生效，可恢复默认', async () => {
  const dir = tmp();
  const s = await fakeServer((req, body, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: `我是 ${body.model}` } }] }));
  });
  const t = await start(dir);
  try {
    const p = await t.call('POST', '/api/providers', {
      id: 'relay', name: '中转', type: 'openai-chat', baseUrl: s.base,
      models: [
        { id: 'm1', name: '模型一', reasoningEfforts: { off: null, low: 'low', high: 'high' }, defaultEffort: 'low' },
        { id: 'm2', name: '模型二', reasoningEfforts: { off: null, low: 'low', high: 'high' }, defaultEffort: 'high' },
      ],
      apiKey: 'sk-room-override-123456',
    });
    assert.equal(p.status, 201);
    await t.call('POST', '/api/members', { id: 'm-one', name: '成员一', providerId: 'relay', model: 'm1', effort: 'low' });
    const room = (await t.call('POST', '/api/rooms', { topic: '覆盖测试', mode: 'chat', memberIds: ['m-one'], moderatorId: 'm-one' })).json.room;
    const other = (await t.call('POST', '/api/rooms', { topic: '另一个房间', mode: 'chat', memberIds: ['m-one'], moderatorId: 'm-one' })).json.room;

    // 房间 A：覆盖成 m2 / high
    const patched = await t.call('PATCH', `/api/rooms/${room.id}`, { memberOverrides: { 'm-one': { model: 'm2', effort: 'high' } } });
    assert.deepEqual(patched.json.room.memberOverrides['m-one'], { model: 'm2', effort: 'high' });

    await t.call('POST', `/api/rooms/${room.id}/messages`, { content: '你好' });
    await waitFor(() => s.reqs.length >= 1);
    assert.equal(s.reqs.at(-1).body.model, 'm2');
    assert.equal(s.reqs.at(-1).body.reasoning_effort, 'high');

    // 房间 B 没有覆盖：还是成员默认的 m1 / low
    await t.call('POST', `/api/rooms/${other.id}/messages`, { content: '你好' });
    await waitFor(() => s.reqs.length >= 2);
    assert.equal(s.reqs.at(-1).body.model, 'm1');
    assert.equal(s.reqs.at(-1).body.reasoning_effort, 'low');

    // 恢复默认：覆盖被删除，回到 m1 / low
    const reset = await t.call('PATCH', `/api/rooms/${room.id}`, { memberOverrides: { 'm-one': { model: '', effort: '' } } });
    assert.equal(reset.json.room.memberOverrides['m-one'], undefined);
    await t.call('POST', `/api/rooms/${room.id}/messages`, { content: '再试一次' });
    await waitFor(() => s.reqs.length >= 3);
    assert.equal(s.reqs.at(-1).body.model, 'm1');
    assert.equal(s.reqs.at(-1).body.reasoning_effort, 'low');
  } finally { await t.close(); await s.close(); }
});

test('推理档位按模型声明：没有声明的档位不会发送参数；Off 不发送', async () => {
  const dir = tmp();
  const s = await fakeServer((req, body, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });
  const t = await start(dir);
  try {
    await t.call('POST', '/api/providers', {
      id: 'relay2', name: '中转2', type: 'openai-chat', baseUrl: s.base,
      models: [{ id: 'plain' }, { id: 'think', reasoningEfforts: { off: null, medium: 'medium' }, defaultEffort: 'medium' }],
      apiKey: 'sk-room-override-123456',
    });
    await t.call('POST', '/api/members', { id: 'a', name: 'A', providerId: 'relay2', model: 'plain', effort: '' });
    await t.call('POST', '/api/members', { id: 'b', name: 'B', providerId: 'relay2', model: 'think', effort: 'off' });
    const room = (await t.call('POST', '/api/rooms', { topic: 't', mode: 'chat', memberIds: ['a'], moderatorId: 'a' })).json.room;
    await t.call('POST', `/api/rooms/${room.id}/messages`, { content: '你好' });
    await waitFor(() => s.reqs.length >= 1);
    assert.equal('reasoning_effort' in s.reqs.at(-1).body, false);

    await t.call('PATCH', `/api/rooms/${room.id}`, { memberIds: ['b'], moderatorId: 'b' });
    await t.call('POST', `/api/rooms/${room.id}/messages`, { content: '你好' });
    await waitFor(() => s.reqs.length >= 2);
    assert.equal(s.reqs.at(-1).body.model, 'think');
    assert.equal('reasoning_effort' in s.reqs.at(-1).body, false, 'off 档不发送参数');
  } finally { await t.close(); await s.close(); }
});
