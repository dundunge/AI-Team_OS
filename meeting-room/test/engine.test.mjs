import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../src/engine/protocol.mjs';
import { buildSteps, ProtocolModerator } from '../src/engine/moderator.mjs';
import { Store } from '../src/store.mjs';
import { SpeakError } from '../src/adapters/errors.mjs';
import { tmp } from './helpers.mjs';

const mk = (id, name, extra = {}) => [id, { id, name, adapter: 'fake', maxChars: 200, timeoutSec: 5, persona: `${name}的人设`, ...extra }];

function setup({ fail = [], delay = 0, onCall } = {}) {
  const members = new Map([mk('a', '甲'), mk('b', '乙'), mk('c', '丙')]);
  const calls = [];
  const speak = async ({ member, system, transcript, signal, onDelta }) => {
    const last = transcript[transcript.length - 1].content;
    const phase = (last.match(/【当前阶段：([^】]+)】/) || [])[1];
    const call = { member: member.id, phase, transcript, system };
    calls.push(call);
    onCall?.(call);
    if (delay) await new Promise((res, rej) => {
      const t = setTimeout(res, delay);
      signal?.addEventListener('abort', () => { clearTimeout(t); rej(new SpeakError('aborted', '已中止')); }, { once: true });
    });
    if (fail.includes(member.id)) throw new SpeakError('http_5xx', `${member.name} 调用失败（HTTP 500）`);
    const text = `${member.name}在「${phase}」的发言：SECRET-${member.id}-${phase}`;
    onDelta?.(text.slice(0, 3)); onDelta?.(text.slice(3));
    return { text };
  };
  const store = new Store(tmp());
  const events = [];
  const engine = new Engine({ store, members, speak, emit: (id, ev, d) => events.push(ev), sandboxRoot: tmp() });
  return { engine, calls, store, events, members };
}

const waitDone = async (engine, id, status = 'done', ms = 5000) => {
  const t0 = Date.now();
  while (engine.get(id).room.flow.status !== status) {
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + status + ', got ' + engine.get(id).room.flow.status);
    await new Promise(r => setTimeout(r, 10));
  }
};
const ctxText = c => c.transcript.map(t => `${t.name}: ${t.content}`).join('\n');

test('步骤表：轮数可配置', () => {
  assert.deepEqual(buildSteps(1).map(s => s.key), ['topic', 'propose', 'critique:1', 'revise:1', 'resolve']);
  assert.deepEqual(buildSteps(2).map(s => s.key), ['topic', 'propose', 'critique:1', 'revise:1', 'critique:2', 'revise:2', 'resolve']);
});

test('主控策略接口', () => {
  const m = new ProtocolModerator();
  const room = { rounds: 1, memberIds: ['a', 'b'], moderatorId: 'b', flow: { stepIndex: 0, status: 'running' } };
  assert.deepEqual(m.next({ room }).memberIds, ['b']);
  room.flow.stepIndex = 1;
  assert.equal(m.next({ room }).action, 'ask');
  room.flow.stepIndex = 4;
  assert.equal(m.next({ room }).action, 'summarize');
  room.flow.stepIndex = 5;
  assert.equal(m.next({ room }).action, 'done');
  room.flow.status = 'paused';
  assert.equal(m.next({ room }).action, 'wait_user');
});

