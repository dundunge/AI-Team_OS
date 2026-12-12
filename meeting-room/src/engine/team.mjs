// 派活群（mode: 'team'）的纯函数部分：名单、主持人和成员的提示词、派活代码块的解析、上下文组装、给动手成员的任务书。
// 模型参考 DeepSeek Harness 的 experimental/agent-team（Lead、具名成员、共享任务板、只有 Lead 能派活），这里是自己写的极简版，没有复制它的代码。
import { COMMON_RULES } from './prompts.mjs';
import { packMaterials, truncate, DEFAULT_MAX_CONTEXT_CHARS, DEFAULT_MATERIALS_BUDGET } from './transcript.mjs';
import { playbookOf } from './playbooks.mjs';

export const TEAM_LIMITS = {
  hostTurns: 8,          // 用户说一次话，主持人最多连续安排几轮
  batch: 8,              // 一批最多几个任务
  tasks: 60,             // 一个群总共最多几个任务
  hostChars: 1500,       // 主持人字数上限的下限（要写规格和最终答复）
  resultInContext: 4000, // 一条任务结果进上下文时最多带多少字
  depInBrief: 12000,     // 给动手成员的任务书里，一条前置结果最多带多少字
};

const ROLE_TEXT = { code: '写代码', image: '画图', review: '只读审查' };
const STATUS_TEXT = { pending: '等待', running: '进行中', done: '完成', failed: '失败', cancelled: '取消' };
export const taskStatusText = s => STATUS_TEXT[s] || s;
export const isTerminal = s => s === 'done' || s === 'failed' || s === 'cancelled';

// 主持人能派活的对象：群里除主持人外的动脑成员 + 本群启用的动手成员（MCP 桥）
export function teamRoster(room, members, workers = new Map()) {
  const out = [];
  for (const id of room.memberIds || []) {
    if (id === room.moderatorId) continue;
    const m = members.get(id);
    if (!m || m.enabled === false) continue;
    out.push({ id, name: m.name, kind: 'member', does: String(m.persona || '正常参与讨论。').replace(/\s+/g, ' ').slice(0, 160) });
  }
  for (const id of room.workerIds || []) {
    const w = workers.get(id);
    if (!w || !w.available) continue;
    out.push({ id, name: w.name, kind: 'worker', role: w.role, lock: w.lock || '', does: w.does });
  }
  return out;
}

const rosterLine = r => (r.kind === 'worker'
  ? `- ${r.name}｜动手（${ROLE_TEXT[r.role] || r.role}）：${r.does}`
  : `- ${r.name}｜动脑：${r.does}`);

export function hostSystemPrompt({ host, room, roster }) {
  const pb = playbookOf(room);
  const hasWorkers = roster.some(r => r.kind === 'worker');
  return [
    `你是 ${host.name}，"${room.title}"这个 AI 群的主持人。`,
    '你的工作：把用户的目标拆成任务，派给合适的成员，看结果，再决定下一步，直到能给用户一个完整的答复。具体的活交给成员做，你负责拆解、判断和汇总；你自己的看法直接写在回复里。',
    '',
    '群成员（只能给名单里的人派活。每行"｜"前面的是名字，to 里只写名字，要一字不差）：',
    ...(roster.length ? roster.map(rosterLine) : ['- （群里没有其他成员，所有事情你自己回答，不要派活）']),
    '',
    '动脑成员能看到群里的全部发言，只输出文字，不能联网、读写文件或执行代码。',
    hasWorkers
      ? '动手成员通过本机的 MCP 桥真的去干活，在本群的工作目录里读写文件。他们看不到群聊，只能看到群的目标、你写的任务说明、after 里那些任务的结果，以及工作目录里已有的文件。所以给动手成员的任务说明必须单独拿出来就能看懂：背景、要做什么、文件放哪、怎么算完成。给画图成员的任务说明就是画面描述本身：主体、风格、构图、背景，一个任务一张图。'
      : '这个群里没有动手成员：没有人能写文件、跑代码或画图，不要派这类任务。',
    '',
    `本群的剧本：${pb.name}`,
    ...pb.guide.map((g, i) => `${i + 1}. ${g}`),
    '',
    '怎么派活：需要派活时，在回复的最后附上一个 dispatch 代码块（一条回复最多一个）：',
    '```dispatch',
    '[',
    '  {"to": "成员名", "title": "20 字以内的标题", "task": "完整的任务说明", "after": []}',
    ']',
    '```',
    `- 一批最多 ${TEAM_LIMITS.batch} 个任务，互不依赖的任务会同时开工。`,
    '- after 填必须先完成的任务编号，例如 ["t3"]。新任务按你列出的顺序、从"下一个任务编号"开始编号，所以同一批里靠后的任务可以等靠前的。',
    '- 代码块前面用几句话告诉大家这一轮要做什么，不要把任务全文再抄一遍。',
    '- 这一批任务全部结束后你会再被叫到，看到结果再决定下一步。',
    '',
    '什么时候不派活：要问用户、要等用户拍板，或者事情已经办完要写最终答复时，回复里不要带 dispatch 代码块。没有代码块，这一轮就到此为止，等用户发话。',
    '',
    '发言规则：',
    ...COMMON_RULES.map((r, i) => `${i + 1}. ${r}`),
  ].join('\n');
}

