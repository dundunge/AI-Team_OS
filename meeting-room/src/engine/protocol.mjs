// 会议引擎：按主控策略推进流程，并行调用成员，任何成员出错都只跳过它，不会卡住会议。
import { randomBytes } from 'node:crypto';
import { buildSteps, createModerator } from './moderator.mjs';
import { buildContext } from './transcript.mjs';
import { phaseTitle } from './prompts.mjs';
import { log, redactStreaming, redactMessageContent } from '../env.mjs';
import { join } from 'node:path';
import { teamKick } from './team-run.mjs';
import { boardLines } from './team.mjs';
import { playbookOf, isPlaybook, DEFAULT_PLAYBOOK } from './playbooks.mjs';
import { runWorker as defaultRunWorker } from '../bridges.mjs';

const now = () => new Date().toISOString();

export const HARD_CAP_FACTOR = 3;

// 回复不完整的原因（显示在看板和纪要里）
export function incompleteText(reason) {
  return {
    length: '达到长度上限，回复被截断',
    max_output_tokens: '达到输出长度上限，回复被截断',
    content_filter: '被内容过滤截断',
    stream_ended: '连接中途断开，没有收到结束信号',
  }[reason] || `回复没有正常结束（${reason}）`;
}

export function stripOwnLabel(text, name) {
  const m = String(text).match(/^\s*【([^】\n]{1,80})】[ \t]*\n?/);
  if (m && (m[1].startsWith(name) || m[1].startsWith('你（'))) return text.slice(m[0].length);
  return text;
}
const newId = (p) => `${p}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;

export class Engine {
  // members: Map<id, member>; speak: 适配器入口；emit(roomId, event, data)
  // workers: Map<id, 动手成员>（MCP 桥）；runWorker: 让动手成员跑一个任务；workspaceRoot: 各群工作目录的上一级
  constructor({ store, members, speak, emit = () => {}, sandboxRoot, maxContextChars, materialsBudget, resolveMember, workers = new Map(), runWorker = defaultRunWorker, workspaceRoot }) {
    Object.assign(this, { store, members, speak, emit, sandboxRoot, maxContextChars, materialsBudget, workers, runWorker });
    this.workspaceRoot = workspaceRoot || join(store.root, '..', '..', 'workspaces');
    // 成员 + 房间里的临时覆盖（模型、推理强度）→ 这次发言用的成员。默认只是把覆盖的模型叠加上去
    this.resolveMember = resolveMember || ((id, o) => { const m = this.members.get(id); return m && o ? { ...m, ...(o.model ? { model: o.model } : {}), ...(o.effort ? { effort: o.effort } : {}) } : m; });
    this.rooms = new Map(); // id -> { room, messages, rt }
    this.moderator = createModerator('protocol');
  }

  // ---------- 房间 ----------
  createRoom({ title, topic, mode = 'brainstorm', memberIds, moderatorId, rounds = 1, playbook, workerIds }) {
    // 去重：同一个成员出现两次会被重复调用、重复花额度
    const ids = [...new Set((memberIds || []).filter(id => this.members.has(id)))];
    const room = {
      id: newId('room'), title: (title || topic || '新会议').slice(0, 60), topic: topic || '',
      mode: mode === 'chat' ? 'chat' : mode === 'team' ? 'team' : 'brainstorm',
      memberIds: ids, moderatorId: this.members.has(moderatorId) ? moderatorId : (ids[0] || ''),
      rounds: Math.min(5, Math.max(1, rounds | 0 || 1)),
      materials: [], createdAt: now(),
      flow: { stepIndex: 0, status: 'idle' },
    };
    if (room.mode === 'team') {
      // 派活群：主持人（moderatorId）拆任务，派给动脑成员和动手成员（MCP 桥）
      if (room.moderatorId && !room.memberIds.includes(room.moderatorId)) room.memberIds.unshift(room.moderatorId);
      room.playbook = isPlaybook(playbook) ? playbook : DEFAULT_PLAYBOOK;
      room.workerIds = [...new Set((workerIds || []).filter(id => this.workers.get(id)?.available))];
      room.tasks = [];
      room.taskSeq = 0;
      room.workspace = join(this.workspaceRoot, room.id);
    }
    this.store.saveRoom(room);
    const st = { room, messages: [], seq: 0, rt: null };
    this.rooms.set(room.id, st);
    this.emit(room.id, 'room', room);
    return room;
  }

  get(id) {
    let st = this.rooms.get(id);
    if (!st) {
      const loaded = this.store.loadRoom(id);
      if (!loaded) return null;
      const { room, messages } = loaded;
      // 服务重启时正在进行的会议改为暂停，等用户点继续
      if (room.flow.status === 'running') room.flow.status = room.mode === 'team' ? 'idle' : 'paused';
      // 派活群：服务重启前没跑完的任务不会自己接着跑，标成取消，主持人下一轮能看到
      for (const t of room.tasks || []) {
        if (t.status === 'pending' || t.status === 'running') Object.assign(t, { status: 'cancelled', error: '服务重启时中断', endedAt: now() });
      }
      st = { room, messages, seq: messages.reduce((n, m) => Math.max(n, m.seq), 0), rt: null };
      this.rooms.set(id, st);
    }
    return st;
  }

  list() {
    return this.store.listRooms().map(r => this.rooms.get(r.id)?.room || r);
  }

  update(id, patch) {
    const st = this.get(id);
    if (!st) return null;
    const r = st.room;
    if (Array.isArray(patch.memberIds)) r.memberIds = [...new Set(patch.memberIds.filter(x => this.members.has(x)))];
    if (patch.moderatorId && this.members.has(patch.moderatorId)) r.moderatorId = patch.moderatorId;
    if (patch.rounds && r.flow.stepIndex <= 2) r.rounds = Math.min(5, Math.max(1, patch.rounds | 0));
    if (typeof patch.title === 'string' && patch.title.trim()) r.title = patch.title.trim().slice(0, 60);
    if (r.mode === 'team') {
      if (Array.isArray(patch.workerIds)) r.workerIds = [...new Set(patch.workerIds.filter(x => this.workers.get(x)?.available))];
      if (isPlaybook(patch.playbook)) r.playbook = patch.playbook;
    }
    // 本房间临时换模型和推理强度：{ 成员id: { model, effort } }，空值表示跟随成员设置
    if (patch.memberOverrides && typeof patch.memberOverrides === 'object') {
      r.memberOverrides ||= {};
      for (const [mid, o] of Object.entries(patch.memberOverrides)) {
        if (!this.members.has(mid)) continue;
        const next = { model: String(o?.model || '').trim().slice(0, 120), effort: String(o?.effort || '').trim().slice(0, 20) };
        if (!next.model && !next.effort) delete r.memberOverrides[mid];
        else r.memberOverrides[mid] = next;
      }
    }
    this.saveRoom(st);
    return r;
  }

  addMaterial(id, { name, content }) {
    const st = this.get(id);
    if (!st) return null;
    const m = { id: newId('mat'), name: String(name || '资料').slice(0, 80), content: String(content || '').slice(0, 200000), addedAt: now() };
    st.room.materials.push(m);
    this.saveRoom(st);
    this.addMessage(st, { kind: 'system', content: `添加了资料：${m.name}（${m.content.length} 字）`, status: 'done' });
    return m;
  }

  removeMaterial(id, mid) {
    const st = this.get(id);
    if (!st) return null;
    st.room.materials = st.room.materials.filter(m => m.id !== mid);
    this.saveRoom(st);
    return true;
  }

  // 成员被删除：从所有用到它的房间移出；如果它是主控，改由剩下的第一个成员担任
  removeMember(memberId, name) {
    const affected = [];
    for (const r of this.store.listRooms()) {
      const st = this.get(r.id);
      if (!st) continue;
      const room = st.room;
      if (!room.memberIds.includes(memberId) && room.moderatorId !== memberId) continue;
      room.memberIds = room.memberIds.filter(x => x !== memberId);
      let note = `成员 ${name} 已被删除，已移出本会议。`;
      if (room.moderatorId === memberId) {
        room.moderatorId = room.memberIds[0] || '';
        note += room.moderatorId ? `主控改由 ${this.members.get(room.moderatorId)?.name || room.moderatorId} 担任。` : '本会议现在没有主控，请在"成员"里拉人进来并指定主控。';
      }
      this.saveRoom(st);
      this.addMessage(st, { kind: 'system', content: note, status: 'done' });
      affected.push(room.id);
    }
    return affected;
  }

  saveRoom(st) {
    this.store.saveRoom(st.room);
    this.emit(st.room.id, 'room', st.room);
  }

  // ---------- 消息 ----------
  addMessage(st, partial, { persist = true } = {}) {
    const msg = { id: newId('msg'), seq: ++st.seq, ts: now(), name: '', content: '', ...partial };
    st.messages.push(msg);
    if (persist && msg.status !== 'thinking' && msg.status !== 'streaming') this.store.appendMessage(st.room.id, msg);
    this.emit(st.room.id, 'message', msg);
    return msg;
  }

  finalizeMessage(st, msg) {
    this.store.appendMessage(st.room.id, msg);
    this.emit(st.room.id, 'message', msg);
  }

  // 用户发言（或外部 Agent 以某个成员身份发言）
  async post(id, { content, memberId }) {
    const st = this.get(id);
    if (!st) return null;
    content = String(content || '').trim();
    if (!content) return null;
    if (memberId) {
      const m = this.members.get(memberId);
      if (!m) throw new Error('unknown member');
      return this.addMessage(st, { kind: 'member', memberId, name: m.name, source: 'external', content, status: 'done' });
    }
    const flow = st.room.flow;
    const msg = this.addMessage(st, {
      kind: 'user', name: '用户', content, status: 'done',
      interjection: st.room.mode === 'brainstorm' && flow.status !== 'idle',
    });
    if (st.room.mode === 'chat') this.chatReply(st, content);
    // 派活群：用户说话就叫主持人来看（主持人正在安排的话，它下一轮会看到这句话）
    else if (st.room.mode === 'team' && flow.status !== 'done') {
      if (!flow.started) { flow.started = true; this.saveRoom(st); }
      teamKick(this, st);
    }
    return msg;
  }

  parseMentions(st, content) {
    if (/@(所有人|all|everyone)(?![\w])/i.test(content)) return [...st.room.memberIds];
    const ids = [];
    for (const id of st.room.memberIds) {
      const m = this.members.get(id);
      if (!m) continue;
      if (content.includes('@' + m.name) || new RegExp('@' + id.replace(/[-]/g, '\\-') + '(?![\\w-])', 'i').test(content)) ids.push(id);
    }
    return ids;
  }

  // 自由群聊：@点名的人回复；@所有人则并行；没点名由主控回复
  async chatReply(st, content) {
    const ids = this.parseMentions(st, content);
    const targets = ids.length ? ids : [st.room.moderatorId].filter(Boolean);
    const rt = this.runtime(st);
    await Promise.all(targets.map(mid => this.speakOne(st, { memberId: mid, phase: 'chat', round: 1, step: null, signal: rt.ctl.signal })));
  }

  async summarize(id) {
    const st = this.get(id);
    if (!st) return null;
    const rt = this.runtime(st);
    return this.speakOne(st, { memberId: st.room.moderatorId, phase: 'summary', round: 1, step: null, signal: rt.ctl.signal });
  }

  runtime(st) {
    if (!st.rt || st.rt.ctl.signal.aborted) st.rt = { ...(st.rt || {}), ctl: new AbortController() };
    return st.rt;
  }

  // 让一个成员发言：占位"思考中" → 流式追加 → 完成 / 出错 / 中止
  // 派活群额外用到：title 消息上的阶段名；extra 附加到消息上的字段；context 自己组装上下文；
  // maxChars 这次发言的字数上限；onText 拿到回复后、截断前处理正文（取出派活代码块）
  async speakOne(st, { memberId, phase, round, step, signal, steps, stepIndex, title: givenTitle, extra, context, maxChars, onText }) {
    let member = this.resolveMember(memberId, st.room.memberOverrides?.[memberId]);
    if (member && maxChars) member = { ...member, maxChars };
    if (!member) {
      return this.addMessage(st, { kind: 'member', memberId, name: memberId, stepKey: step?.key, phase, status: 'error', error: `成员 ${memberId} 不存在` });
    }
    if (member.enabled === false) {
      return this.addMessage(st, { kind: 'member', memberId, name: member.name, stepKey: step?.key, phase, round, status: 'error', errorCode: 'disabled', error: `${member.name} 已停用，本次跳过（可以在"设置 → 模型"里重新启用）` });
    }
    const title = givenTitle || phaseTitle(phase, round, st.room.rounds);
    const msg = this.addMessage(st, {
      kind: 'member', memberId, name: member.name, stepKey: step?.key, phase, round,
      phaseTitle: title, status: 'thinking', moderator: memberId === st.room.moderatorId, ...(extra || {}),
    }, { persist: false });
    try {
      const others = st.messages.filter(m => m.id !== msg.id);
      const ctx = context ? context(others, member) : buildContext({
        room: st.room, messages: others,
        steps: steps || buildSteps(st.room.rounds), stepIndex: stepIndex ?? 0,
        phase, round, member, members: this.members, maxChars: this.maxContextChars, materialsBudget: this.materialsBudget,
      });
      if (ctx.materialsTruncated) {
        const t = ctx.materialsTruncated;
        msg.contextNote = `资料超出预算，已截断：资料库共 ${t.count} 份 ${t.total} 字，这次只带上了约 ${t.used} 字（${t.included} 份完整${t.partial ? ' + 1 份部分' : ''}，省略 ${t.omitted} 份）`;
        this.emit(st.room.id, 'message', msg);
      }
      const r = await this.speak({
        member, system: ctx.system, transcript: ctx.transcript, signal, sandboxRoot: this.sandboxRoot,
        onDelta: (d) => {
          msg.content += d;
          if (msg.status !== 'streaming') { msg.status = 'streaming'; this.emit(st.room.id, 'message', { ...msg, content: redactStreaming(msg.content) }); }
          // 发整段内容（打码后）而不是单个片段：key 被拆到多个片段里时，单独打码每个片段拦不住
          else this.emit(st.room.id, 'delta', { id: msg.id, content: redactStreaming(msg.content) });
        },
      });
      // 模型偶尔会模仿上下文格式，在回复开头写上自己的【名字 · 阶段】标签，去掉它
      msg.content = stripOwnLabel(r.text, member.name);
      onText?.(msg);
      msg.usage = r.usage;
      msg.status = 'done';
      if (member.model) msg.model = member.model;
      if (member.effortLevel) msg.effortLevel = member.effortLevel;
      if (r.incomplete) msg.incomplete = incompleteText(r.incomplete);
      // 字数上限的硬限制：放宽到上限的 3 倍，超过就截断并标注（不严格按上限裁，免得切掉正常的长一点的回复）
      const cap = HARD_CAP_FACTOR * (member.maxChars || 600);
      if (msg.content.length > cap) {
        const cut = msg.content.length - cap;
        msg.content = `${redactStreaming(msg.content.slice(0, cap))}\n\n……（超出字数上限 ${member.maxChars} 字的 ${HARD_CAP_FACTOR} 倍，后面 ${cut} 字已截断）`;
        msg.incomplete = msg.incomplete ? `${msg.incomplete}；超出字数上限，已截断` : `超出字数上限（${member.maxChars} 字）的 ${HARD_CAP_FACTOR} 倍，已截断`;
      }
    } catch (e) {
      msg.status = e?.code === 'aborted' ? 'aborted' : 'error';
      msg.error = e?.message || String(e);
      msg.errorCode = e?.code || 'internal';
      if (msg.status === 'error') log.warn(`[${st.room.id}] ${member.name}: ${msg.error}`);
    }
    if (msg.status === 'aborted' || msg.status === 'error' || msg.incomplete) msg.content = redactMessageContent(msg);
    msg.endedAt = now();
    this.finalizeMessage(st, msg);
    return msg;
  }

  // ---------- 流程控制 ----------
  control(id, action) {
    const st = this.get(id);
    if (!st) return null;
    const flow = st.room.flow;
    if (st.room.mode === 'team') return this.teamControl(st, action);
    const steps = buildSteps(st.room.rounds);
    switch (action) {
      case 'start':
      case 'resume':
        if (flow.status === 'done' || st.room.mode !== 'brainstorm') break;
        flow.status = 'running';
        this.saveRoom(st);
        this.loop(st);
        break;
      case 'pause':
        if (st.room.mode === 'chat') { st.rt?.ctl.abort(); break; }
        if (flow.status !== 'running') break;
        flow.status = 'paused';
        this.saveRoom(st);
        st.rt?.ctl.abort();
        break;
      case 'skip_to_resolution': {
        const idx = steps.findIndex(s => s.phase === 'resolve');
        if (flow.status === 'done' || flow.stepIndex >= idx) break;
        if (st.rt?.loop) { st.rt.jump = idx; st.rt.ctl.abort(); }
        else flow.stepIndex = idx;
        flow.status = 'running';
        this.saveRoom(st);
        this.loop(st);
        break;
      }
      case 'end':
        st.rt?.ctl.abort();
        this.finish(st);
        break;
      case 'summarize':
        this.summarize(id);
        break;
    }
    return st.room;
  }

  // 派活群的控制：开始 / 继续 = 叫主持人；暂停 = 停掉正在跑的主持人和任务；结束 = 停掉并出纪要
  teamControl(st, action) {
    const flow = st.room.flow;
    switch (action) {
      case 'start':
      case 'resume':
        if (flow.status === 'done') break;
        if (!flow.started) { flow.started = true; this.saveRoom(st); }
        teamKick(this, st);
        break;
      case 'pause':
        st.kickAgain = false;
        st.rt?.ctl.abort();
        break;
      case 'end':
        st.kickAgain = false;
        st.rt?.ctl.abort();
        this.finish(st);
        break;
    }
    return st.room;
  }

  workspaceOf(room) {
    return room.workspace || join(this.workspaceRoot, room.id);
  }

  finish(st) {
    st.room.flow.status = 'done';
    st.room.endedAt = now();
    this.saveRoom(st);
    try { this.store.writeMinutes(st.room.id, this.minutes(st.room.id)); } catch (e) { log.error(e); }
  }

  ensureDivider(st, step) {
    if (st.messages.some(m => m.kind === 'phase' && m.stepKey === step.key)) return;
    this.addMessage(st, { kind: 'phase', stepKey: step.key, phase: step.phase, content: phaseTitle(step.phase, step.round, st.room.rounds), status: 'done' });
  }

  // 主循环：同一房间同时只有一个循环
  loop(st) {
    const rt = this.runtime(st);
    if (rt.loop) return rt.loop;
    rt.loop = (async () => {
      let abortedExit = false;
      try {
        while (true) {
          const d = this.moderator.next({ room: st.room, messages: st.messages });
          if (d.action === 'wait_user') break;
          if (d.action === 'done') { this.finish(st); break; }
          const steps = buildSteps(st.room.rounds);
          const stepIndex = st.room.flow.stepIndex;
          const step = d.step;
          this.ensureDivider(st, step);
          const ids = d.action === 'summarize' ? [st.room.moderatorId] : d.memberIds;
          // 已经完成或出错的成员不再重复调用；被中止的成员在继续时重试
          const pending = [...new Set(ids)].filter(mid => !st.messages.some(m => m.kind === 'member' && m.stepKey === step.key && m.memberId === mid && (m.status === 'done' || m.status === 'error')));
          const signal = this.runtime(st).ctl.signal;
          await Promise.all(pending.map(mid => this.speakOne(st, { memberId: mid, phase: d.phase, round: d.round || 1, step, signal, steps, stepIndex })));
          const cur = st.rt;
          if (cur.jump != null) {
            st.room.flow.stepIndex = cur.jump;
            cur.jump = null;
            this.runtime(st);
            this.saveRoom(st);
            continue;
          }
          if (signal.aborted) { abortedExit = true; break; } // 暂停或结束
          st.room.flow.stepIndex = stepIndex + 1;
          this.saveRoom(st);
        }
      } catch (e) {
        log.error('engine loop', e);
        st.room.flow.status = 'paused';
        this.saveRoom(st);
      } finally {
        if (st.rt) st.rt.loop = null;
        // 暂停后马上"继续"：继续时这个循环还在等被中止的成员收尾，loop() 返回的是它本身；
        // 它因为旧的中止信号退出时，房间已经回到 running，所以由它再起一个新循环（此时 rt.loop 已清空，不会出现两个循环）
        if (abortedExit && st.room.flow.status === 'running') this.loop(st);
      }
    })();
    return rt.loop;
  }

  // ---------- 纪要 ----------
  minutes(id) {
    const st = this.get(id);
    if (!st) return '';
    const r = st.room;
    const name = mid => this.members.get(mid)?.name || mid;
    const lines = [
      `# 会议纪要：${r.title}`, '',
      `- 时间：${r.createdAt}${r.endedAt ? ' ～ ' + r.endedAt : ''}`,
      `- 模式：${r.mode === 'chat' ? '自由群聊' : r.mode === 'team' ? `主持人派活（剧本：${playbookOf(r).name}）` : '头脑风暴会'}`,
      `- ${r.mode === 'team' ? '主持人' : '主控'}：${name(r.moderatorId)}`,
      `- 成员：${r.memberIds.map(name).join('、')}`,
      ...(r.mode === 'team' && r.workerIds?.length ? [`- 动手成员：${r.workerIds.map(id => this.workers.get(id)?.name || id).join('、')}`] : []),
      '',
      `## ${r.mode === 'team' ? '目标' : '议题'}`, '', r.topic || '（无）', '',
    ];
    if (r.mode === 'team') {
      // 主持人最后一条没有派活的发言，就是它给用户的答复
      const answer = st.messages.findLast(m => m.kind === 'member' && m.phase === 'host' && m.status === 'done' && !m.dispatch?.length);
      if (answer) lines.push('## 主持人的答复', '', redactMessageContent(answer), '');
      if (r.tasks?.length) lines.push('## 任务板', '', ...boardLines(r.tasks).map(l => `- ${l}`), '');
      if (r.workerIds?.length) lines.push('## 工作目录', '', this.workspaceOf(r), '');
    }
    if (r.materials.length) lines.push('## 资料', '', ...r.materials.map(m => `- ${m.name}（${m.content.length} 字）`), '');
    const resolution = st.messages.find(m => m.kind === 'member' && m.stepKey === 'resolve' && m.status === 'done');
    if (resolution) lines.push('## 决议', '', ...(resolution.incomplete ? [`> ⚠ 决议不完整：${resolution.incomplete}`, ''] : []), redactMessageContent(resolution), '');
    lines.push('## 全部发言', '');
    for (const m of st.messages) {
      if (m.kind === 'phase') lines.push(`### ${m.content}`, '');
      else if (m.kind === 'user') lines.push(`**用户${m.interjection ? '（插话）' : ''}**：${m.content}`, '');
      else if (m.kind === 'member') {
        if (m.status === 'done') {
          lines.push(`**${m.name}**${m.taskId ? `（${m.phaseTitle}）` : ''}${m.source === 'external' ? '（外部）' : ''}${m.incomplete ? `（⚠ 不完整：${m.incomplete}）` : ''}：`, '', redactMessageContent(m), '');
          if (m.dispatch?.length) lines.push(...m.dispatch.map(d => `- 派活 ${d.id} → ${d.ownerName}：${d.title}`), '');
          if (m.artifacts?.length) lines.push(`产物：${m.artifacts.join('、')}`, '');
        }
        else if (m.status === 'error') lines.push(`**${m.name}**：⚠️ ${m.error}`, '');
      }
    }
    return lines.join('\n');
  }
}