test('完整跑完 0→4 阶段，并生成纪要', async () => {
  const { engine, calls, store } = setup();
  const room = engine.createRoom({ topic: '给小游戏起名', memberIds: ['a', 'b', 'c'], moderatorId: 'a' });
  engine.control(room.id, 'start');
  await waitDone(engine, room.id);
  const phases = calls.map(c => `${c.member}:${c.phase}`);
  assert.equal(phases[0], 'a:第 0 阶段 · 议题卡');
  for (const p of ['背靠背提案', '交叉挑刺', '修订']) {
    for (const id of ['a', 'b', 'c']) assert.ok(phases.includes(`${id}:第 ${p === '背靠背提案' ? 1 : p === '交叉挑刺' ? 2 : 3} 阶段 · ${p}`), `${id} ${p}`);
  }
  assert.equal(phases[phases.length - 1], 'a:第 4 阶段 · 决议');
  assert.equal(calls.length, 1 + 3 * 3 + 1);
  const st = engine.get(room.id);
  assert.equal(st.messages.filter(m => m.kind === 'phase').length, 5);
  const md = engine.minutes(room.id);
  assert.match(md, /## 决议\n\n甲在「第 4 阶段 · 决议」/);
  assert.match(md, /甲在「第 4 阶段 · 决议」/);
  // 存储里能重新加载出完整内容
  const loaded = store.loadRoom(room.id);
  assert.equal(loaded.messages.filter(m => m.kind === 'member' && m.status === 'done').length, 11);
  assert.equal(loaded.room.flow.status, 'done');
});

test('背靠背隔离：阶段 1 的上下文里没有其他成员的阶段 1 发言', async () => {
  // 让 c 慢一点，确保 a、b 的提案已经写进消息列表时 c 才组装上下文 —— 也不能看到
  const { engine, calls } = setup({ delay: 5 });
  const room = engine.createRoom({ topic: '议题X', memberIds: ['a', 'b', 'c'], moderatorId: 'a' });
  engine.control(room.id, 'start');
  await waitDone(engine, room.id);
  const proposeCalls = calls.filter(c => c.phase.includes('背靠背'));
  assert.equal(proposeCalls.length, 3);
  for (const c of proposeCalls) {
    const t = ctxText(c);
    assert.ok(!t.includes('背靠背提案」的发言'), `${c.member} 在阶段 1 看到了别人的提案：\n${t}`);
    assert.match(t, /议题卡/); // 议题卡必须在
  }
  // 挑刺阶段要能看到所有人的提案
  const crit = calls.find(c => c.member === 'b' && c.phase.includes('挑刺'));
  for (const id of ['a', 'b', 'c']) assert.ok(ctxText(crit).includes(`SECRET-${id}-第 1 阶段 · 背靠背提案`));
  // 修订阶段能看到全部挑刺
  const rev = calls.find(c => c.member === 'c' && c.phase.includes('修订'));
  for (const id of ['a', 'b', 'c']) assert.ok(ctxText(rev).includes(`SECRET-${id}-第 2 阶段 · 交叉挑刺`));
});

test('某个成员失败时流程照常往下走，并在消息里标注', async () => {
  const { engine, calls } = setup({ fail: ['b'] });
  const room = engine.createRoom({ topic: '议题', memberIds: ['a', 'b', 'c'], moderatorId: 'a' });
  engine.control(room.id, 'start');
  await waitDone(engine, room.id);
  const st = engine.get(room.id);
  const errs = st.messages.filter(m => m.status === 'error');
  assert.equal(errs.length, 3); // b 在阶段 1、2、3 各失败一次
  assert.ok(errs.every(m => m.memberId === 'b' && /HTTP 500/.test(m.error)));
  assert.ok(st.messages.some(m => m.kind === 'member' && m.stepKey === 'resolve' && m.status === 'done'));
  // 失败的成员不会被重复调用
  assert.equal(calls.filter(c => c.member === 'b').length, 3);
});

test('用户插话进入下一阶段的上下文，并标注为"用户插话"', async () => {
  let engineRef, roomId;
  const { engine, calls } = setup({
    onCall: c => {
      // 第一次进入阶段 1 时插话
      if (c.phase.includes('背靠背') && c.member === 'a') engineRef.post(roomId, { content: '别忘了要能当英文名用' });
    },
  });
  engineRef = engine;
  const room = engine.createRoom({ topic: '议题', memberIds: ['a', 'b'], moderatorId: 'a' });
  roomId = room.id;
  engine.control(room.id, 'start');
  await waitDone(engine, room.id);
  const st = engine.get(room.id);
  const u = st.messages.find(m => m.kind === 'user');
  assert.equal(u.interjection, true);
  const crit = calls.filter(c => c.phase.includes('挑刺'));
  assert.equal(crit.length, 2);
  for (const c of crit) {
    const e = c.transcript.find(t => t.content === '别忘了要能当英文名用');
    assert.ok(e, '挑刺阶段的上下文里要有用户插话');
    assert.equal(e.name, '用户插话');
  }
  const res = calls.find(c => c.phase.includes('决议'));
  assert.ok(res.transcript.some(t => t.name === '用户插话'));
});

test('把主控换成另一个成员也能跑通', async () => {
  const { engine, calls } = setup();
  const room = engine.createRoom({ topic: '议题', memberIds: ['a', 'b', 'c'], moderatorId: 'a' });
  engine.update(room.id, { moderatorId: 'c' });
  engine.control(room.id, 'start');
  await waitDone(engine, room.id);
  assert.equal(calls[0].member, 'c');
  assert.ok(calls[0].phase.includes('议题卡'));
  assert.equal(calls[calls.length - 1].member, 'c');
  assert.ok(calls[calls.length - 1].phase.includes('决议'));
  assert.match(calls[0].system, /本场由你担任主控/);
  assert.match(calls[1].system, /本场主控是 丙/);
});

test('主控不在参会名单里也能主持', async () => {
  const { engine, calls } = setup();
  const room = engine.createRoom({ topic: '议题', memberIds: ['a', 'b'], moderatorId: 'c' });
  engine.control(room.id, 'start');
  await waitDone(engine, room.id);
  assert.equal(calls.filter(c => c.member === 'c').length, 2);
});

test('暂停会中止当前调用，继续后补上被中止的成员；跳到决议', async () => {
  const { engine, calls } = setup({ delay: 200 });
  const room = engine.createRoom({ topic: '议题', memberIds: ['a', 'b'], moderatorId: 'a' });
  engine.control(room.id, 'start');
  await new Promise(r => setTimeout(r, 50));
  engine.control(room.id, 'pause');
  await waitDone(engine, room.id, 'paused');
  await new Promise(r => setTimeout(r, 30));
  const st = engine.get(room.id);
  assert.ok(st.messages.some(m => m.status === 'aborted'));
  assert.equal(st.room.flow.stepIndex, 0);
  engine.control(room.id, 'resume');
  // 议题卡重新生成后，跳到决议
  while (!st.messages.some(m => m.kind === 'member' && m.stepKey === 'topic' && m.status === 'done')) await new Promise(r => setTimeout(r, 10));
  await new Promise(r => setTimeout(r, 30));
  engine.control(room.id, 'skip_to_resolution');
  await waitDone(engine, room.id);
  assert.ok(st.messages.some(m => m.kind === 'member' && m.stepKey === 'resolve' && m.status === 'done'));
  assert.ok(calls.some(c => c.phase.includes('决议')));
  assert.ok(!calls.some(c => c.phase.includes('修订')), '跳到决议后不应再进行修订');
});

test('结束：中止并标记为已结束', async () => {
  const { engine } = setup({ delay: 300 });
  const room = engine.createRoom({ topic: '议题', memberIds: ['a'], moderatorId: 'a' });
  engine.control(room.id, 'start');
  await new Promise(r => setTimeout(r, 30));
  engine.control(room.id, 'end');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(engine.get(room.id).room.flow.status, 'done');
});

test('自由群聊：@点名、@所有人、不点名由主控回复、让主控总结', async () => {
  const { engine, calls } = setup();
  const room = engine.createRoom({ topic: '随便聊', mode: 'chat', memberIds: ['a', 'b', 'c'], moderatorId: 'a' });
  await engine.post(room.id, { content: '@乙 你怎么看' });
  assert.deepEqual(calls.map(c => c.member), ['b']);
  await engine.post(room.id, { content: '@所有人 说说' });
  assert.deepEqual(calls.slice(1).map(c => c.member).sort(), ['a', 'b', 'c']);
  await engine.post(room.id, { content: '没点名' });
  assert.equal(calls[calls.length - 1].member, 'a');
  // 后面的发言能看到前面的
  assert.ok(ctxText(calls[calls.length - 1]).includes('你怎么看'));
  await engine.summarize(room.id);
  assert.ok(calls[calls.length - 1].transcript.at(-1).content.includes('主控总结'));
});

test('外部 Agent 以成员身份发言', async () => {
  const { engine } = setup();
  const room = engine.createRoom({ topic: 't', memberIds: ['a'], moderatorId: 'a' });
  const m = await engine.post(room.id, { content: '外部意见', memberId: 'b' });
  assert.equal(m.source, 'external');
  await assert.rejects(engine.post(room.id, { content: 'x', memberId: 'nobody' }));
});

test('上下文过长时从最早的发言截断，议题卡和阶段说明保留', async () => {
  const { buildContext } = await import('../src/engine/transcript.mjs');
  const members = new Map([mk('a', '甲'), mk('b', '乙')]);
  const room = { title: 't', topic: '议题', mode: 'chat', memberIds: ['a', 'b'], moderatorId: 'a', rounds: 1, materials: [] };
  const messages = [{ id: 'x', seq: 1, kind: 'member', memberId: 'a', stepKey: 'topic', content: '议题卡内容', status: 'done' }];
  for (let i = 0; i < 50; i++) messages.push({ id: 'm' + i, seq: i + 2, kind: 'user', content: `第${i}条 ` + 'x'.repeat(200), status: 'done' });
  const ctx = buildContext({ room, messages, steps: [], stepIndex: 0, phase: 'chat', member: members.get('b'), members, maxChars: 3000 });
  const t = ctxText(ctx);
  assert.ok(t.includes('会议议题：议题'));
  assert.ok(t.includes('议题卡内容'));
  assert.ok(t.includes('当前阶段'));
  assert.ok(t.includes('第49条'));
  assert.ok(!t.includes('第0条 '));
  assert.ok(t.includes('已省略'));
});

test('背靠背隔离（直接验证）：别人的阶段 1 提案已经存在时（例如暂停后继续），也不进入阶段 1 上下文', async () => {
  const { buildContext } = await import('../src/engine/transcript.mjs');
  const members = new Map([mk('a', '甲'), mk('b', '乙'), mk('c', '丙')]);
  const room = { title: 't', topic: '议题', mode: 'brainstorm', memberIds: ['a', 'b', 'c'], moderatorId: 'a', rounds: 1, materials: [{ id: 'm1', name: '资料1', content: '资料内容' }] };
  const steps = buildSteps(1);
  const messages = [
    { id: '1', seq: 1, kind: 'member', memberId: 'a', stepKey: 'topic', content: '议题卡内容', status: 'done' },
    { id: '2', seq: 2, kind: 'member', memberId: 'a', stepKey: 'propose', content: 'A-PROPOSAL', status: 'done' },
    { id: '3', seq: 3, kind: 'member', memberId: 'b', stepKey: 'propose', content: 'B-PROPOSAL', status: 'done' },
    { id: '4', seq: 4, kind: 'user', content: '用户补充', status: 'done' },
  ];
  const ctx = buildContext({ room, messages, steps, stepIndex: 1, phase: 'propose', member: members.get('c'), members });
  const t = ctxText(ctx);
  assert.ok(!t.includes('A-PROPOSAL') && !t.includes('B-PROPOSAL'), t);
  assert.ok(t.includes('议题卡内容') && t.includes('资料内容') && t.includes('用户补充'));
  const crit = ctxText(buildContext({ room, messages, steps, stepIndex: 2, phase: 'critique', member: members.get('c'), members }));
  assert.ok(crit.includes('A-PROPOSAL') && crit.includes('B-PROPOSAL'));
});

test('暂停后马上继续（被中止的调用还没收尾）不会卡住，也不会重复发言', async () => {
  // 可控的假成员：正常发言 30ms；被中止后再拖 150ms 才返回，模拟 CLI 子进程收尾慢
  const members = new Map([mk('a', '甲'), mk('b', '乙')]);
  const calls = [];
  const speak = ({ member, transcript, signal }) => new Promise((resolve, reject) => {
    const phase = (transcript.at(-1).content.match(/【当前阶段：([^】]+)】/) || [])[1];
    calls.push(`${member.id}:${phase}`);
    const t = setTimeout(() => resolve({ text: `${member.name}：${phase}` }), 30);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      setTimeout(() => reject(new SpeakError('aborted', '已中止')), 150);
    }, { once: true });
  });
  const engine = new Engine({ store: new Store(tmp()), members, speak, sandboxRoot: tmp() });
  const room = engine.createRoom({ topic: '议题', memberIds: ['a', 'b'], moderatorId: 'a' });
  engine.control(room.id, 'start');
  const st = engine.get(room.id);
  // 等到提案阶段的调用发出去
  while (!st.messages.some(m => m.stepKey === 'propose' && m.status === 'thinking')) await new Promise(r => setTimeout(r, 2));
  engine.control(room.id, 'pause');
  engine.control(room.id, 'resume'); // 旧循环还在等被中止的成员收尾
  assert.equal(st.room.flow.status, 'running');
  await waitDone(engine, room.id, 'done', 4000);
  assert.ok(st.messages.some(m => m.kind === 'member' && m.stepKey === 'resolve' && m.status === 'done'));
  // 每个成员在每个阶段只有一条 done 发言
  const done = st.messages.filter(m => m.kind === 'member' && m.status === 'done').map(m => `${m.memberId}@${m.stepKey}`);
  assert.equal(new Set(done).size, done.length, `有重复的发言：${done.join(', ')}`);
  for (const key of ['propose', 'critique:1', 'revise:1']) for (const id of ['a', 'b']) assert.ok(done.includes(`${id}@${key}`), `${id} 缺少 ${key}`);
  // 被中止的提案只重试一次，没有并行的第二个循环
  assert.equal(calls.filter(c => c.includes('背靠背')).length, 4);
});