export function memberTeamSystemPrompt({ member, room, members, roster }) {
  const host = members.get(room.moderatorId);
  return [
    `你是 ${member.name}，"${room.title}"这个 AI 群的成员。`,
    host ? `主持人是 ${host.name}，由他拆任务和派活；你负责把派给你的任务做好。` : '',
    '群里还有：',
    ...(roster.filter(r => r.id !== member.id).map(r => `- ${r.name}`)),
    '',
    '你的角色：',
    member.persona || '正常参与讨论。',
    '',
    '规则：',
    ...[
      ...COMMON_RULES,
      '只做派给你的这一个任务，做完就停：不要替别人做，也不要自己安排下一步。',
      '任务说明和你的角色设定冲突时，听任务说明的。',
    ].map((r, i) => `${i + 1}. ${r}`),
    '',
    `本次发言不超过 ${member.maxChars} 字。`,
  ].filter((s, i, a) => !(s === '' && a[i - 1] === '')).join('\n');
}

// ---------- 派活代码块 ----------
const BLOCK_RE = /```[ \t]*(?:dispatch|派活)[^\n]*\n([\s\S]*?)```/gi;
const OPEN_RE = /```[ \t]*(?:dispatch|派活)[^\n]*\n[\s\S]*$/i;

function findOwner(to, roster) {
  const full = String(to || '').trim().replace(/^[-\s]*@?/, '');
  if (!full) return null;
  // 模型有时把名单里的整行抄过来（"DeepSeek｜动脑"、"动手·Codex｜动手（写代码）：……"）：整串对不上时，再用分隔符前面那一段找
  const head = full.split(/[｜|：:]/)[0].trim();
  const squash = s => s.toLowerCase().replace(/[\s·・.\-_]/g, '');
  for (const want of new Set([full, head])) {
    if (!want) continue;
    const lower = want.toLowerCase();
    const exact = roster.find(r => r.name === want) || roster.find(r => r.name.toLowerCase() === lower || r.id.toLowerCase() === lower);
    if (exact) return exact;
    // 名字写得不全（例如把"动手·Codex"写成"动手 Codex"）：只有唯一一个候选时才认
    const cands = roster.filter(r => squash(r.name) === squash(want));
    if (cands.length === 1) return cands[0];
  }
  return null;
}

// 解析主持人的回复：返回去掉代码块后的正文、任务草稿，或者一条写给主持人看的错误
export function parseDispatch(text, { roster, nextSeq = 1, knownIds = [], room = 0 } = {}) {
  const raw = String(text || '');
  const blocks = [...raw.matchAll(BLOCK_RE)];
  let body = raw.replace(BLOCK_RE, '').trim();
  if (!blocks.length) {
    if (OPEN_RE.test(raw)) return { text: raw.replace(OPEN_RE, '').trim(), tasks: [], error: 'dispatch 代码块没有写完（缺少结尾的 ```），任务一个都没派出去。请重新发一次完整的代码块。' };
    return { text: body, tasks: [] };
  }
  let items = [];
  for (const b of blocks) {
    let parsed;
    try { parsed = JSON.parse(b[1].trim()); }
    catch (e) { return { text: body, tasks: [], error: `dispatch 代码块不是合法的 JSON（${e.message}），任务一个都没派出去。请只改格式，重新发一次。` }; }
    items = items.concat(Array.isArray(parsed) ? parsed : [parsed]);
  }
  items = items.filter(x => x && typeof x === 'object');
  if (!items.length) return { text: body, tasks: [] };
  if (items.length > TEAM_LIMITS.batch) return { text: body, tasks: [], error: `一批最多派 ${TEAM_LIMITS.batch} 个任务，你写了 ${items.length} 个，一个都没派出去。请分批，先派最要紧的。` };
  if (room && items.length > room) return { text: body, tasks: [], error: `这个群的任务数快到上限了，最多还能派 ${room} 个。请只派最要紧的，或者直接写最终答复。` };
  const names = roster.map(r => r.name).join('、') || '（没有可派的成员）';
  const tasks = [];
  const warnings = [];
  const known = new Set(knownIds);
  for (const [i, it] of items.entries()) {
    const owner = findOwner(it.to ?? it['给'], roster);
    if (!owner) return { text: body, tasks: [], error: `第 ${i + 1} 个任务派给了"${String(it.to ?? '').slice(0, 40)}"，名单里没有这个成员，任务一个都没派出去。可以派的成员：${names}。` };
    const detail = String(it.task ?? it['任务'] ?? '').trim();
    if (!detail) return { text: body, tasks: [], error: `第 ${i + 1} 个任务没有写任务说明（task），任务一个都没派出去。` };
    const id = `t${nextSeq + i}`;
    const after = [];
    for (const a of Array.isArray(it.after) ? it.after : []) {
      const dep = String(a).trim().toLowerCase();
      if (known.has(dep) || tasks.some(t => t.id === dep)) { if (!after.includes(dep)) after.push(dep); }
      else warnings.push(`${id} 的 after 里写了 ${String(a).slice(0, 20)}，没有这个编号（或者它排在后面），已忽略`);
    }
    tasks.push({
      id, title: String(it.title ?? it['标题'] ?? '').trim().slice(0, 40) || detail.replace(/\s+/g, ' ').slice(0, 20),
      detail: detail.slice(0, 20000), owner: owner.id, ownerName: owner.name, ownerKind: owner.kind, after,
    });
  }
  return { text: body, tasks, warnings };
}

