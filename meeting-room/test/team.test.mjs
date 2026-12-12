// 派活群（mode: 'team'）：主持人拆任务 → 派给动脑成员和动手成员（MCP 桥）→ 看结果 → 再安排
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, existsSync, readFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Engine } from '../src/engine/protocol.mjs';
import { parseDispatch, teamRoster, TEAM_LIMITS, workerBrief } from '../src/engine/team.mjs';
import { PLAYBOOKS } from '../src/engine/playbooks.mjs';
import { loadWorkers, runWorker, snapshotDir, changedFiles, FAKE_WORKER, fakeRunWorker } from '../src/bridges.mjs';
import { Store } from '../src/store.mjs';
import { SpeakError } from '../src/adapters/errors.mjs';
import { createApp } from '../server.mjs';
import { tmp } from './helpers.mjs';

const mk = (id, name, extra = {}) => [id, { id, name, adapter: 'fake', maxChars: 200, timeoutSec: 5, persona: `${name}的人设`, ...extra }];
const block = tasks => `\n\n\`\`\`dispatch\n${JSON.stringify(tasks)}\n\`\`\``;
const ctxText = c => c.transcript.map(t => `${t.name}: ${t.content}`).join('\n');
const WORKER = { id: 'w-code', name: '动手·甲桥', role: 'code', lock: 'write', does: '写代码', available: true };
const PAINTER = { id: 'w-img', name: '画图·乙桥', role: 'image', does: '画图', available: true };
const WORKER2 = { id: 'w-code2', name: '动手·丙桥', role: 'code', lock: 'write', does: '写代码', available: true };

// host(turn, call) 返回主持人第 turn 次回合的回复；其他成员回复固定格式
function setup({ host, fail = [], delay = 0, work, workers = [WORKER, PAINTER, WORKER2] } = {}) {
  const members = new Map([mk('h', '主持甲'), mk('b', '乙'), mk('c', '丙')]);
  const calls = [];
  let hostTurn = 0;
  const speak = async ({ member, system, transcript, signal }) => {
    const last = transcript.at(-1).content;
    const call = { member: member.id, system, transcript, last, isHost: last.startsWith('【主持人回合】') };
    calls.push(call);
    if (delay) await new Promise((res, rej) => {
      const t = setTimeout(res, delay);
      signal?.addEventListener('abort', () => { clearTimeout(t); rej(new SpeakError('aborted', '已中止')); }, { once: true });
    });
    if (call.isHost) return { text: await host(++hostTurn, call) };
    if (fail.includes(member.id)) throw new SpeakError('http_5xx', `${member.name} 调用失败（HTTP 500）`);
    const tid = (last.match(/【任务 (t\d+)/) || [])[1];
    return { text: `${member.name}完成了 ${tid}：RESULT-${member.id}-${tid}` };
  };
  const works = [];
  const runWorker = async (opts) => {
    works.push({ worker: opts.worker.id, task: opts.task.id, brief: opts.brief, cwd: opts.cwd, start: Date.now() });
    const mine = works.at(-1);
    opts.onProgress?.({ jobId: `job-${opts.task.id}`, note: '运行中' });
    const r = work ? await work(opts) : { text: `桥完成了 ${opts.task.id}` };
    mine.end = Date.now();
    return { jobId: `job-${opts.task.id}`, state: 'done', ...r };
  };
  const store = new Store(tmp());
  const events = [];
  const engine = new Engine({
    store, members, speak, emit: (id, ev, d) => events.push([ev, d]), sandboxRoot: tmp(),
    workers: new Map(workers.map(w => [w.id, w])), runWorker, workspaceRoot: tmp(),
  });
  const create = (extra = {}) => engine.createRoom({ topic: '做个小游戏', mode: 'team', memberIds: ['h', 'b', 'c'], moderatorId: 'h', workerIds: workers.map(w => w.id), ...extra });
  return { engine, calls, works, store, events, members, create };
}

const idle = async (engine, id, ms = 5000) => {
  const t0 = Date.now();
  // 先让循环有机会启动，再等它回到空闲
  await new Promise(r => setTimeout(r, 15));
  while (engine.get(id).rt?.loop || engine.get(id).room.flow.status === 'running') {
    if (Date.now() - t0 > ms) throw new Error('等待主持人循环结束超时');
    await new Promise(r => setTimeout(r, 10));
  }
};

// ---------- 派活代码块 ----------
const ROSTER = [{ id: 'b', name: '乙', kind: 'member' }, { id: 'w-code', name: '动手·甲桥', kind: 'worker', role: 'code' }];