test('审计#2：发给 HTTP 成员的请求体里，每个人的发言都带【名字 · 阶段】标签（Chat 和 Responses 两种协议）', async () => {
  const { fakeServer } = await import('./helpers.mjs');
  const { speak: realSpeak } = await import('../src/adapters/index.mjs');
  const srv = await fakeServer((req, body, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    const phase = JSON.stringify(body).match(/当前阶段：([^】]+)】/)?.[1] || '';
    const who = req.url.endsWith('/responses') ? '响应乙' : 'HTTP甲';
    // 回复开头故意模仿标签格式，检查会被去掉
    const text = `【${who} · ${phase}】\n${who}在「${phase}」的方案`;
    res.end(JSON.stringify(req.url.endsWith('/responses') ? { output_text: text } : { choices: [{ message: { content: text }, finish_reason: 'stop' }] }));
  });
  try {
    const members = new Map([
      ['h', { id: 'h', name: 'HTTP甲', adapter: 'openai-chat', baseUrl: srv.base, apiKey: 'sk-test-0000-aaaa', model: 'm', maxChars: 200, timeoutSec: 5 }],
      ['r', { id: 'r', name: '响应乙', adapter: 'openai-responses', baseUrl: srv.base, apiKey: 'sk-test-0000-aaaa', model: 'm', maxChars: 200, timeoutSec: 5 }],
      mk('f', '假丙'),
    ]);
    const engine = new Engine({ store: new Store(tmp()), members, speak: realSpeak, sandboxRoot: tmp() });
    const room = engine.createRoom({ topic: '起名', memberIds: ['h', 'r', 'f'], moderatorId: 'f' });
    engine.control(room.id, 'start');
    await waitDone(engine, room.id, 'done', 8000);
    const st = engine.get(room.id);
    assert.ok(st.messages.filter(m => m.kind === 'member' && m.status === 'done').every(m => !m.content.startsWith('【')), '回复开头的自我标签应被去掉');
    const crit = srv.reqs.filter(r => JSON.stringify(r.body).includes('当前阶段：第 2 阶段'));
    assert.equal(crit.length, 2);
    for (const r of crit) {
      const text = JSON.stringify(r.body);
      const selfName = r.url.endsWith('/responses') ? '响应乙' : 'HTTP甲';
      const other = selfName === '响应乙' ? 'HTTP甲' : '响应乙';
      assert.ok(text.includes(`【${other} · 第 1 阶段 · 背靠背提案】`), `${selfName} 收到的挑刺上下文里没有 ${other} 的标签`);
      assert.ok(text.includes('【假丙 · 第 1 阶段 · 背靠背提案】'));
      assert.ok(text.includes(`【你（${selfName} · 第 1 阶段 · 背靠背提案）之前的发言】`));
      assert.ok(text.includes('【议题卡（主控 假丙 整理）】'));
    }
    // 合并成一条 user 消息后标签仍在（Chat 协议）
    const chatCrit = crit.find(r => r.url.endsWith('/chat/completions'));
    const userMsgs = chatCrit.body.messages.filter(m => m.role === 'user');
    assert.ok(userMsgs.some(m => (m.content.match(/【/g) || []).length >= 3), '合并后的消息里应保留多个标签');
  } finally { await srv.close(); }
});