// ---------- 上下文 ----------
const cap = (s, n) => (s.length > n ? `${s.slice(0, n)}\n……（后面还有 ${s.length - n} 字，这里省略；完整内容在群里）` : s);

export function boardLines(tasks = []) {
  return tasks.map(t => `${t.id} [${taskStatusText(t.status)}] ${t.ownerName}：${t.title}${t.after?.length ? `（等 ${t.after.join('、')}）` : ''}${t.status === 'failed' || t.status === 'cancelled' ? `（${String(t.error || '').slice(0, 80)}）` : ''}`);
}

// 群里已经发生的事：用户发言、主持人发言（带上它派了什么）、任务结果、失败的任务、写给主持人的系统提示
function teamEntries({ room, messages, self, members, workers }) {
  const out = [];
  const taskOf = id => (room.tasks || []).find(t => t.id === id);
  for (const m of messages) {
    if (m.kind === 'user' && m.status === 'done') { out.push({ role: 'user', name: '用户', content: m.content }); continue; }
    if (m.kind === 'system' && m.forHost) { out.push({ role: 'user', name: '系统', content: m.content }); continue; }
    if (m.kind !== 'member') continue;
    const who = m.memberId === self.id ? self.name : (members.get(m.memberId)?.name || workers?.get(m.memberId)?.name || m.name);
    const mine = m.memberId === self.id;
    if (m.status === 'done') {
      let content = cap(m.content || '', TEAM_LIMITS.resultInContext);
      if (m.dispatch?.length) content += `\n\n（这一条派出的任务：${m.dispatch.map(d => `${d.id} → ${d.ownerName}「${d.title}」`).join('；')}）`;
      if (m.artifacts?.length) content += `\n\n（工作目录里新增或改动的文件：${m.artifacts.slice(0, 30).join('、')}${m.artifacts.length > 30 ? ' 等' : ''}）`;
      out.push({ role: mine ? 'assistant' : 'user', name: `${who} · ${m.phaseTitle || '发言'}${m.incomplete ? '（不完整）' : ''}`, content });
    } else if (m.taskId && (m.status === 'error' || m.status === 'aborted')) {
      const t = taskOf(m.taskId);
      out.push({ role: 'user', name: '系统', content: `任务 ${m.taskId}（${who}${t ? `：${t.title}` : ''}）没有完成：${m.error || (m.status === 'aborted' ? '被中止' : '出错')}` });
    }
  }
  return out;
}

