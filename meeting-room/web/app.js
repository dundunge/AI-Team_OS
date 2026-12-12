// AI 会议室看板：频道列表 + 消息流 + 详情/成员/资料库。实时更新走 SSE，刷新后从服务端完整恢复。
import { renderMarkdown, escapeHtml as esc } from './markdown.js';
import { initSettings, openSettings, refreshSettings } from './settings.js';
import { initMemberEditor, openMemberEditor } from './member-editor.js';
import { createRoomSwitcher } from './room-switch.js';
import { restoreAfterFailure } from './composer.js';
import { patchRoom } from './room-patch.js';

const $ = s => document.querySelector(s);
const state = { members: [], providers: [], catalog: [], subscriptions: [], rooms: [], room: null, messages: new Map(), es: null, tab: 'details', tests: {}, limits: { materialsBudget: 40000 }, team: { workers: [], playbooks: [] } };

const PHASE_LIST = rounds => {
  const s = [['topic', '第 0 阶段 · 议题卡'], ['propose', '第 1 阶段 · 背靠背提案']];
  for (let r = 1; r <= rounds; r++) {
    const suf = rounds > 1 ? `（第 ${r} 轮）` : '';
    s.push([`critique:${r}`, `第 2 阶段 · 交叉挑刺${suf}`], [`revise:${r}`, `第 3 阶段 · 修订${suf}`]);
  }
  s.push(['resolve', '第 4 阶段 · 决议']);
  return s;
};
const STATUS_TEXT = { idle: '未开始', running: '进行中', paused: '已暂停', done: '已结束' };
// 派活群（mode: 'team'）：主持人拆任务，派给动脑成员和动手成员（MCP 桥）
const isTeam = r => r?.mode === 'team';
const teamStatus = r => (r.flow.status === 'running' ? '主持人在安排' : r.flow.status === 'done' ? '已结束' : r.flow.started ? '等你发话' : '未开始');
const TASK_TEXT = { pending: '等待', running: '进行中', done: '完成', failed: '失败', cancelled: '取消' };
const workerById = id => state.team.workers.find(w => w.id === id);
const playbookById = id => state.team.playbooks.find(p => p.id === id) || state.team.playbooks[0];
const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i;
const fileUrl = (roomId, rel) => `/api/rooms/${encodeURIComponent(roomId)}/files/${rel.split('/').map(encodeURIComponent).join('/')}`;

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error(data?.error || res.statusText);
  return data;
}