test('审计#3：58 份 35 万字的资料按预算截断，挑刺阶段各方方案、修订阶段的挑刺都保留，并标注"资料已截断"', async () => {
  const { buildContext, packMaterials } = await import('../src/engine/transcript.mjs');
  const members = new Map([mk('a', '甲'), mk('b', '乙'), mk('c', '丙')]);
  const materials = Array.from({ length: 58 }, (_, i) => ({ id: 'm' + i, name: `资料${i + 1}`, content: `【资料${i + 1}开头】` + '玩'.repeat(6030) }));
  const total = materials.reduce((n, x) => n + x.content.length, 0);
  assert.ok(total > 349000 && total < 352000);
  const room = { title: 't', topic: '游戏玩法', mode: 'brainstorm', memberIds: ['a', 'b', 'c'], moderatorId: 'a', rounds: 1, materials };
  const steps = buildSteps(1);
  const big = '方'.repeat(3000);
  const messages = [
    { id: 't', seq: 1, kind: 'member', memberId: 'a', stepKey: 'topic', content: '议题卡', status: 'done' },
    ...['a', 'b', 'c'].map((id, i) => ({ id: 'p' + id, seq: 2 + i, kind: 'member', memberId: id, stepKey: 'propose', content: `PROPOSAL-${id} ${big}`, status: 'done' })),
    ...['a', 'b', 'c'].map((id, i) => ({ id: 'c' + id, seq: 10 + i, kind: 'member', memberId: id, stepKey: 'critique:1', content: `CRITIQUE-${id} ${big}`, status: 'done' })),
  ];
  const size = ctx => ctx.transcript.reduce((n, e) => n + e.content.length, 0);
  // 挑刺阶段
  const crit = buildContext({ room, messages, steps, stepIndex: 2, phase: 'critique', member: members.get('b'), members });
  const ct = ctxText(crit);
  for (const id of ['a', 'b', 'c']) assert.ok(ct.includes(`PROPOSAL-${id}`), `挑刺阶段丢了 ${id} 的方案`);
  assert.ok(ct.includes('【资料已截断】资料库共 58 份、'));
  assert.ok(ct.includes('资料1开头') && !ct.includes('资料58开头'), '按顺序收录，后面的省略');
  assert.ok(size(crit) <= 60000 + 500, `上下文 ${size(crit)} 字，超过了总预算`);
  assert.ok(crit.materialsTruncated && crit.materialsTruncated.omitted > 40);
  // 修订阶段：各方方案和全部挑刺都在
  const rev = ctxText(buildContext({ room, messages, steps, stepIndex: 3, phase: 'revise', member: members.get('c'), members }));
  for (const id of ['a', 'b', 'c']) assert.ok(rev.includes(`PROPOSAL-${id}`) && rev.includes(`CRITIQUE-${id}`), `修订阶段丢了 ${id} 的内容`);
  // 预算可配置；没超预算时原样收录，不标注
  assert.equal(packMaterials(materials.slice(0, 2), 40000).truncated, null);
  const small = buildContext({ room, messages, steps, stepIndex: 2, phase: 'critique', member: members.get('b'), members, materialsBudget: 10000 });
  assert.equal(small.materialsTruncated.budget, 10000);
  // 引擎在发言上记下截断说明，供看板显示
  const engine = new Engine({ store: new Store(tmp()), members, speak: async () => ({ text: 'ok' }), sandboxRoot: tmp() });
  const r2 = engine.createRoom({ topic: 't', memberIds: ['a'], moderatorId: 'a' });
  engine.get(r2.id).room.materials = materials;
  engine.control(r2.id, 'start');
  await waitDone(engine, r2.id);
  const spoke = engine.get(r2.id).messages.filter(m => m.kind === 'member');
  assert.ok(spoke.every(m => /资料超出预算，已截断：资料库共 58 份/.test(m.contextNote)));
});