function assemble({ room, entries, final, system, maxChars, materialsBudget }) {
  const pinned = [{ role: 'user', name: '用户', content: `群的目标：${room.topic}`, pinned: true }];
  let materialsInfo = null;
  if (room.materials?.length) {
    const fixed = pinned[0].content.length + final.content.length;
    const packed = packMaterials(room.materials, Math.min(materialsBudget, Math.max(4000, maxChars - fixed - 200)));
    materialsInfo = packed.truncated;
    pinned.push({ role: 'user', name: '资料库', pinned: true, content: packed.text });
  }
  const all = truncate([...pinned, ...entries, { ...final, pinned: true }], maxChars);
  return { system, transcript: all.map(({ role, name, content }) => ({ role, name, content })), materialsTruncated: materialsInfo };
}

export function buildHostContext({ room, messages, host, members, workers, turn = 1, maxChars = DEFAULT_MAX_CONTEXT_CHARS, materialsBudget = DEFAULT_MATERIALS_BUDGET }) {
  const roster = teamRoster(room, members, workers);
  const board = boardLines(room.tasks);
  const final = {
    role: 'user', name: '主持流程',
    content: [
      '【主持人回合】',
      `请你（${host.name}）主持。先看上面的新发言和任务结果，再决定：派下一批活、问用户，还是写最终答复。`,
      board.length ? `任务板：\n${board.join('\n')}` : '任务板：还没有任务。',
      `下一个任务编号：t${(room.taskSeq || 0) + 1}`,
      turn > 1 ? `这是用户上次发话以来你第 ${turn} 次安排，最多 ${TEAM_LIMITS.hostTurns} 次；到了上限就必须停下来给用户一个交代。` : '',
      `字数上限：${host.maxChars} 字（dispatch 代码块不算）。`,
    ].filter(Boolean).join('\n'),
  };
  return assemble({
    room, final, maxChars, materialsBudget,
    entries: teamEntries({ room, messages, self: host, members, workers }),
    system: hostSystemPrompt({ host, room, roster }),
  });
}

export function buildTaskContext({ room, messages, member, members, workers, task, maxChars = DEFAULT_MAX_CONTEXT_CHARS, materialsBudget = DEFAULT_MATERIALS_BUDGET }) {
  const host = members.get(room.moderatorId);
  const final = {
    role: 'user', name: '主持流程',
    content: [
      `【任务 ${task.id}：${task.title}】`,
      `主持人${host ? ` ${host.name} ` : ''}派给你（${member.name}）的任务：`,
      task.detail,
      task.after?.length ? `这个任务排在 ${task.after.join('、')} 之后，它们的结果在上面。` : '',
      `只做这一个任务。字数上限：${member.maxChars} 字。`,
    ].filter(Boolean).join('\n'),
  };
  return assemble({
    room, final, maxChars, materialsBudget,
    entries: teamEntries({ room, messages, self: member, members, workers }),
    system: memberTeamSystemPrompt({ member, room, members, roster: teamRoster(room, members, workers) }),
  });
}

// 给动手成员（MCP 桥）的任务书：它看不到群聊，所以把目标、任务、前置结果和工作目录都写进去
export function workerBrief({ room, task, worker, messages, cwd, materialsBudget = 12000 }) {
  if (worker.role === 'image') return task.detail;
  const deps = (task.after || []).map(id => {
    const t = (room.tasks || []).find(x => x.id === id);
    const msg = t && messages.find(m => m.id === t.messageId && m.status === 'done');
    return t && msg ? `### ${t.id}（${t.ownerName}）：${t.title}\n${cap(msg.content || '', TEAM_LIMITS.depInBrief)}` : null;
  }).filter(Boolean);
  const mats = room.materials?.length ? packMaterials(room.materials, materialsBudget).text : '';
  return [
    '你在一个多 AI 协作的群里接到主持人派的任务。只做这一个任务；做完用几句话说明做了什么、文件在哪、怎么验证。',
    '', '## 群的目标', room.topic || '（未填写）',
    '', `## 你的任务（${task.id}：${task.title}）`, task.detail,
    ...(deps.length ? ['', '## 前置任务的结果', ...deps] : []),
    ...(mats ? ['', '## 资料', mats] : []),
    '', '## 工作目录',
    worker.role === 'review'
      ? `要检查的文件都在当前目录：${cwd}。你只读不改，问题写清文件、行号和怎么触发。`
      : `当前目录就是本群的工作目录：${cwd}。所有文件都写在这里面，不要改这个目录以外的任何东西。目录里可能已经有其他成员留下的文件，先看一眼再动手。`,
  ].join('\n');
}