const memberById = id => state.members.find(m => m.id === id);
const initial = name => (name || '?').trim().slice(0, 1).toUpperCase();
const fmtTime = iso => { try { return new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }); } catch { return ''; } };
const safeColor = c => (/^#[0-9a-fA-F]{3,8}$/.test(c || '') ? c : '#888888');

// ---------- 频道 ----------
async function loadRooms() {
  state.rooms = (await api('/api/rooms')).rooms;
  renderChannels();
}

function renderChannels() {
  const el = $('#channels');
  el.innerHTML = state.rooms.map(r => `
    <button class="channel ${state.room?.id === r.id ? 'active' : ''}" data-id="${esc(r.id)}" title="${esc(r.topic)}">
      <span class="hash">#</span><span class="name">${esc(r.title)}</span>
      <span class="dot ${esc(r.flow?.status || 'idle')}"></span>
    </button>`).join('') || '<div class="side-foot">还没有会议</div>';
}

$('#channels').addEventListener('click', e => {
  const b = e.target.closest('.channel');
  if (b) { location.hash = b.dataset.id; $('#app').classList.remove('side-open'); }
});

window.addEventListener('hashchange', () => openRoom(location.hash.slice(1)));

const switcher = createRoomSwitcher({
  fetchRoom: id => api(`/api/rooms/${encodeURIComponent(id)}`),
  openStream: (id, handler) => {
    const es = new EventSource(`/api/rooms/${encodeURIComponent(id)}/events`);
    for (const type of ['snapshot', 'room', 'message', 'delta']) es.addEventListener(type, e => handler(type, JSON.parse(e.data)));
    return { close: () => es.close() };
  },
  onSnapshot: data => {
    if (!data) { state.room = null; state.messages.clear(); renderAll(); return; }
    applySnapshot(data);
  },
  onEvent: (type, d) => {
    if (type === 'room') { state.room = d; upsertRoomInList(d); renderRoomChrome(); refreshDispatches(); }
    else if (type === 'message') { state.messages.set(d.id, d); renderMessage(d); renderRoomChrome(); }
    else if (type === 'delta') {
      // 服务端发来的是打码后的整段内容
      const m = state.messages.get(d.id);
      if (m) { m.content = d.content; m.status = 'streaming'; renderMessage(m); }
    }
  },
});

async function openRoom(id) {
  try { await switcher.open(id || null); }
  catch (e) { console.error('打开房间失败', e); location.hash = ''; }
}

function upsertRoomInList(r) {
  const i = state.rooms.findIndex(x => x.id === r.id);
  if (i >= 0) state.rooms[i] = r; else state.rooms.unshift(r);
  renderChannels();
}

function applySnapshot({ room, messages, limits }) {
  state.room = room;
  if (limits) state.limits = limits;
  state.messages = new Map(messages.map(m => [m.id, m]));
  upsertRoomInList(room);
  renderAll();
}

// ---------- 消息流 ----------
function renderAll() {
  const box = $('#messages');
  box.innerHTML = '';
  if (!state.room) box.appendChild(emptyNode());
  const sorted = [...state.messages.values()].sort((a, b) => a.seq - b.seq);
  for (const m of sorted) renderMessage(m, false);
  scrollBottom();
  renderRoomChrome();
  renderChannels();
}

const emptyTpl = document.getElementById('emptyState').cloneNode(true);
function emptyNode() { const n = emptyTpl.cloneNode(true); n.hidden = false; n.querySelector('#emptyNew').onclick = openNewDialog; return n; }

function messageHtml(m) {
  if (m.kind === 'phase') return `<div class="divider">${esc(m.content)}</div>`;
  if (m.kind === 'system') return `<div class="sysline">${esc(m.content)}</div>`;
  const isUser = m.kind === 'user';
  const mem = memberById(m.memberId) || (m.worker ? workerById(m.memberId) : null);
  const name = isUser ? '你' : (mem?.name || m.name);
  const color = safeColor(mem?.color);
  const team = isTeam(state.room);
  const tags = [];
  if (isUser && m.interjection) tags.push('<span class="msg-tag">用户插话</span>');
  if (m.moderator) tags.push(`<span class="msg-tag mod">${team ? '主持人' : '主控'}</span>`);
  if (m.worker) tags.push('<span class="msg-tag work">动手</span>');
  if (m.source === 'external') tags.push('<span class="msg-tag">外部 Agent</span>');
  if (m.phaseTitle && m.phase !== 'chat' && m.phase !== 'host') tags.push(`<span class="msg-tag">${esc(m.phaseTitle.replace(/^第 \d 阶段 · /, ''))}</span>`);
  if (m.incomplete && m.status === 'done') tags.push('<span class="msg-tag bad">不完整</span>');
  if (m.contextNote) tags.push(`<span class="msg-tag warn" title="${esc(m.contextNote)}">⚠ 资料超出预算，已截断</span>`);
  let body;
  if (m.status === 'thinking') body = `<div class="bubble thinking">${m.worker ? `干活中${m.progress ? `（${esc(m.progress)}）` : ''}` : '思考中'}<span class="dots"><span>.</span><span>.</span><span>.</span></span>${m.jobId ? `<br><small>桥的任务编号：${esc(m.jobId)}</small>` : ''}</div>`;
  else if (m.status === 'streaming') body = `<div class="bubble caret">${renderMarkdown(m.content)}</div>`;
  else if (m.status === 'error') body = `<div class="bubble error">⚠️ ${esc(m.error || '出错了')}<br><small>${team ? (m.taskId ? '这个任务没有完成，主持人下一轮会看到。' : '主持人这一轮没有完成，发一句话可以让它重来。') : '已跳过该成员，会议继续。'}</small></div>`;
  else if (m.status === 'aborted') body = `<div class="bubble aborted">⏸ ${esc(m.error || '已中止')}${m.content ? '<br>' + renderMarkdown(m.content) : ''}</div>`;
  else if (m.incomplete) body = `<div class="bubble incomplete">${renderMarkdown(m.content)}<div class="incomplete-note">⚠ 回复不完整：${esc(m.incomplete)}。后续阶段会带着"（不完整）"标注使用这段内容。</div></div>`;
  else body = `<div class="bubble">${renderMarkdown(m.content)}</div>`;
  if (m.dispatch?.length) body += dispatchHtml(m);
  if (m.artifacts?.length && state.room) body += artifactsHtml(m);
  const avatar = isUser
    ? '<div class="avatar user">你</div>'
    : `<div class="avatar" style="background:${color}">${esc(initial(name))}</div>`;
  return `<div class="msg ${isUser ? 'user' : ''}">${avatar}<div>
    <div class="msg-head"><span class="msg-name">${esc(name)}</span>${tags.join('')}<span class="msg-time">${esc(fmtTime(m.ts))}</span></div>
    ${body}</div></div>`;
}

// 主持人这一条派出去的任务，带上任务板里的当前状态
function dispatchHtml(m) {
  const tasks = state.room?.tasks || [];
  return `<div class="dispatch">${m.dispatch.map(d => {
    const t = tasks.find(x => x.id === d.id);
    const st = t?.status || 'pending';
    return `<div class="dispatch-row"><span class="task-id">${esc(d.id)}</span><span class="task-to">→ ${esc(d.ownerName)}</span><span class="task-title" title="${esc(t?.detail || '')}">${esc(d.title)}${d.after?.length ? `<small>（等 ${esc(d.after.join('、'))}）</small>` : ''}</span><span class="pill task-${esc(st)}">${esc(TASK_TEXT[st] || st)}</span></div>`;
  }).join('')}</div>`;
}

// 动手成员在工作目录里新增或改动的文件：图片直接显示，.html 可以用浏览器打开，其余只列路径
function artifactsHtml(m) {
  const rid = state.room.id;
  const imgs = m.artifacts.filter(f => IMAGE_RE.test(f)).slice(0, 12);
  const rest = m.artifacts.filter(f => !IMAGE_RE.test(f));
  return `<div class="artifacts">
    ${imgs.length ? `<div class="art-imgs">${imgs.map(f => `<a href="${esc(fileUrl(rid, f))}" target="_blank" rel="noopener" title="${esc(f)}"><img loading="lazy" src="${esc(fileUrl(rid, f))}" alt="${esc(f)}"></a>`).join('')}</div>` : ''}
    ${rest.length ? `<div class="art-files">${rest.slice(0, 40).map(f => `<span class="art-file"><code>${esc(f)}</code>${/\.html?$/i.test(f) ? `<button class="btn small" data-open-file="${esc(f)}">打开</button>` : ''}</span>`).join('')}${rest.length > 40 ? `<span class="art-file">……还有 ${rest.length - 40} 个</span>` : ''}</div>` : ''}
  </div>`;
}

// 任务状态变了：把带派活清单的主持人消息重画一遍
function refreshDispatches() {
  for (const m of state.messages.values()) if (m.dispatch?.length) renderMessage(m, false);
}

function renderMessage(m, scroll = true) {
  const box = $('#messages');
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  let el = box.querySelector(`[data-mid="${CSS.escape(m.id)}"]`);
  const html = messageHtml(m);
  if (!el) {
    el = document.createElement('div');
    el.dataset.mid = m.id;
    el.dataset.seq = m.seq;
    // 按 seq 插入
    const after = [...box.children].find(c => Number(c.dataset.seq) > m.seq);
    box.insertBefore(el, after || null);
  }
  el.innerHTML = html;
  if (scroll && near) scrollBottom();
}

function scrollBottom() {
  const box = $('#messages');
  box.scrollTop = box.scrollHeight;
}

// ---------- 顶栏 / 阶段 / 右栏 ----------
function currentStep(room) {
  const steps = PHASE_LIST(room.rounds);
  return steps[Math.min(room.flow.stepIndex, steps.length - 1)];
}

function renderRoomChrome() {
  const r = state.room;
  $('#roomTitle').textContent = r ? r.title : '选择或新建一个会议';
  const badge = $('#flowBadge');
  badge.className = 'flow-badge ' + (r?.flow.status || '');
  badge.textContent = r ? (r.mode === 'chat' ? '自由群聊' : isTeam(r) ? teamStatus(r) : STATUS_TEXT[r.flow.status]) : '';
  const input = $('#input');
  input.disabled = !r; $('#sendBtn').disabled = !r;
  const pl = $('#phaseLine');
  if (!r) pl.textContent = '';
  else if (r.mode === 'chat') pl.innerHTML = '自由群聊 · 用 <b>@成员</b> 点名，<b>@所有人</b> 让大家并行回复，不点名由主控回复';
  else if (isTeam(r)) {
    pl.innerHTML = r.flow.status === 'done' ? '已结束 · 可以在"详情"导出纪要'
      : r.flow.status === 'running' ? '主持人正在安排 · 你现在说的话，它下一轮会看到；要马上打断就在"详情"点 <b>停止</b>'
      : r.flow.started ? '等你发话 · 回答主持人的问题，或者提新的要求' : '还没开始 · 发一句话，或者在"详情"点 <b>开始</b>，主持人就按目标开工';
  }
  else if (r.flow.status === 'idle') pl.innerHTML = '尚未开始 · 在右侧"详情"点 <b>开始</b>；现在发言会作为补充说明';
  else if (r.flow.status === 'done') pl.innerHTML = '会议已结束 · 可以在"详情"导出纪要';
  else pl.innerHTML = `当前阶段：<b>${esc(currentStep(r)[1])}</b> · ${STATUS_TEXT[r.flow.status]} · 你的发言会作为"用户插话"进入下一阶段`;
  renderPanel();
}

function renderPanel() {
  renderDetails(); renderMembers(); renderLibrary();
}

// 资料总量超过预算时的提示（议题卡旁和资料库里都显示）
function materialsWarning(r) {
  const total = (r.materials || []).reduce((n, x) => n + x.content.length, 0);
  const budget = state.limits.materialsBudget;
  if (total <= budget) return '';
  return `<div class="warn-box">⚠ 资料超出预算，已截断：资料库共 ${r.materials.length} 份 ${total.toLocaleString()} 字，每次发言最多只带上 ${budget.toLocaleString()} 字（按顺序，后面的会被省略）。可以删掉不需要的资料，或者把要点整理成一份短资料。</div>`;
}

function renderDetails() {
  const el = $('#tab-details');
  const r = state.room;
  if (!r) { el.innerHTML = '<div class="card"><div class="body">先选择或新建一个会议。</div></div>'; return; }
  const msgs = [...state.messages.values()];
  const card = msgs.find(m => m.kind === 'member' && m.stepKey === 'topic' && m.status === 'done');
  const steps = PHASE_LIST(r.rounds);
  const busy = msgs.some(m => m.status === 'thinking' || m.status === 'streaming');
  const s = r.flow.status;
  if (isTeam(r)) { el.innerHTML = teamDetailsHtml(r, busy); return; }
  const stepsHtml = steps.map(([key, label], i) => {
    const cls = s === 'done' || i < r.flow.stepIndex ? 'done' : (i === r.flow.stepIndex && s !== 'idle' ? 'cur' : '');
    const mark = cls === 'done' ? '✓' : cls === 'cur' ? (s === 'running' ? '▶' : '❚❚') : '○';
    return `<li class="${cls}"><span class="mark">${mark}</span>${esc(label)}</li>`;
  }).join('');
  const controls = r.mode === 'chat'
    ? `<button class="btn" data-act="summarize" ${busy ? 'disabled' : ''}>让主控总结</button>
       <button class="btn" data-act="pause" ${busy ? '' : 'disabled'}>停止当前回复</button>`
    : `<button class="btn primary" data-act="start" ${s === 'idle' ? '' : 'disabled'}>开始</button>
       <button class="btn" data-act="pause" ${s === 'running' ? '' : 'disabled'}>暂停</button>
       <button class="btn" data-act="resume" ${s === 'paused' ? '' : 'disabled'}>继续</button>
       <button class="btn" data-act="skip_to_resolution" ${s === 'done' || r.flow.stepIndex >= steps.length - 1 ? 'disabled' : ''}>跳到决议</button>
       <button class="btn danger" data-act="end" ${s === 'done' ? 'disabled' : ''}>结束</button>`;
  el.innerHTML = `
    <div class="card"><h4>议题</h4><div class="body">${esc(r.topic)}</div></div>
    ${materialsWarning(r)}
    ${r.mode === 'brainstorm' ? `<div class="card"><h4>议题卡</h4><div class="body bubble">${card ? renderMarkdown(card.content) : '<span style="color:var(--text-dim)">开始后由主控整理</span>'}</div></div>
    <div class="card"><h4>流程进度 · ${STATUS_TEXT[s]}</h4><ul class="steps">${stepsHtml}</ul></div>` : ''}
    <div class="card"><h4>控制</h4><div class="controls">${controls}</div></div>
    <div class="card"><h4>纪要</h4><a class="btn block" href="/api/rooms/${encodeURIComponent(r.id)}/minutes" download>导出 minutes.md</a></div>`;
}

function teamDetailsHtml(r, busy) {
  const s = r.flow.status;
  const pb = playbookById(r.playbook);
  const tasks = r.tasks || [];
  const doneN = tasks.filter(t => t.status === 'done').length;
  const board = tasks.map(t => `<li class="task-row" title="${esc(t.detail || '')}">
      <span class="task-id">${esc(t.id)}</span>
      <span class="task-main"><b>${esc(t.ownerName)}</b> ${esc(t.title)}${t.error ? `<small>${esc(t.error)}</small>` : ''}</span>
      <span class="pill task-${esc(t.status)}">${esc(TASK_TEXT[t.status] || t.status)}</span></li>`).join('');
  const hasWorkers = (r.workerIds || []).length > 0;
  return `
    <div class="card"><h4>${esc(pb?.topicLabel || '目标')} · 剧本：${esc(pb?.name || '通用')}</h4><div class="body">${esc(r.topic)}</div></div>
    ${materialsWarning(r)}
    <div class="card"><h4>任务板 · ${doneN}/${tasks.length} 完成</h4>${board ? `<ul class="task-board">${board}</ul>` : '<div class="body" style="color:var(--text-dim)">主持人派活后，任务会出现在这里。</div>'}</div>
    <div class="card"><h4>控制 · ${esc(teamStatus(r))}</h4><div class="controls">
      <button class="btn primary" data-act="start" ${s === 'idle' && !r.flow.started ? '' : 'disabled'}>开始</button>
      <button class="btn" data-act="pause" ${s === 'running' || busy ? '' : 'disabled'}>停止</button>
      <button class="btn" data-act="resume" ${s === 'idle' && r.flow.started ? '' : 'disabled'} title="让主持人接着安排">让主持人继续</button>
      <button class="btn danger" data-act="end" ${s === 'done' ? 'disabled' : ''}>结束</button>
    </div></div>
    ${hasWorkers ? `<div class="card"><h4>工作目录</h4><div class="body"><code class="ws-path">${esc(r.workspace || '')}</code><div class="hint-line">动手成员在这里读写文件，桥的任务记录在里面的 tmp/ai-jobs。</div><button class="btn block" data-open-file="">在访达中打开</button></div></div>` : ''}
    <div class="card"><h4>纪要</h4><a class="btn block" href="/api/rooms/${encodeURIComponent(r.id)}/minutes" download>导出 minutes.md</a></div>`;
}

function providerOf(id) { return state.providers.find(p => p.id === id); }
const EFFORT_LABEL = { off: 'off（关闭思考）' };

function modelChoices(provider, current, selected) {
  const seen = new Set();
  const out = [];
  for (const m of provider?.models || []) {
    if (!m.id || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(`<option value="${esc(m.id)}" ${m.id === selected ? 'selected' : ''}>${esc(m.name || m.id)}</option>`);
  }
  if (current && !seen.has(current)) out.push(`<option value="${esc(current)}" ${current === selected ? 'selected' : ''}>${esc(current)}（目录外）</option>`);
  return out.join('');
}

function effortChoices(provider, model, selected) {
  const entry = (provider?.models || []).find(m => m.id === model);
  const declared = entry?.reasoningEfforts;
  if (!declared) return '';
  return Object.keys(declared).map(l => `<option value="${esc(l)}" ${l === selected ? 'selected' : ''}>${esc(EFFORT_LABEL[l] || l)}</option>`).join('');
}

function memberRow(m, r, inRoom) {
  const isMod = r?.moderatorId === m.id;
  const t = state.tests[m.id];
  const provider = providerOf(m.providerId);
  const override = r?.memberOverrides?.[m.id] || null;
  const selectedModel = override?.model || m.modelSet || m.model || provider?.models?.[0]?.id || '';
  const entry = (provider?.models || []).find(x => x.id === selectedModel);
  const efforts = entry?.reasoningEfforts;
  const hasOverride = !!(override?.model || override?.effort);
  const defaultModel = m.modelSet || provider?.models?.[0]?.id || '';
  const effectiveEffort = override?.effort || m.effortLevel || entry?.defaultEffort || '';
  return `<div class="member-row ${m.enabled ? '' : 'disabled'} ${inRoom ? '' : 'not-in-room'}" data-row-member="${esc(m.id)}">
    <div class="avatar" style="background:${safeColor(m.color)}">${esc(initial(m.name))}</div>
    <div class="member-body">
      <div class="member-line"><b>${esc(m.name)}</b>${isMod ? `<span class="msg-tag mod">${isTeam(r) ? '主持人' : '主控'}</span>` : ''}${hasOverride && inRoom ? '<span class="msg-tag">本房间覆盖</span>' : ''}${m.enabled ? '' : '<span class="msg-tag bad">已停用</span>'}<span class="pill ${m.configured ? 'ok' : 'bad'}" title="${esc(m.hint || '')}">${esc(m.status)}</span></div>
      <div class="meta">${esc(provider?.name || m.providerName || m.adapter)} · ${esc(selectedModel || '服务商默认模型')}${effectiveEffort ? ' · 推理 ' + esc(effectiveEffort) : ''}</div>
      ${inRoom ? `<div class="member-config">
        <label class="inline-label">模型
          <select data-override-model="${esc(m.id)}">
            <option value="">跟随成员默认${defaultModel ? `（${esc(defaultModel)}）` : ''}</option>
            ${modelChoices(provider, override?.model || '', override?.model || '')}
          </select>
        </label>
        <label class="inline-label">推理强度
          <select data-override-effort="${esc(m.id)}" ${efforts ? '' : 'disabled'}>
            <option value="">跟随成员设置${m.effortLevel ? `（${esc(m.effortLevel)}）` : (entry?.defaultEffort ? `（模型默认 ${esc(entry.defaultEffort)}）` : '')}</option>
            ${effortChoices(provider, selectedModel, override?.effort || '')}
          </select>
        </label>
        ${hasOverride ? `<button class="btn small" data-member="${esc(m.id)}" data-op="reset-override">恢复默认</button>` : ''}
      </div>` : ''}
      <div class="member-acts">
        ${inRoom
          ? `<button class="btn small" data-member="${esc(m.id)}" data-op="remove">移出</button>
             <button class="btn small" data-member="${esc(m.id)}" data-op="mod" ${isMod ? 'disabled' : ''}>${isTeam(r) ? '设为主持人' : '设为主控'}</button>`
          : `<button class="btn small primary" data-member="${esc(m.id)}" data-op="add">拉进</button>`}
        <button class="btn small" data-member="${esc(m.id)}" data-op="defaults">默认设置</button>
        <button class="btn small" data-member="${esc(m.id)}" data-op="test">测试</button>
      </div>
      ${t ? `<div class="test-result ${t.ok ? '' : 'bad'}">${t.pending ? '测试中…' : esc(t.ok ? '✓ ' + t.text : '✗ ' + t.error)}</div>` : ''}
    </div></div>`;
}

function renderMembers() {
  const el = $('#tab-members');
  const r = state.room;
  const inRoom = r ? state.members.filter(m => r.memberIds.includes(m.id)) : [];
  const others = r ? state.members.filter(m => !r.memberIds.includes(m.id)) : state.members;
  el.innerHTML = `<div class="members-actions"><button class="btn small primary" data-member="__new" data-op="new">＋ 新增成员</button><button class="btn small" data-member="" data-op="settings">⚙ 服务商与模型</button></div>`
    + (r ? `<div class="provider-section-title">本房间成员 <span>${inRoom.length} 人</span></div>${inRoom.map(m => memberRow(m, r, true)).join('') || '<div class="hint">还没有成员，从下面拉人进来。</div>'}
      ${isTeam(r) ? workersHtml(r) : ''}
      <div class="provider-section-title">其他成员</div>${others.map(m => memberRow(m, r, false)).join('') || '<div class="hint">所有成员都在会议里。</div>'}`
      : state.members.map(m => memberRow(m, r, false)).join(''));
}

// 派活群的动手成员：本机登记的 MCP 桥。拉进群以后主持人才能给它派活
const ROLE_LABEL = { code: '写代码', image: '画图', review: '只读审查' };
function workerRow(w, inRoom) {
  return `<div class="member-row ${w.available ? '' : 'disabled'} ${inRoom ? '' : 'not-in-room'}">
    <div class="avatar" style="background:${safeColor(w.color)}">${esc(initial(w.name.replace(/^.*·/, '')))}</div>
    <div class="member-body">
      <div class="member-line"><b>${esc(w.name)}</b><span class="msg-tag work">${esc(ROLE_LABEL[w.role] || w.role)}</span><span class="pill ${w.available ? 'ok' : 'bad'}" title="${esc(w.reason || '')}">${w.available ? (w.fake ? '假成员（测试）' : `桥：${esc(w.bridge)}`) : '用不了'}</span></div>
      <div class="meta">${esc(w.available ? w.does : w.reason)}</div>
      <div class="member-acts">${inRoom
        ? `<button class="btn small" data-worker="${esc(w.id)}" data-op="remove">移出</button>`
        : `<button class="btn small primary" data-worker="${esc(w.id)}" data-op="add" ${w.available ? '' : 'disabled'}>拉进</button>`}</div>
    </div></div>`;
}
function workersHtml(r) {
  const ids = r.workerIds || [];
  const inRoom = state.team.workers.filter(w => ids.includes(w.id));
  const others = state.team.workers.filter(w => !ids.includes(w.id));
  return `<div class="provider-section-title">动手成员（MCP 桥）<span>${inRoom.length} 个</span></div>
    ${inRoom.map(w => workerRow(w, true)).join('') || '<div class="hint">还没有动手成员：主持人只能安排讨论，没有人写代码、画图。</div>'}
    ${others.map(w => workerRow(w, false)).join('')}`;
}

function renderLibrary() {
  const el = $('#tab-library');
  const r = state.room;
  if (!r) { el.innerHTML = '<div class="card"><div class="body">先选择或新建一个会议。</div></div>'; return; }
  if (el.dataset.room === r.id && el.dataset.count === String(r.materials.length)) return; // 别打断正在输入的内容
  el.dataset.room = r.id; el.dataset.count = String(r.materials.length);
  el.innerHTML = `${materialsWarning(r)}
    <div class="card"><h4>添加资料（全体成员可见）</h4>
      <label>名称<input id="matName" placeholder="例如：竞品列表"></label>
      <label style="margin-top:6px">内容<textarea id="matText" rows="6" placeholder="粘贴文本…"></textarea></label>
      <div style="display:flex;gap:6px;margin-top:8px">
        <button class="btn primary" id="matAdd">添加</button>
        <label class="btn" style="flex-direction:row;color:var(--text)">上传 .md/.txt<input type="file" id="matFile" accept=".md,.txt,text/plain,text/markdown" hidden multiple></label>
      </div>
    </div>
    ${r.materials.map(x => `<div class="mat"><span class="n" title="${esc(x.name)}">📄 ${esc(x.name)}</span><small>${x.content.length} 字</small><button class="btn small" data-mat="${esc(x.id)}">删除</button></div>`).join('') || '<div class="meta" style="color:var(--text-dim);font-size:12px">还没有资料</div>'}`;
  $('#matAdd').onclick = async () => {
    const content = $('#matText').value;
    if (!content.trim()) return;
    await api(`/api/rooms/${r.id}/materials`, { method: 'POST', body: { name: $('#matName').value || '粘贴的资料', content } });
  };
  $('#matFile').onchange = async e => {
    for (const f of e.target.files) {
      if (!/\.(md|txt)$/i.test(f.name)) continue;
      await api(`/api/rooms/${r.id}/materials`, { method: 'POST', body: { name: f.name, content: await f.text() } });
    }
  };
}

// 右栏事件
$('#panel').addEventListener('click', async e => {
  const tab = e.target.closest('.tab');
  if (tab) {
    state.tab = tab.dataset.tab;
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === tab));
    for (const n of ['details', 'members', 'library']) $('#tab-' + n).hidden = n !== state.tab;
    return;
  }
  const act = e.target.closest('[data-act]');
  if (act && state.room) {
    if (act.dataset.act === 'end' && !confirm('结束本次会议？正在进行的发言会被中止。')) return;
    await api(`/api/rooms/${state.room.id}/control`, { method: 'POST', body: { action: act.dataset.act } });
    return;
  }
  const wb = e.target.closest('[data-worker]');
  if (wb && state.room) {
    const r = state.room, id = wb.dataset.worker, cur = r.workerIds || [];
    const workerIds = wb.dataset.op === 'add' ? [...cur, id] : cur.filter(x => x !== id);
    await patchRoom({ state, api, roomId: r.id, patch: { workerIds }, upsertRoom: upsertRoomInList, render: renderMembers });
    return;
  }
  if (e.target.closest('[data-open-file]')) return; // 由下面的全局处理打开
  const mb = e.target.closest('[data-member]');
  if (mb) {
    const id = mb.dataset.member, op = mb.dataset.op, r = state.room;
    if (op === 'new') { openMemberEditor(); return; }
    if (op === 'defaults' || op === 'config') { openMemberEditor(id); return; }
    if (op === 'settings') { openSettings(); return; }
    if (op === 'test') {
      state.tests[id] = { pending: true }; renderMembers();
      try { state.tests[id] = await api(`/api/members/${id}/test`, { method: 'POST', body: {} }); }
      catch (err) { state.tests[id] = { ok: false, error: err.message }; }
      renderMembers();
      return;
    }
    if (op === 'reset-override') {
      await patchRoom({ state, api, roomId: r.id, patch: { memberOverrides: { [id]: { model: '', effort: '' } } }, upsertRoom: upsertRoomInList, render: renderMembers });
      return;
    }
    const patch = op === 'mod' ? { moderatorId: id }
      : { memberIds: op === 'add' ? [...r.memberIds, id] : r.memberIds.filter(x => x !== id) };
    await patchRoom({ state, api, roomId: r.id, patch, upsertRoom: upsertRoomInList, render: renderMembers });
    return;
  }
  const mat = e.target.closest('[data-mat]');
  if (mat && state.room) await api(`/api/rooms/${state.room.id}/materials/${mat.dataset.mat}`, { method: 'DELETE' });
});

