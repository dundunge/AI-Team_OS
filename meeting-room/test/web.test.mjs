// 看板里能在 node 里测的部分
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRoomSwitcher } from '../web/room-switch.js';
import { applyRoomPatch } from '../web/room-patch.js';
import { restoreAfterFailure } from '../web/composer.js';

function deferred() { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; }

test('审计#6：快速切换房间时，后返回的旧房间不会覆盖新房间，也不会留下两条事件流', async () => {
  const pending = {};
  const streams = [];
  const shown = [];
  const events = [];
  const sw = createRoomSwitcher({
    fetchRoom: id => (pending[id] = deferred()).p,
    openStream: (id, handler) => { const s = { id, closed: false, handler, close() { this.closed = true; } }; streams.push(s); return s; },
    onSnapshot: d => shown.push(d?.room.id ?? null),
    onEvent: (type, d) => events.push(`${type}:${d.id}`),
  });
  const a = sw.open('A');
  const b = sw.open('B');
  pending.B.resolve({ room: { id: 'B' }, messages: [] });
  await b;
  pending.A.resolve({ room: { id: 'A' }, messages: [] }); // 旧请求晚返回
  await a;
  assert.deepEqual(shown, ['B']);
  assert.deepEqual(streams.map(s => s.id), ['B'], '只应为 B 打开事件流');
  assert.equal(sw.currentId, 'B');
  // 切到 C：B 的事件流被关掉，之后 B 的事件丢弃
  const c = sw.open('C');
  pending.C.resolve({ room: { id: 'C' }, messages: [] });
  await c;
  assert.equal(streams[0].closed, true);
  streams[0].handler('message', { id: 'm-from-B' });
  streams[1].handler('room', { id: 'B' });          // 不属于当前房间
  streams[1].handler('message', { id: 'm-from-C' });
  assert.deepEqual(events, ['message:m-from-C']);
});

test('输入框：发送失败时不覆盖等待期间新打的字', () => {
  assert.equal(restoreAfterFailure('', '原来那句'), '原来那句');
  assert.equal(restoreAfterFailure('  ', '原来那句'), '原来那句');
  assert.equal(restoreAfterFailure('新打的字', '原来那句'), '原来那句\n新打的字');
  assert.equal(restoreAfterFailure('原来那句\n新打的字', '原来那句'), '原来那句\n新打的字');
});

test('审计#10：设置弹窗里写的密钥文件名和实际一致（secrets.json）', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('data/secrets.json'));
  assert.ok(!html.includes('credentials.json'));
});


test('退出登录失败时前端检查 ok 并显示错误', () => {
  const src = readFileSync(new URL('../web/settings.js', import.meta.url), 'utf8');
  assert.match(src, /if \(!r\.ok\)/);
  assert.match(src, /r\.error/);
});


test('成员测试：编辑已有成员时也提交表单里的服务商，走 previewMember', () => {
  const src = readFileSync(new URL('../web/member-editor.js', import.meta.url), 'utf8');
  assert.match(src, /\/api\/members\/test/);
  assert.match(src, /await requestMemberTest\(/);
  assert.ok(!src.includes('/api/members/${encodeURIComponent(editing)}/test'), '编辑时不能再用已保存的 /:id/test');
});

test('房间 PATCH 晚返回：旧房间不能覆盖已切换的当前房间', async () => {
  const state = { room: { id: 'A' } };
  const list = [];
  const applied = [];
  const guard = room => applyRoomPatch({
    room,
    currentRoomId: state.room?.id,
    upsertRoom: r => { const i = list.findIndex(x => x.id === r.id); if (i >= 0) list[i] = r; else list.push(r); },
    setRoom: r => { state.room = r; },
    render: () => applied.push(state.room.id),
  });
  // A 已经切到 B，A 的 PATCH 这时才返回
  state.room = { id: 'B' };
  assert.equal(guard({ id: 'A', title: 'A-new' }), false);
  assert.equal(state.room.id, 'B', 'state.room 仍是 B');
  assert.equal(list.find(x => x.id === 'A').title, 'A-new', '房间列表仍然更新 A');
  // 之后发的消息应该进 B
  const messageTarget = () => state.room.id;
  assert.equal(messageTarget(), 'B');
  // 当前房间自己的 PATCH 仍然生效
  assert.equal(guard({ id: 'B', title: 'B-new' }), true);
  assert.equal(state.room.title, 'B-new');
  assert.deepEqual(applied, ['B']);
});
