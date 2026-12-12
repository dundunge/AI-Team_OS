// 派活群的运行部分：主持人回合 → 解析派活 → 按依赖并行跑任务 → 结果回到群里 → 主持人再看，直到主持人不再派活。
import { mkdirSync } from 'node:fs';
import { TEAM_LIMITS, teamRoster, parseDispatch, buildHostContext, buildTaskContext, workerBrief, isTerminal } from './team.mjs';
import { snapshotDir, changedFiles } from '../bridges.mjs';
import { SpeakError } from '../adapters/errors.mjs';
import { log } from '../env.mjs';

const now = () => new Date().toISOString();
const WORKER_TEXT_CAP = 20000;

// 启动（或接着跑）主持人循环。同一个群同时只有一个循环
export function teamKick(eng, st) {
  if (st.room.flow.status === 'done') return null;
  if (st.rt?.loop) {
    // 循环正在因为"停止"收尾：等它退出后再起一个新的
    if (st.rt.ctl.signal.aborted) st.kickAgain = true;
    return st.rt.loop;
  }
  const rt = eng.runtime(st);
  rt.loop = teamLoop(eng, st, rt.ctl.signal)
    .catch(e => { log.error('team loop', e); })
    .finally(() => {
      if (st.rt) st.rt.loop = null;
      if (st.room.flow.status !== 'done') { st.room.flow.status = 'idle'; eng.saveRoom(st); }
      if (st.kickAgain) { st.kickAgain = false; teamKick(eng, st); }
    });
  return rt.loop;
}

const note = (eng, st, content) => eng.addMessage(st, { kind: 'system', forHost: true, content, status: 'done' });

async function teamLoop(eng, st, signal) {
  const room = st.room;
  room.flow.status = 'running';
  room.tasks ||= [];
  eng.saveRoom(st);
  let turn = 0;
  let failed = false; // 上一轮派活没成功，这一轮是改正的机会
  let nudged = false; // 已经提醒过一次"说要重派却没带代码块"
  while (!signal.aborted) {
    turn++;
    if (turn > TEAM_LIMITS.hostTurns) {
      note(eng, st, `主持人已经连续安排了 ${TEAM_LIMITS.hostTurns} 轮，先停在这里。你发一句话（例如"继续"）它就接着安排。`);
      break;
    }
    const host = eng.resolveMember(room.moderatorId, room.memberOverrides?.[room.moderatorId]);
    if (!host) { note(eng, st, '这个群没有主持人：请在"成员"里指定一位。'); break; }
    const seenSeq = st.seq; // 这之后的用户发言，主持人这一轮还没看到
    let parsed = { tasks: [] };
    const msg = await eng.speakOne(st, {
      memberId: room.moderatorId, phase: 'host', round: turn, step: null, signal, title: '主持人',
      maxChars: Math.max(host.maxChars || 600, TEAM_LIMITS.hostChars),
      context: (messages, member) => buildHostContext({ room, messages, host: member, members: eng.members, workers: eng.workers, turn, maxChars: eng.maxContextChars, materialsBudget: eng.materialsBudget }),
      // 先把派活代码块取出来，再做字数截断：代码块不算字数，也不能被截掉半截
      onText: m => {
        const left = TEAM_LIMITS.tasks - room.tasks.length;
        parsed = parseDispatch(m.content, { roster: teamRoster(room, eng.members, eng.workers), nextSeq: (room.taskSeq || 0) + 1, knownIds: room.tasks.map(t => t.id), room: left });
        m.content = parsed.text;
        if (parsed.tasks.length) m.dispatch = parsed.tasks.map(({ id, title, owner, ownerName, ownerKind, after }) => ({ id, title, owner, ownerName, ownerKind, after }));
      },
    });
    if (msg.status !== 'done') break; // 出错或被停止
    if (parsed.error) {
      // 连错两次就停下来等用户
      note(eng, st, `派活没成功：${parsed.error}${failed ? '已经连续两次没派成功，先停在这里；你发一句话，主持人会再试。' : '上一条里的代码块已经作废：要重新派，请在下一条回复的最后附上完整的 dispatch 代码块。'}`);
      if (failed) break;
      failed = true;
      continue;
    }
    if (parsed.warnings?.length) note(eng, st, `派活时有几处被忽略：${parsed.warnings.join('；')}`);
    if (!parsed.tasks.length) {
      // 上一轮派活没成功，这一轮又没带代码块（真实模型会只说一句"重新派"就完了）：提醒一次，免得它以为任务已经派出去
      if (failed && !nudged) {
        nudged = true;
        note(eng, st, '上一轮派活没成功，这一条回复里又没有 dispatch 代码块，所以还是没有任务派出去。要派活，请在回复的最后附上完整的 dispatch 代码块；决定不派活，就直接把话对用户说清楚。');
        continue;
      }
      // 主持人这一轮没派活：等用户。它写回复期间用户又说了话，就再让它看一眼
      if (st.messages.some(m => m.kind === 'user' && m.seq > seenSeq)) { turn = 0; failed = false; nudged = false; continue; }
      break;
    }
    failed = false;
    nudged = false;
    for (const t of parsed.tasks) room.tasks.push({ ...t, status: 'pending', batch: msg.id, createdAt: now() });
    room.taskSeq = (room.taskSeq || 0) + parsed.tasks.length;
    eng.saveRoom(st);
    await runBatch(eng, st, parsed.tasks.map(t => t.id), signal);
  }
}