// 打开工作目录（访达）或里面的 .html（默认浏览器）：消息里的"打开"和详情里的按钮共用
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-open-file]');
  if (!b || !state.room) return;
  try { await api(`/api/rooms/${state.room.id}/open`, { method: 'POST', body: { path: b.dataset.openFile } }); }
  catch (err) { alert(err.message); }
});

// 房间里临时覆盖成员的模型和推理强度：只对这个房间生效
$('#tab-members').addEventListener('change', async e => {
  const r = state.room;
  if (!r) return;
  const modelSel = e.target.closest('[data-override-model]');
  const effortSel = e.target.closest('[data-override-effort]');
  if (!modelSel && !effortSel) return;
  const id = (modelSel || effortSel).dataset.overrideModel || (modelSel || effortSel).dataset.overrideEffort;
  const row = e.target.closest('.member-row');
  const model = row.querySelector('[data-override-model]')?.value || '';
  const effort = row.querySelector('[data-override-effort]')?.value || '';
  try {
    await patchRoom({ state, api, roomId: r.id, patch: { memberOverrides: { [id]: { model, effort } } }, upsertRoom: upsertRoomInList, render: renderMembers });
  } catch (err) { alert(`保存房间覆盖失败：${err.message}`); }
});

// ---------- 输入框与 @ 自动补全 ----------
const input = $('#input');
const pop = $('#mentionPop');
let mentionIdx = 0;
let mentionItems = [];