test('派活解析：取出代码块、编号、依赖，正文里不留代码块', () => {
  const r = parseDispatch(`这一轮先出点子。${block([{ to: '乙', title: '出点子', task: '给 3 个点子' }, { to: '动手·甲桥', task: '按点子做原型，放在 index.html', after: ['t5', 't9'] }])}`, { roster: ROSTER, nextSeq: 5, knownIds: ['t1'] });
  assert.equal(r.error, undefined);
  assert.equal(r.text, '这一轮先出点子。');
  assert.deepEqual(r.tasks.map(t => [t.id, t.owner, t.ownerKind, t.after]), [['t5', 'b', 'member', []], ['t6', 'w-code', 'worker', ['t5']]]);
  assert.equal(r.tasks[1].title, '按点子做原型，放在 index.html'.slice(0, 20));
  assert.match(r.warnings[0], /t9/);
});

test('派活解析：没有代码块就是不派活；写错的情况给主持人一条能照着改的错误', () => {
  assert.deepEqual(parseDispatch('要先问你：做哪个？', { roster: ROSTER }), { text: '要先问你：做哪个？', tasks: [] });
  assert.match(parseDispatch(`x${block([{ to: '丁', task: '做事' }])}`, { roster: ROSTER }).error, /名单里没有这个成员.*乙、动手·甲桥/);
  assert.match(parseDispatch('x\n```dispatch\n[{"to": "乙", }]\n```', { roster: ROSTER }).error, /不是合法的 JSON/);
  assert.match(parseDispatch('x\n```dispatch\n[{"to": "乙", "task": "半截', { roster: ROSTER }).error, /没有写完/);
  assert.match(parseDispatch(`x${block([{ to: '乙', task: '  ' }])}`, { roster: ROSTER }).error, /没有写任务说明/);
  assert.match(parseDispatch(`x${block(Array.from({ length: TEAM_LIMITS.batch + 1 }, () => ({ to: '乙', task: '做' })))}`, { roster: ROSTER }).error, /一批最多/);
  assert.match(parseDispatch(`x${block([{ to: '乙', task: 'a' }, { to: '乙', task: 'b' }])}`, { roster: ROSTER, room: 1 }).error, /最多还能派 1 个/);
  // 名字只差分隔符、且只有一个候选时认得出来
  assert.equal(parseDispatch(`x${block([{ to: '@动手 甲桥', task: '做' }])}`, { roster: ROSTER }).tasks[0].owner, 'w-code');
  // 真实模型（GPT）把名单里的整行当成名字抄过来："乙｜动脑"、"- 动手·甲桥｜动手（写代码）：……"
  assert.equal(parseDispatch(`x${block([{ to: '乙｜动脑', task: '做' }])}`, { roster: ROSTER }).tasks[0].owner, 'b');
  assert.equal(parseDispatch(`x${block([{ to: '- 动手·甲桥｜动手（写代码）：写代码', task: '做' }])}`, { roster: ROSTER }).tasks[0].owner, 'w-code');
  assert.equal(parseDispatch(`x${block([{ to: '动手 甲桥 | 动手', task: '做' }])}`, { roster: ROSTER }).tasks[0].owner, 'w-code');
  assert.match(parseDispatch(`x${block([{ to: '丁｜动脑', task: '做' }])}`, { roster: ROSTER }).error, /名单里没有这个成员/);
});

test('名单：不含主持人自己和停用的成员；动手成员只算本群启用且可用的', () => {
  const members = new Map([mk('h', '主持甲'), mk('b', '乙'), mk('c', '丙', { enabled: false })]);
  const workers = new Map([[WORKER.id, WORKER], ['w-off', { ...PAINTER, id: 'w-off', available: false }]]);
  const r = teamRoster({ memberIds: ['h', 'b', 'c'], moderatorId: 'h', workerIds: ['w-code', 'w-off', 'w-none'] }, members, workers);
  assert.deepEqual(r.map(x => x.id), ['b', 'w-code']);
});