test('审计#4：不完整的发言标成"不完整"，后续阶段带着"（不完整）"标注使用，纪要里也注明', async () => {
  const members = new Map([mk('a', '甲'), mk('b', '乙')]);
  const calls = [];
  const speak = async ({ member, transcript }) => {
    const phase = transcript.at(-1).content.match(/当前阶段：([^】]+)】/)[1];
    calls.push({ member: member.id, phase, transcript });
    return { text: `${member.name}：${phase}`, incomplete: member.id === 'b' && phase.includes('背靠背') ? 'length' : null };
  };
  const engine = new Engine({ store: new Store(tmp()), members, speak, sandboxRoot: tmp() });
  const room = engine.createRoom({ topic: 't', memberIds: ['a', 'b'], moderatorId: 'a' });
  engine.control(room.id, 'start');
  await waitDone(engine, room.id);
  const st = engine.get(room.id);
  const p = st.messages.find(m => m.memberId === 'b' && m.stepKey === 'propose');
  assert.equal(p.status, 'done');
  assert.equal(p.incomplete, '达到长度上限，回复被截断');
  const crit = calls.find(c => c.member === 'a' && c.phase.includes('挑刺'));
  assert.ok(crit.transcript.some(e => e.name === '乙 · 第 1 阶段 · 背靠背提案（不完整）'));
  assert.match(engine.minutes(room.id), /\*\*乙\*\*（⚠ 不完整：达到长度上限，回复被截断）/);
});