function mentionQuery() {
  const before = input.value.slice(0, input.selectionStart);
  const m = before.match(/@([^\s@]*)$/);
  return m ? m[1] : null;
}

function updateMentions() {
  const q = mentionQuery();
  if (q == null || !state.room) { pop.hidden = true; return; }
  const cands = [{ id: '__all', name: '所有人', color: '#5865f2' }, ...state.room.memberIds.map(memberById).filter(Boolean)];
  mentionItems = cands.filter(c => c.name.toLowerCase().includes(q.toLowerCase()) || c.id.includes(q.toLowerCase()));
  if (!mentionItems.length) { pop.hidden = true; return; }
  mentionIdx = Math.min(mentionIdx, mentionItems.length - 1);
  pop.innerHTML = mentionItems.map((c, i) => `<div class="mention-item ${i === mentionIdx ? 'active' : ''}" data-i="${i}">
    <span class="avatar mini" style="background:${safeColor(c.color)}">${esc(initial(c.name))}</span>${esc(c.name)}</div>`).join('');
  pop.hidden = false;
}

function pickMention(i) {
  const c = mentionItems[i];
  if (!c) return;
  const pos = input.selectionStart;
  const before = input.value.slice(0, pos).replace(/@([^\s@]*)$/, '@' + c.name + ' ');
  input.value = before + input.value.slice(pos);
  input.selectionStart = input.selectionEnd = before.length;
  pop.hidden = true;
  input.focus();
}

