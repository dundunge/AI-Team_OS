import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLoginPoller, shouldRestoreLogin, restoreLogin } from '../web/login-poller.js';

test('登录轮询：同一个会话最多一个定时器，恢复时只补一次，能收到后续 tick', async () => {
  let ticks = 0;
  const poller = createLoginPoller({ tick: () => { ticks++; }, interval: 10 });
  assert.equal(poller.running, false);
  assert.equal(poller.start(), true);
  assert.equal(poller.start(), false, '重复 start 不能再建一个定时器');
  assert.equal(poller.running, true);
  await new Promise(r => setTimeout(r, 35));
  assert.ok(ticks >= 1, '定时器应该收到 tick');
  assert.equal(poller.stop(), true);
  assert.equal(poller.running, false);
  assert.equal(poller.stop(), false);
});

test('登录轮询：同会话正在跑不重复恢复，停了才恢复；不同会话要恢复', () => {
  const view = { id: 's1', done: false };
  assert.equal(shouldRestoreLogin({ current: null, providerId: 'p', view, running: false }), true);
  assert.equal(shouldRestoreLogin({ current: { providerId: 'p', session: view }, providerId: 'p', view, running: true }), false);
  assert.equal(shouldRestoreLogin({ current: { providerId: 'p', session: view }, providerId: 'p', view, running: false }), true);
  assert.equal(shouldRestoreLogin({ current: { providerId: 'p', session: { id: 'old' } }, providerId: 'p', view, running: true }), true);
  assert.equal(shouldRestoreLogin({ current: { providerId: 'q', session: { id: 's1' } }, providerId: 'p', view, running: true }), true);
  assert.equal(shouldRestoreLogin({ current: null, providerId: 'p', view: { ...view, done: true }, running: false }), false);
});


test('恢复登录会话：同一会话连续恢复两次只启动一个定时器，并且能收到后续 tick', async () => {
  let ticks = 0;
  let current = null;
  const view = { id: 'restored', done: false };
  const poller = createLoginPoller({ tick: () => { ticks++; }, interval: 10 });
  const restore = () => restoreLogin({
    current, provider: { id: 'p', subscription: true, login: view }, poller,
    setLogin: (providerId, session) => { current = { providerId, session }; },
  });
  assert.equal(restore(), true);
  assert.equal(restore(), false, '第二次恢复不能重复起定时器');
  assert.equal(poller.running, true);
  await new Promise(r => setTimeout(r, 35));
  assert.ok(ticks >= 1);
  poller.stop();
});