function setTask(eng, st, t, patch) {
  Object.assign(t, patch);
  if (isTerminal(t.status) && !t.endedAt) t.endedAt = now();
  eng.saveRoom(st);
}

// 跑一批任务：前置任务都结束了才开工；会改文件的动手成员一次只跑一个
async function runBatch(eng, st, ids, signal) {
  const room = st.room;
  const batch = () => room.tasks.filter(t => ids.includes(t.id));
  const running = new Map();
  const locks = new Set();
  for (;;) {
    let changed = false;
    if (!signal.aborted) {
      for (const t of batch()) {
        if (t.status !== 'pending' || running.has(t.id)) continue;
        const deps = (t.after || []).map(id => room.tasks.find(x => x.id === id)).filter(Boolean);
        const bad = deps.find(d => d.status === 'failed' || d.status === 'cancelled');
        if (bad) { setTask(eng, st, t, { status: 'cancelled', error: `前置任务 ${bad.id} 没有完成，这个任务没有开始` }); changed = true; continue; }
        if (deps.some(d => !isTerminal(d.status))) continue;
        const lock = t.ownerKind === 'worker' ? (eng.workers.get(t.owner)?.lock || '') : '';
        if (lock && locks.has(lock)) continue;
        if (lock) locks.add(lock);
        changed = true;
        running.set(t.id, runTask(eng, st, t, signal).finally(() => { running.delete(t.id); if (lock) locks.delete(lock); }));
      }
    }
    if (signal.aborted) {
      await Promise.all(running.values());
      for (const t of batch()) if (t.status === 'pending') setTask(eng, st, t, { status: 'cancelled', error: '会议被停止，这个任务没有开始' });
      return;
    }
    if (!running.size) {
      const stuck = batch().filter(t => t.status === 'pending');
      if (!stuck.length) return;
      if (changed) continue;
      for (const t of stuck) setTask(eng, st, t, { status: 'cancelled', error: '前置任务一直没有结束，这个任务没有开始' });
      return;
    }
    await Promise.race(running.values());
  }
}

async function runTask(eng, st, t, signal) {
  setTask(eng, st, t, { status: 'running', startedAt: now() });
  let msg;
  try {
    if (t.ownerKind === 'worker') msg = await workOne(eng, st, t, signal);
    else {
      msg = await eng.speakOne(st, {
        memberId: t.owner, phase: 'task', round: 1, step: null, signal,
        title: `任务 ${t.id}「${t.title}」`, extra: { taskId: t.id },
        context: (messages, member) => buildTaskContext({ room: st.room, messages, member, members: eng.members, workers: eng.workers, task: t, maxChars: eng.maxContextChars, materialsBudget: eng.materialsBudget }),
      });
    }
  } catch (e) {
    log.error(`task ${t.id}`, e);
    setTask(eng, st, t, { status: 'failed', error: e?.message || String(e) });
    return;
  }
  setTask(eng, st, t, {
    messageId: msg.id,
    status: msg.status === 'done' ? 'done' : msg.status === 'aborted' ? 'cancelled' : 'failed',
    ...(msg.status === 'done' ? {} : { error: msg.error || (msg.status === 'aborted' ? '被停止' : '出错') }),
  });
}

// 动手成员：通过 MCP 桥在本群的工作目录里干活
async function workOne(eng, st, t, signal) {
  const room = st.room;
  const worker = eng.workers.get(t.owner);
  const msg = eng.addMessage(st, {
    kind: 'member', memberId: t.owner, name: worker?.name || t.ownerName, worker: true, taskId: t.id,
    phase: 'task', phaseTitle: `任务 ${t.id}「${t.title}」`, status: 'thinking',
  }, { persist: false });
  try {
    if (!worker?.available) throw new SpeakError('bad_config', `${t.ownerName} 现在用不了：${worker?.reason || '没有登记对应的桥'}`);
    const cwd = eng.workspaceOf(room);
    mkdirSync(cwd, { recursive: true });
    const before = snapshotDir(cwd);
    const brief = workerBrief({ room, task: t, worker, messages: st.messages, cwd });
    const r = await eng.runWorker({
      worker, brief, task: t, cwd, signal,
      onProgress: p => {
        if (p.jobId) msg.jobId = p.jobId;
        msg.progress = p.note || '';
        eng.emit(room.id, 'message', msg);
      },
    });
    const text = String(r.text || '').trim() || '（没有文字回复）';
    msg.content = text.length > WORKER_TEXT_CAP ? `${text.slice(0, WORKER_TEXT_CAP)}\n\n……（后面还有 ${text.length - WORKER_TEXT_CAP} 字，完整内容在工作目录的 tmp/ai-jobs/${r.jobId || ''} 里）` : text;
    if (r.jobId) msg.jobId = r.jobId;
    msg.artifacts = changedFiles(before, snapshotDir(cwd)).slice(0, 200);
    msg.status = 'done';
  } catch (e) {
    msg.status = e?.code === 'aborted' ? 'aborted' : 'error';
    msg.error = e?.message || String(e);
    msg.errorCode = e?.code || 'internal';
    if (e?.jobId) msg.jobId = e.jobId;
    if (msg.status === 'error') log.warn(`[${room.id}] ${msg.name}: ${msg.error}`);
  }
  delete msg.progress;
  msg.endedAt = now();
  eng.finalizeMessage(st, msg);
  return msg;
}