pop.addEventListener('mousedown', e => { const it = e.target.closest('.mention-item'); if (it) { e.preventDefault(); pickMention(Number(it.dataset.i)); } });
input.addEventListener('input', () => { autosize(); mentionIdx = 0; updateMentions(); });
input.addEventListener('keydown', e => {
  if (!pop.hidden) {
    if (e.key === 'ArrowDown') { mentionIdx = (mentionIdx + 1) % mentionItems.length; updateMentions(); e.preventDefault(); return; }
    if (e.key === 'ArrowUp') { mentionIdx = (mentionIdx - 1 + mentionItems.length) % mentionItems.length; updateMentions(); e.preventDefault(); return; }
    if (e.key === 'Enter' || e.key === 'Tab') { pickMention(mentionIdx); e.preventDefault(); return; }
    if (e.key === 'Escape') { pop.hidden = true; return; }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
});
$('#sendBtn').onclick = send;

function autosize() { input.style.height = 'auto'; input.style.height = Math.min(200, input.scrollHeight) + 'px'; }

async function send() {
  const content = input.value.trim();
  if (!content || !state.room) return;
  input.value = ''; autosize();
  try { await api(`/api/rooms/${state.room.id}/messages`, { method: 'POST', body: { content } }); }
  catch (e) { input.value = restoreAfterFailure(input.value, content); autosize(); alert(`发送失败：${e.message}`); }
}

// ---------- 新建会议 ----------
const dlg = $('#newDialog');
function openNewDialog() {
  const picks = $('#memberPicks');
  picks.innerHTML = state.members.map(m => `<label class="member-pick"><input type="checkbox" name="m" value="${esc(m.id)}" ${m.enabled && m.configured ? 'checked' : ''}>
    ${esc(m.name)}<small>${esc(m.status)}${m.model ? ' · ' + esc(m.model) : ''}</small></label>`).join('');
  const mod = $('#modPick');
  mod.innerHTML = state.members.map(m => `<option value="${esc(m.id)}">${esc(m.name)}（${esc(m.status)}${m.model ? ' · ' + esc(m.model) : ''}）</option>`).join('');
  const preferred = state.members.find(m => m.id === 'claude' && m.configured) || state.members.find(m => m.enabled && m.configured) || state.members[0];
  if (preferred) mod.value = preferred.id;
  $('#playbookPick').innerHTML = state.team.playbooks.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  $('#workerPicks').innerHTML = state.team.workers.map(w => `<label class="member-pick ${w.available ? '' : 'off'}" title="${esc(w.available ? w.does : w.reason)}"><input type="checkbox" name="w" value="${esc(w.id)}" ${w.available ? '' : 'disabled'}>
    ${esc(w.name)}<small>${esc(w.available ? (ROLE_LABEL[w.role] || w.role) : '用不了')}</small></label>`).join('') || '<div class="hint">没有找到登记的桥。</div>';
  syncNewDialog();
  dlg.showModal();
}

// 新建弹窗：按模式和剧本切换要填的东西
const MODE_HINT = {
  team: '像一个群：主持人把目标拆成任务，派给群里的成员，看结果再安排下一步；你随时可以插话。',
  brainstorm: '固定流程：主控写议题卡，各成员背靠背提案、互相挑刺、修订，最后出决议。',
  chat: '没有流程：用 @ 点名谁回复，不点名由主控回复。',
};
function syncNewDialog() {
  const f = $('#newForm');
  const mode = f.mode.value;
  const pb = playbookById(f.playbook.value);
  const team = mode === 'team';
  for (const el of f.querySelectorAll('[data-for]')) el.hidden = !el.dataset.for.split(' ').includes(mode);
  $('#modeHint').textContent = team && pb ? `${MODE_HINT.team} 剧本"${pb.name}"：${pb.blurb}` : MODE_HINT[mode];
  $('#topicLabel').textContent = team ? (pb?.topicLabel || '目标') : '议题';
  f.topic.placeholder = team ? (pb?.topicPlaceholder || '') : '例如：给一个下班后放松的小游戏起 5 个名字';
  $('#modLabel').textContent = team ? '主持人' : '主控';
}
$('#newForm').addEventListener('change', e => { if (e.target.name === 'mode' || e.target.name === 'playbook') syncNewDialog(); });
$('#newRoomBtn').onclick = openNewDialog;
$('#cancelNew').onclick = () => dlg.close();
$('#newForm').addEventListener('submit', async e => {
  e.preventDefault();
  const f = new FormData(e.target);
  const body = {
    topic: f.get('topic'), title: f.get('title') || undefined, mode: f.get('mode'),
    rounds: Number(f.get('rounds') || 1), moderatorId: f.get('moderatorId'), memberIds: f.getAll('m'),
    ...(f.get('mode') === 'team' ? { playbook: f.get('playbook'), workerIds: f.getAll('w') } : {}),
  };
  try {
    const { room } = await api('/api/rooms', { method: 'POST', body });
    dlg.close(); e.target.reset();
    upsertRoomInList(room);
    location.hash = room.id;
  } catch (err) { alert(err.message); }
});

// ---------- 手机布局 ----------
$('#toggleSide').onclick = () => $('#app').classList.toggle('side-open');
$('#togglePanel').onclick = () => {
  const app = $('#app');
  if (matchMedia('(max-width: 860px)').matches) app.classList.toggle('panel-open');
  else app.classList.toggle('panel-closed');
};
$('#closePanel').onclick = () => $('#app').classList.remove('panel-open');

// ---------- 启动 ----------
async function refreshMembers() {
  state.members = (await api('/api/members')).members;
  renderMembers();
}

async function refreshProviders() {
  const r = await api('/api/providers');
  state.providers = r.providers;
  state.catalog = r.catalog || [];
  state.subscriptions = r.subscriptions || [];
  renderMembers();
}

initSettings({
  api,
  getMembers: () => state.members,
  onProviders: ps => { state.providers = ps; renderMembers(); },
  onSaved: ms => { state.members = ms; renderMembers(); },
  refreshMembers,
});
initMemberEditor({
  api,
  getMembers: () => state.members,
  getProviders: () => state.providers,
  onSaved: async ms => { state.members = ms; await refreshProviders(); renderMembers(); await refreshSettings(); },
});

(async function init() {
  const [members, prov, rooms, team] = await Promise.all([
    api('/api/members'), api('/api/providers'), api('/api/rooms'), api('/api/team').catch(() => ({ workers: [], playbooks: [] })),
  ]);
  state.team = { workers: team.workers || [], playbooks: team.playbooks || [] };
  state.members = members.members;
  state.providers = prov.providers;
  state.catalog = prov.catalog || [];
  state.subscriptions = prov.subscriptions || [];
  state.rooms = rooms.rooms;
  renderChannels();
  renderMembers();
  if (location.hash.length > 1) openRoom(location.hash.slice(1));
  else renderAll();
  // 成员和登录状态定期刷新
  setInterval(async () => {
    try {
      state.members = (await api('/api/members')).members;
      if (!document.getElementById('settingsDialog').open) await refreshProviders();
      else renderMembers();
    } catch {}
  }, 15000);
})();
