import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { requestMemberTest } from '../web/member-editor.js';

for (const editing of [true, false]) {
  test(`v032 #3 #7 成员${editing ? '编辑' : '新建'}测试：实际请求使用完整表单与 /api/members/test`, async () => {
    const values = { name: 'draft member', color: '#123456', providerId: 'b', model: 'mb', effort: 'high', persona: 'draft persona', maxChars: 600, timeoutSec: 180, enabled: true, ...(!editing ? { id: 'new-member' } : {}) };
    const elements = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, typeof v === 'boolean' ? { checked: v } : { value: String(v) }]));
    const requests = [];
    await requestMemberTest({ form: { elements }, providers: [{ id: 'b', models: [{ id: 'mb', reasoningEfforts: { high: 'high' } }] }], api: async (url, options) => requests.push({ url, ...options }) });
    assert.deepEqual(requests, [{ url: '/api/members/test', method: 'POST', body: values }]);
    const source = readFileSync(new URL('../web/member-editor.js', import.meta.url), 'utf8');
    const click = source.slice(source.indexOf("case 'test':"), source.indexOf('export { effortsOf'));
    assert.match(click, /await requestMemberTest\(/, '点击事件必须调用受测流程');
    assert.ok(!click.includes('ctx.api('), '点击事件不能自己构造请求');
  });
}

import { patchRoom } from '../web/room-patch.js';
import { createLoginPoller, restoreLogin } from '../web/login-poller.js';

test('v032 #7 PATCH 全流程：A 晚返回不能覆盖 B，之后消息目标仍为 B', async () => {
  const state = { room: { id: 'A' } };
  let resolve;
  const pending = new Promise(r => { resolve = r; });
  const requests = [], rooms = [], rendered = [];
  const task = patchRoom({ state, roomId: 'A', patch: { title: 'A-new' }, api: (url, options) => { requests.push({ url, ...options }); return pending; }, upsertRoom: room => rooms.push(room), render: () => rendered.push(state.room.id) });
  state.room = { id: 'B' };
  resolve({ room: { id: 'A', title: 'A-new' } });
  await task;
  assert.equal(state.room.id, 'B', 'state.room 必须仍为 B');
  assert.deepEqual(rooms, [{ id: 'A', title: 'A-new' }]);
  assert.deepEqual(rendered, []);
  const api = async (url, options) => { requests.push({ url, ...options }); return { room: { id: 'B', title: 'B-new' } }; };
  await api(`/api/rooms/${state.room.id}/messages`, { method: 'POST', body: { content: 'fake' } });
  assert.equal(requests[1].url, '/api/rooms/B/messages');
  await patchRoom({ state, roomId: 'B', patch: { title: 'B-new' }, api, upsertRoom: () => {}, render: () => rendered.push(state.room.id) });
  assert.equal(state.room.title, 'B-new');
  assert.deepEqual(rendered, ['B']);
  const source = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  // v0.4 加了"拉进 / 移出动手成员"，也走 patchRoom，所以是四个入口
  assert.equal((source.match(/await patchRoom\(/g) || []).length, 4, '四个 PATCH 入口都必须走实际受测模块');
  assert.ok(!source.includes("method: 'PATCH'"), 'app.js 不能自行发送 PATCH 并写入返回值');
  assert.ok(!/state\.room\s*=\s*res\.room/.test(source));
});

test('v032 #7 刷新恢复登录全流程：一个定时器、有 tick、旧会话不能覆盖本地新会话', () => {
  const callbacks = new Map();
  let created = 0, ticks = 0, current = null;
  const poller = createLoginPoller({ tick: () => ticks++, setIntervalFn: fn => { callbacks.set(++created, fn); return created; }, clearIntervalFn: id => callbacks.delete(id) });
  const setLogin = (providerId, session) => { poller.stop(); current = { providerId, session }; };
  const provider = { id: 'p', subscription: true, login: { id: 'restored', done: false } };
  const restore = () => restoreLogin({ current, provider, poller, setLogin });
  restore();
  assert.equal(created, 1, '恢复必须启动一个定时器');
  assert.equal(callbacks.size, 1);
  callbacks.values().next().value();
  assert.equal(ticks, 1, '恢复后收到后续 tick');
  restore();
  assert.equal(created, 1, '再次恢复不能新增定时器');
  setLogin('p', { id: 'newer', done: false });
  poller.start();
  restore();
  assert.equal(current.session.id, 'newer', '旧快照不能覆盖本地新会话');
  assert.equal(created, 2);
  assert.equal(callbacks.size, 1);
  poller.stop();
  const source = readFileSync(new URL('../web/settings.js', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function providerForm('), source.indexOf('function subscriptionForm('));
  assert.match(body, /restoreLogin\(/, 'providerForm 必须调用实际受测恢复流程');
  assert.ok(!body.includes('shouldRestoreLogin') && !body.includes('pollLogin('), '恢复判断与启动必须在模块里');
});

test('v032 #4 modelsPayload 丢弃原型上的默认档位', async () => {
  globalThis.document = { addEventListener() {} };
  const { modelsPayload } = await import('../web/settings.js');
  delete globalThis.document;
  for (const defaultEffort of ['constructor', 'toString']) {
    assert.deepEqual(modelsPayload({ models: [{ id: 'm', reasoningEfforts: { high: 'high' }, defaultEffort }] }), [{ id: 'm', reasoningEfforts: { high: 'high' } }]);
  }
});
