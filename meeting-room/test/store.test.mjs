import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Store, validId } from '../src/store.mjs';
import { tmp } from './helpers.mjs';

test('写入后重新加载，内容一致', () => {
  const dir = tmp();
  const s = new Store(dir);
  const room = { id: 'room-abc123', title: 't', topic: '议题', createdAt: new Date().toISOString(), flow: { stepIndex: 2, status: 'paused' }, memberIds: ['a'], materials: [{ id: 'mat-1', name: 'n', content: '中文 & <b>' }] };
  s.saveRoom(room);
  const msgs = [
    { id: 'msg-1', seq: 1, kind: 'user', content: '你好\n第二行', status: 'done' },
    { id: 'msg-3', seq: 3, kind: 'member', memberId: 'a', content: '回复', status: 'done' },
    { id: 'msg-2', seq: 2, kind: 'phase', content: '第 1 阶段', status: 'done' },
  ];
  for (const m of msgs) s.appendMessage(room.id, m);
  const s2 = new Store(dir);
  const loaded = s2.loadRoom(room.id);
  assert.deepEqual(loaded.room, room);
  assert.deepEqual(loaded.messages.map(m => m.id), ['msg-1', 'msg-2', 'msg-3']);
  assert.deepEqual(loaded.messages[0], msgs[0]);
  assert.equal(s2.listRooms().length, 1);
});

test('房间 id 不能路径穿越', () => {
  const s = new Store(tmp());
  assert.equal(validId('../etc'), false);
  assert.throws(() => s.loadRoom('../../x'));
  assert.equal(s.loadRoom('room-missing'), null);
});

test('审计#9：会议记录目录 0700、文件 0600；已有的宽权限记录在启动时收紧', async () => {
  const { statSync, mkdirSync, writeFileSync, chmodSync } = await import('node:fs');
  const { join } = await import('node:path');
  const dir = tmp();
  // 模拟旧版本留下的 0755 / 0644 记录
  const old = join(dir, 'rooms', 'room-old123');
  mkdirSync(old, { recursive: true, mode: 0o755 });
  writeFileSync(join(old, 'room.json'), JSON.stringify({ id: 'room-old123', createdAt: 'x', flow: {} }), { mode: 0o644 });
  writeFileSync(join(old, 'messages.jsonl'), '', { mode: 0o644 });
  chmodSync(old, 0o755); chmodSync(join(dir, 'rooms'), 0o755);
  const before = JSON.stringify(JSON.parse(readFileSync(join(old, 'room.json'), 'utf8')));
  const s = new Store(dir);
  const mode = p => statSync(p).mode & 0o777;
  assert.equal(mode(join(dir, 'rooms')), 0o700);
  assert.equal(mode(old), 0o700);
  assert.equal(mode(join(old, 'room.json')), 0o600);
  assert.equal(mode(join(old, 'messages.jsonl')), 0o600);
  assert.equal(JSON.stringify(JSON.parse(readFileSync(join(old, 'room.json'), 'utf8'))), before, '只改权限，不改内容');
  // 新写入的记录
  s.saveRoom({ id: 'room-new123', createdAt: 'y', flow: {} });
  s.appendMessage('room-new123', { id: 'm', seq: 1 });
  s.writeMinutes('room-new123', '# x');
  const nd = join(dir, 'rooms', 'room-new123');
  assert.equal(mode(nd), 0o700);
  for (const f of ['room.json', 'messages.jsonl', 'minutes.md']) assert.equal(mode(join(nd, f)), 0o600, f);
});