test('审计#8：成员 ID 重复时去重，同一个人在同一阶段只被调用一次', async () => {
  const { engine, calls } = setup();
  const room = engine.createRoom({ topic: 't', memberIds: ['a', 'b', 'a', 'b', 'a'], moderatorId: 'a' });
  assert.deepEqual(room.memberIds, ['a', 'b']);
  engine.update(room.id, { memberIds: ['b', 'b', 'a'] });
  assert.deepEqual(engine.get(room.id).room.memberIds, ['b', 'a']);
  // 即使房间数据里已经有重复（例如旧数据），调用时也去重
  engine.get(room.id).room.memberIds = ['a', 'a', 'b'];
  engine.control(room.id, 'start');
  await waitDone(engine, room.id);
  const propose = calls.filter(c => c.phase.includes('背靠背')).map(c => c.member).sort();
  assert.deepEqual(propose, ['a', 'b']);
  // 群聊 @所有人 也不重复
  const chat = engine.createRoom({ topic: 't', mode: 'chat', memberIds: ['a', 'a', 'b'], moderatorId: 'a' });
  const before = calls.length;
  await engine.post(chat.id, { content: '@所有人 @甲 说说' });
  assert.deepEqual(calls.slice(before).map(c => c.member).sort(), ['a', 'b']);
});

test('审计#12：字数上限有宽松的硬限制（上限的 3 倍），超过就截断并标注', async () => {
  const members = new Map([mk('a', '甲', { maxChars: 100 }), mk('b', '乙', { maxChars: 100 })]);
  const speak = async ({ member }) => ({ text: member.id === 'a' ? '长'.repeat(1000) : '短'.repeat(250) });
  const engine = new Engine({ store: new Store(tmp()), members, speak, sandboxRoot: tmp() });
  const room = engine.createRoom({ topic: 't', mode: 'chat', memberIds: ['a', 'b'], moderatorId: 'a' });
  await engine.post(room.id, { content: '@所有人 说' });
  const msgs = engine.get(room.id).messages.filter(m => m.kind === 'member');
  const a = msgs.find(m => m.memberId === 'a');
  const b = msgs.find(m => m.memberId === 'b');
  assert.ok(a.content.startsWith('长'.repeat(300)) && !a.content.includes('长'.repeat(301)));
  assert.match(a.content, /后面 700 字已截断/);
  assert.match(a.incomplete, /超出字数上限（100 字）的 3 倍/);
  assert.equal(b.content, '短'.repeat(250), '没超过 3 倍的不截断');
  assert.equal(b.incomplete, undefined);
});