// ---------- 主持人循环 ----------
test('完整一轮：主持人派活 → 成员并行完成 → 主持人看到结果后收尾', async () => {
  const { engine, calls, create } = setup({
    host: async (turn) => (turn === 1
      ? `先各出点子。${block([{ to: '乙', title: '乙出点子', task: '给 3 个点子' }, { to: '丙', title: '丙出点子', task: '给 3 个点子' }])}`
      : '汇总：两边的点子都看了，结论是做第一个。'),
  });
  const room = create({ playbook: 'jam' });
  assert.equal(room.playbook, 'jam');
  assert.equal(room.flow.status, 'idle');
  engine.control(room.id, 'start');
  await idle(engine, room.id);
  const st = engine.get(room.id);
  assert.deepEqual(st.room.tasks.map(t => [t.id, t.owner, t.status]), [['t1', 'b', 'done'], ['t2', 'c', 'done']]);
  assert.equal(st.room.flow.status, 'idle');
  assert.equal(st.room.flow.started, true);
  // 主持人的消息：正文不含代码块，派活清单单独存
  const hostMsgs = st.messages.filter(m => m.phase === 'host');
  assert.equal(hostMsgs.length, 2);
  assert.equal(hostMsgs[0].content, '先各出点子。');
  assert.deepEqual(hostMsgs[0].dispatch.map(d => d.id), ['t1', 't2']);
  assert.equal(hostMsgs[1].dispatch, undefined);
  // 主持人的提示词：名单、剧本、派活格式
  const h1 = calls.find(c => c.isHost);
  assert.match(h1.system, /- 乙｜动脑/);
  assert.match(h1.system, /- 动手·甲桥｜动手（写代码）/);
  assert.match(h1.system, /本群的剧本：Game Jam 即兴/);
  assert.match(h1.system, /```dispatch/);
  assert.ok(!/- 主持甲｜/.test(h1.system), '主持人不在自己的派活名单里');
  assert.match(h1.last, /下一个任务编号：t1/);
  // 成员拿到的是任务，不是主持人的提示词
  const taskCall = calls.find(c => c.member === 'b');
  assert.match(taskCall.last, /【任务 t1：乙出点子】[\s\S]*给 3 个点子/);
  assert.match(taskCall.system, /你是 乙.*群的成员/);
  assert.match(ctxText(taskCall), /主持甲 · 主持人: 先各出点子。[\s\S]*t1 → 乙「乙出点子」/);
  // 第二个主持人回合能看到两个任务的结果和任务板
  const h2 = calls.filter(c => c.isHost)[1];
  assert.match(ctxText(h2), /RESULT-b-t1/);
  assert.match(ctxText(h2), /RESULT-c-t2/);
  assert.match(h2.last, /t1 \[完成\] 乙：乙出点子/);
  assert.match(h2.last, /下一个任务编号：t3/);
  // 纪要：答复、任务板、派活记录
  const md = engine.minutes(room.id);
  assert.match(md, /模式：主持人派活（剧本：Game Jam 即兴）/);
  assert.match(md, /## 主持人的答复\n\n汇总：两边的点子都看了/);
  assert.match(md, /- t1 \[完成\] 乙：乙出点子/);
  assert.match(md, /派活 t2 → 丙：丙出点子/);
});

test('依赖和动手成员：after 的任务等前置完成；任务书里带前置结果；改文件的成员不同时开工', async () => {
  const { engine, works, create } = setup({
    host: async (turn) => (turn === 1
      ? `开工。${block([
        { to: '乙', title: '写规格', task: '写原型规格' },
        { to: '动手·甲桥', title: '做原型', task: '按规格做 index.html', after: ['t1'] },
        { to: '动手·丙桥', title: '做音效页', task: '做 sound.html' },
        { to: '画图·乙桥', title: '主角图', task: '一只像素风的猫，透明背景' },
      ])}`
      : '做完了，原型在工作目录的 index.html。'),
    work: async ({ task, cwd }) => {
      await new Promise(r => setTimeout(r, 60));
      writeFileSync(join(cwd, `${task.id}.txt`), 'x');
      return { text: `桥完成了 ${task.id}` };
    },
  });
  const room = create();
  engine.control(room.id, 'start');
  await idle(engine, room.id);
  const st = engine.get(room.id);
  assert.deepEqual(st.room.tasks.map(t => t.status), ['done', 'done', 'done', 'done']);
  const byTask = Object.fromEntries(works.map(w => [w.task, w]));
  // t2 的任务书：群的目标、任务说明、t1 的结果、工作目录
  assert.match(byTask.t2.brief, /## 群的目标\n做个小游戏/);
  assert.match(byTask.t2.brief, /按规格做 index.html/);
  assert.match(byTask.t2.brief, /### t1（乙）：写规格\n乙完成了 t1：RESULT-b-t1/);
  assert.ok(byTask.t2.brief.includes(byTask.t2.cwd));
  assert.equal(byTask.t2.cwd, st.room.workspace);
  // 画图成员拿到的只有画面描述
  assert.equal(byTask.t4.brief, '一只像素风的猫，透明背景');
  // 两个会改文件的成员没有重叠；画图的不受这个限制
  const [x, y] = [byTask.t2, byTask.t3].sort((a, b) => a.start - b.start);
  assert.ok(y.start >= x.end, '两个写代码的成员不该同时开工');
  assert.ok(byTask.t4.start < byTask.t3.end + 1000);
  // 动手成员的消息带产物和任务编号
  const wm = st.messages.find(m => m.taskId === 't2');
  assert.equal(wm.worker, true);
  assert.equal(wm.jobId, 'job-t2');
  assert.ok(wm.artifacts.includes('t2.txt'));
  assert.equal(wm.progress, undefined);
});

test('失败：成员出错不卡住流程，依赖它的任务标成取消，主持人下一轮看得到', async () => {
  const { engine, calls, create } = setup({
    fail: ['b'],
    host: async (turn) => (turn === 1
      ? `开工。${block([{ to: '乙', title: '写规格', task: '写' }, { to: '丙', title: '审规格', task: '审', after: ['t1'] }, { to: '丙', title: '起名', task: '起名' }])}`
      : '乙那边出错了，先停一下，要不要换人？'),
  });
  const room = create();
  engine.control(room.id, 'start');
  await idle(engine, room.id);
  const st = engine.get(room.id);
  assert.deepEqual(st.room.tasks.map(t => t.status), ['failed', 'cancelled', 'done']);
  assert.match(st.room.tasks[1].error, /前置任务 t1 没有完成/);
  const h2 = calls.filter(c => c.isHost)[1];
  assert.match(ctxText(h2), /任务 t1（乙：写规格）没有完成：乙 调用失败/);
  assert.match(h2.last, /t2 \[取消\] 丙：审规格/);
});

test('派活写错：给主持人一次改正的机会；连错两次就停下来等用户', async () => {
  const fixed = setup({
    host: async (turn) => (turn === 1 ? `开工。${block([{ to: '不存在', task: '做' }])}` : turn === 2 ? `重发。${block([{ to: '乙', task: '做' }])}` : '好了。'),
  });
  const r1 = fixed.create();
  fixed.engine.control(r1.id, 'start');
  await idle(fixed.engine, r1.id);
  assert.deepEqual(fixed.engine.get(r1.id).room.tasks.map(t => t.status), ['done']);
  const retry = fixed.calls.filter(c => c.isHost)[1];
  assert.match(ctxText(retry), /系统: 派活没成功：第 1 个任务派给了"不存在"/);

  const broken = setup({ host: async () => `开工。${block([{ to: '不存在', task: '做' }])}` });
  const r2 = broken.create();
  broken.engine.control(r2.id, 'start');
  await idle(broken.engine, r2.id);
  assert.equal(broken.calls.filter(c => c.isHost).length, 2);
  assert.equal(broken.engine.get(r2.id).room.tasks.length, 0);
  assert.equal(broken.engine.get(r2.id).room.flow.status, 'idle');
});

test('派活写错后主持人只说"重新派"却没带代码块：提醒一次；再不带就停下来等用户', async () => {
  // 真实模型（GPT）出现过：被告知派活失败后回了一句"现在重新进行第 1 轮……（等待成员分析结果）"，没有代码块
  const fixed = setup({
    host: async (turn) => (turn === 1 ? `开工。${block([{ to: '不存在', task: '做' }])}` : turn === 2 ? '现在重新派。（等待成员结果。）' : turn === 3 ? `补上。${block([{ to: '乙', task: '做' }])}` : '好了。'),
  });
  const r1 = fixed.create();
  fixed.engine.control(r1.id, 'start');
  await idle(fixed.engine, r1.id);
  assert.deepEqual(fixed.engine.get(r1.id).room.tasks.map(t => t.status), ['done']);
  const hosts = fixed.calls.filter(c => c.isHost);
  assert.equal(hosts.length, 4);
  assert.match(ctxText(hosts[1]), /上一条里的代码块已经作废：要重新派，请在下一条回复的最后附上完整的 dispatch 代码块/);
  assert.match(ctxText(hosts[2]), /系统: 上一轮派活没成功，这一条回复里又没有 dispatch 代码块/);

  const silent = setup({ host: async (turn) => (turn === 1 ? `开工。${block([{ to: '不存在', task: '做' }])}` : '现在重新派。') });
  const r2 = silent.create();
  silent.engine.control(r2.id, 'start');
  await idle(silent.engine, r2.id);
  assert.equal(silent.calls.filter(c => c.isHost).length, 3, '只提醒一次，不会一直叫主持人');
  assert.equal(silent.engine.get(r2.id).room.tasks.length, 0);
  assert.equal(silent.engine.get(r2.id).room.flow.status, 'idle');

  // 主持人平时不带代码块（问用户、写最终答复）不受影响：只叫一次
  const plain = setup({ host: async () => '先问一句：你想做哪个平台？' });
  const r3 = plain.create();
  plain.engine.control(r3.id, 'start');
  await idle(plain.engine, r3.id);
  assert.equal(plain.calls.filter(c => c.isHost).length, 1);
  assert.equal(plain.engine.get(r3.id).messages.filter(m => m.kind === 'system').length, 0);
});

test('派活代码块不算字数：正文很短、代码块很长时任务不会被截掉', async () => {
  const long = '把规格写清楚。'.repeat(1200); // 远超主持人字数上限的 3 倍
  const { engine, create } = setup({ host: async (turn) => (turn === 1 ? `开工。${block([{ to: '乙', title: '长任务', task: long }])}` : '好了。') });
  const room = create();
  engine.control(room.id, 'start');
  await idle(engine, room.id);
  const st = engine.get(room.id);
  assert.equal(st.room.tasks[0].detail, long);
  assert.equal(st.messages.find(m => m.phase === 'host').incomplete, undefined);
});

test('主持人最多连续安排 8 轮，到了就停下来等用户', async () => {
  const { engine, calls, create } = setup({ host: async () => `再来一轮。${block([{ to: '乙', task: '做' }])}` });
  const room = create();
  engine.control(room.id, 'start');
  await idle(engine, room.id, 10000);
  const st = engine.get(room.id);
  assert.equal(calls.filter(c => c.isHost).length, TEAM_LIMITS.hostTurns);
  assert.equal(st.room.tasks.length, TEAM_LIMITS.hostTurns);
  assert.match(st.messages.at(-1).content, /已经连续安排了 8 轮/);
  assert.equal(st.room.flow.status, 'idle');
});

test('用户说话就叫主持人：没开始的群发一句话就开工；等待时再说话，主持人能看到', async () => {
  const { engine, calls, create } = setup({ host: async (turn) => (turn === 1 ? '想做哪个方向？A 还是 B？' : `好，做 A。${block([{ to: '乙', task: '做 A' }])}`) });
  const room = create();
  await engine.post(room.id, { content: '开始吧' });
  await idle(engine, room.id);
  assert.equal(calls.filter(c => c.isHost).length, 1);
  assert.equal(engine.get(room.id).room.tasks.length, 0);
  await engine.post(room.id, { content: '做 A' });
  await idle(engine, room.id);
  const hostCalls = calls.filter(c => c.isHost);
  assert.ok(hostCalls.length >= 2);
  assert.match(ctxText(hostCalls[1]), /用户: 做 A/);
  assert.equal(engine.get(room.id).room.tasks[0].status, 'done');
});

test('停止：正在跑的任务被中止并标成取消，群回到等用户发话；结束后不再响应', async () => {
  const { engine, calls, create } = setup({
    delay: 30,
    host: async (turn) => (turn === 1 ? `开工。${block([{ to: '乙', task: '做' }, { to: '动手·甲桥', task: '写', after: ['t1'] }])}` : '收到。'),
  });
  const room = create();
  engine.control(room.id, 'start');
  // 等第一个任务开始
  for (let i = 0; i < 200 && !engine.get(room.id).room.tasks.some(t => t.status === 'running'); i++) await new Promise(r => setTimeout(r, 5));
  engine.control(room.id, 'pause');
  await idle(engine, room.id);
  const st = engine.get(room.id);
  assert.deepEqual(st.room.tasks.map(t => t.status), ['cancelled', 'cancelled']);
  assert.equal(st.room.flow.status, 'idle');
  const before = calls.filter(c => c.isHost).length;
  engine.control(room.id, 'end');
  assert.equal(st.room.flow.status, 'done');
  await engine.post(room.id, { content: '还在吗' });
  await new Promise(r => setTimeout(r, 60));
  assert.equal(calls.filter(c => c.isHost).length, before);
});

test('服务重启：没跑完的任务标成取消，群回到空闲', () => {
  const { engine, store, members, create } = setup({ host: async () => '好。' });
  const room = create();
  const st = engine.get(room.id);
  st.room.tasks.push({ id: 't1', title: 'x', owner: 'b', ownerName: '乙', ownerKind: 'member', after: [], status: 'running' });
  st.room.flow.status = 'running';
  store.saveRoom(st.room);
  const again = new Engine({ store, members, speak: async () => ({ text: '' }), sandboxRoot: tmp(), workspaceRoot: tmp() });
  const loaded = again.get(room.id);
  assert.equal(loaded.room.flow.status, 'idle');
  assert.equal(loaded.room.tasks[0].status, 'cancelled');
  assert.match(loaded.room.tasks[0].error, /服务重启/);
});

test('剧本：每种都有名字、说明和给主持人的步骤；话题分析和 Game Jam 都在', () => {
  assert.deepEqual(Object.keys(PLAYBOOKS), ['general', 'analysis', 'jam']);
  for (const p of Object.values(PLAYBOOKS)) assert.ok(p.name && p.blurb && p.guide.length >= 3 && p.topicPlaceholder);
});

test('只读审查成员的任务书写明只读；资料会带上', () => {
  const room = { topic: '目标', tasks: [], materials: [{ name: '规格', content: '规格正文' }] };
  const t = { id: 't3', title: '审一遍', detail: '找 bug', after: [] };
  const b = workerBrief({ room, task: t, worker: { role: 'review' }, messages: [], cwd: '/tmp/ws' });
  assert.match(b, /你只读不改/);
  assert.match(b, /## 资料\n### 规格\n规格正文/);
});

// ---------- MCP 桥客户端 ----------
// 假的桥服务：和 mcp-jobs 一样的行为（_start 返回 job_id 并写 status.json，_wait 没完成就说 Not finished，_cancel 改状态）
function fakeBridge(dir, { waits = 1, endState = 'done', isError = false } = {}) {
  const file = join(dir, 'fake-bridge.mjs');
  writeFileSync(file, `
import { mkdirSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
const root = process.env.AI_JOBS_DIR;
const record = join(${JSON.stringify(dir)}, 'calls.jsonl');
let left = ${waits};
const st = (id, state) => { mkdirSync(join(root, id), { recursive: true }); writeFileSync(join(root, id, 'status.json'), JSON.stringify({ id, state, progress: { note: 'step 1', outputLines: 3 } })); };
const reply = (id, text, isError = false) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) } }) + '\\n');
let buf = '';
process.stdin.on('data', c => {
  buf += c;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
    if (m.method === 'initialize') { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\\n'); continue; }
    if (m.method !== 'tools/call') continue;
    const { name, arguments: a } = m.params;
    appendFileSync(record, JSON.stringify({ name, a, roots: process.env.AI_BRIDGE_ROOTS || '', extra: process.env.FAKE_EXTRA || '' }) + '\\n');
    if (name === 'fake_start') { st('fake-1', 'running'); reply(m.id, 'job_id: fake-1\\nstate: queued\\n\\nNext: fake_wait'); }
    else if (name === 'fake_wait') {
      if (left-- > 0) { setTimeout(() => reply(m.id, 'job_id: fake-1\\nstate: running\\n\\nNot finished after waiting 1 s.'), 30); }
      else { st('fake-1', ${JSON.stringify(endState)}); reply(m.id, '做完了：写了 index.html\\n\\n[fake-mcp] job_id: fake-1; ${endState}', ${isError}); }
    } else if (name === 'fake_cancel') { st('fake-1', 'cancelled'); reply(m.id, 'cancelled'); }
  }
});
`);
  return {
    worker: { id: 'w-fakebridge', name: '动手·假桥', prefix: 'fake', role: 'code', available: true, args: (task, cwd) => ({ task, cwd }), server: { command: process.execPath, args: [file], env: { AI_BRIDGE_ROOTS: '1', FAKE_EXTRA: 'yes' } } },
    calls: () => (existsSync(join(dir, 'calls.jsonl')) ? readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []),
  };
}

test('桥客户端：start → 反复 wait → 拿到结果；任务目录在工作目录的 tmp/ai-jobs，不带 AI_BRIDGE_ROOTS', async () => {
  const dir = tmp(); const cwd = tmp();
  const fb = fakeBridge(dir, { waits: 2 });
  const notes = [];
  const r = await runWorker({ worker: fb.worker, brief: '做个原型', task: { id: 't1' }, cwd, onProgress: p => notes.push(p), pollSec: 1 });
  assert.deepEqual(r, { text: '做完了：写了 index.html', jobId: 'fake-1', state: 'done' });
  const calls = fb.calls();
  assert.deepEqual(calls.map(c => c.name), ['fake_start', 'fake_wait', 'fake_wait', 'fake_wait']);
  assert.deepEqual(calls[0].a, { task: '做个原型', cwd });
  assert.equal(calls[0].roots, '', '明确给了任务目录，就不该再让桥去问项目目录');
  assert.equal(calls[0].extra, 'yes', '登记文件里的其他环境变量要带上');
  assert.ok(existsSync(join(cwd, 'tmp', 'ai-jobs', 'fake-1', 'status.json')));
  assert.equal(notes[0].jobId, 'fake-1');
  assert.ok(notes.some(n => /运行中 · step 1 · 已输出 3 行/.test(n.note)));
});

test('桥客户端：任务失败时抛出带任务编号的错误；中止时把桥那边的任务也取消', async () => {
  const d1 = tmp();
  const failed = fakeBridge(d1, { waits: 0, endState: 'failed', isError: true });
  await assert.rejects(runWorker({ worker: failed.worker, brief: 'x', task: { id: 't1' }, cwd: tmp(), pollSec: 1 }), e => e.code === 'worker_failed' && /以 failed 结束（fake-1）/.test(e.message) && e.jobId === 'fake-1');

  const d2 = tmp();
  const slow = fakeBridge(d2, { waits: 1000 });
  const ctl = new AbortController();
  const p = runWorker({ worker: slow.worker, brief: 'x', task: { id: 't1' }, cwd: tmp(), signal: ctl.signal, pollSec: 1, onProgress: () => ctl.abort() });
  await assert.rejects(p, e => e.code === 'aborted');
  assert.ok(slow.calls().some(c => c.name === 'fake_cancel' && c.a.job_id === 'fake-1'));
});

test('桥客户端：桥的进程起不来时给出错误，不会一直挂着', async () => {
  const worker = { id: 'w', name: '动手·坏桥', prefix: 'x', role: 'code', args: t => ({ task: t }), server: { command: process.execPath, args: ['-e', 'process.exit(3)'] } };
  await assert.rejects(runWorker({ worker, brief: 'x', task: { id: 't1' }, cwd: tmp() }), e => e.code === 'worker_failed' && /退出/.test(e.message));
  await assert.rejects(runWorker({ worker: { name: '没登记', reason: '登记文件里没有这个桥' }, brief: 'x', cwd: tmp() }), e => e.code === 'bad_config');
});

test('登记文件：标出哪些桥能用，用不了的写明原因', () => {
  const dir = tmp();
  const script = join(dir, 'server.mjs');
  writeFileSync(script, '');
  const cfg = join(dir, 'global-mcp.json');
  writeFileSync(cfg, JSON.stringify({ mcpServers: { codex: { command: process.execPath, args: [script], env: { A: '1' } }, grok: { command: '/no/such/node', args: [script] } } }));
  const ws = loadWorkers({ configFile: cfg, extra: [FAKE_WORKER] });
  assert.equal(ws.get('w-codex').available, true);
  assert.equal(ws.get('w-codex').server.env.A, '1');
  assert.match(ws.get('w-grok').reason, /找不到 \/no\/such\/node/);
  assert.match(ws.get('w-dsh').reason, /没有 dsh 这个桥/);
  assert.equal(ws.get('w-fake').available, true);
  assert.match(loadWorkers({ configFile: join(dir, 'none.json') }).get('w-codex').reason, /找不到桥的登记文件/);
});

test('产物：只列出新增或改动的文件，跳过 tmp 和隐藏文件', async () => {
  const cwd = tmp();
  writeFileSync(join(cwd, 'old.txt'), 'a');
  const before = snapshotDir(cwd);
  mkdirSync(join(cwd, 'tmp', 'ai-jobs'), { recursive: true });
  writeFileSync(join(cwd, 'tmp', 'ai-jobs', 'log'), 'x');
  writeFileSync(join(cwd, '.hidden'), 'x');
  await fakeRunWorker({ task: { id: 't7' }, cwd });
  assert.deepEqual(changedFiles(before, snapshotDir(cwd)), ['art/t7.png', 'index.html']);
});

// ---------- HTTP 接口 ----------
async function startApp() {
  const dir = tmp();
  const membersFile = join(dir, 'members.json');
  writeFileSync(membersFile, JSON.stringify({ members: [] }));
  const opened = [];
  const app = createApp({
    rootDir: process.cwd(), env: { PATH: process.env.PATH, MEETING_FAKE_MEMBERS: '1' }, membersFile, dataDir: join(dir, 'data'),
    bridgesConfig: join(dir, 'no-bridges.json'), workspaceRoot: join(dir, 'workspaces'), opener: t => opened.push(t),
  });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const json = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  return { app, base, json, opened, dir, close: () => { app.server.closeAllConnections(); app.server.close(); } };
}

test('接口：/api/team 列出动手成员和剧本；建派活群、跑完、图片和打开工作目录', async () => {
  const { app, base, json, opened, dir, close } = await startApp();
  try {
    const team = (await json('GET', '/api/team')).body;
    assert.deepEqual(team.playbooks.map(p => p.id), ['general', 'analysis', 'jam']);
    assert.ok(team.playbooks.every(p => !('guide' in p)));
    assert.equal(team.workers.find(w => w.id === 'w-fake').available, true);
    assert.equal(team.workers.find(w => w.id === 'w-codex').available, false);
    assert.ok(team.workers.every(w => !('server' in w)));

    const made = await json('POST', '/api/rooms', { topic: '主题：只有一个按钮', mode: 'team', playbook: 'jam', memberIds: ['fake-a', 'fake-b'], moderatorId: 'fake-a', workerIds: ['w-fake', 'w-codex', 'nope'] });
    assert.equal(made.status, 201);
    const room = made.body.room;
    assert.equal(room.mode, 'team');
    assert.deepEqual(room.workerIds, ['w-fake'], '用不了的和不存在的动手成员不进群');
    assert.equal(room.workspace, join(dir, 'workspaces', room.id));
    // 还没人干过活：工作目录不存在
    assert.equal((await json('POST', `/api/rooms/${room.id}/open`, {})).status, 404);

    await json('POST', `/api/rooms/${room.id}/control`, { action: 'start' });
    await idle(app.engine, room.id, 15000);
    const view = (await json('GET', `/api/rooms/${room.id}`)).body;
    assert.deepEqual(view.room.tasks.map(t => [t.ownerName, t.status]), [['假成员乙', 'done'], ['动手·假成员', 'done']]);
    const wm = view.messages.find(m => m.worker);
    assert.deepEqual(wm.artifacts, ['art/t2.png', 'index.html']);

    // 图片能取到，类型和防嗅探头都对
    const img = await fetch(`${base}/api/rooms/${room.id}/files/art/t2.png`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
    // 不是图片的、跳出工作目录的、经符号链接跳出去的，都拿不到
    assert.equal((await fetch(`${base}/api/rooms/${room.id}/files/index.html`)).status, 404);
    assert.equal((await fetch(`${base}/api/rooms/${room.id}/files/..%2F..%2Fdata%2Fsecrets.json`)).status, 404);
    writeFileSync(join(dir, 'outside.png'), 'x');
    symlinkSync(join(dir, 'outside.png'), join(room.workspace, 'link.png'));
    assert.equal((await fetch(`${base}/api/rooms/${room.id}/files/link.png`)).status, 404);

    // 打开：只认工作目录本身和里面的 .html
    assert.equal((await json('POST', `/api/rooms/${room.id}/open`, {})).status, 200);
    assert.equal((await json('POST', `/api/rooms/${room.id}/open`, { path: 'index.html' })).status, 200);
    assert.equal((await json('POST', `/api/rooms/${room.id}/open`, { path: 'art/t2.png' })).status, 400);
    assert.equal((await json('POST', `/api/rooms/${room.id}/open`, { path: '../x.html' })).status, 404);
    assert.equal(opened.length, 2);
    assert.ok(opened[1].endsWith('index.html'));

    // 中途把动手成员移出群
    const patched = await json('PATCH', `/api/rooms/${room.id}`, { workerIds: [] });
    assert.deepEqual(patched.body.room.workerIds, []);
    // 头脑风暴会没有工作目录
    const bs = (await json('POST', '/api/rooms', { topic: 'x', memberIds: ['fake-a'] })).body.room;
    assert.equal(bs.mode, 'brainstorm');
    assert.equal(bs.workerIds, undefined);
    assert.equal((await json('POST', `/api/rooms/${bs.id}/open`, {})).status, 400);
  } finally { close(); }
});
