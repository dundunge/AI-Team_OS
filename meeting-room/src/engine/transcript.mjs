// 为每一次发言组装上下文。关键约束：背靠背阶段看不到别人的提案。
import { phaseTitle, phaseInstruction, systemPrompt } from './prompts.mjs';

export const DEFAULT_MAX_CONTEXT_CHARS = 60000;
// 资料单独有一个预算：资料再多，也不能挤掉本阶段必需的发言
export const DEFAULT_MATERIALS_BUDGET = 40000;

const done = m => m.status === 'done';
// 用户插话和外部 Agent 发言：进入之后所有阶段的上下文
const isExtra = m => done(m) && (m.kind === 'user' || m.source === 'external');

function entryFor(msg, self, members) {
  if (msg.kind === 'user') return { role: 'user', name: '用户插话', content: msg.content, seq: msg.seq };
  const m = members.get(msg.memberId);
  const name = msg.memberId === self.id ? self.name : (m?.name || msg.name);
  const tag = (msg.stepKey ? `${name} · ${msg.phaseTitle || msg.stepKey}` : name) + (msg.incomplete ? '（不完整）' : '');
  return { role: msg.memberId === self.id ? 'assistant' : 'user', name: tag, content: msg.content, seq: msg.seq };
}

// 每个成员在 beforeStepIndex 之前最新的一版方案（提案或修订）
export function latestProposals(messages, steps, uptoIndex) {
  const keys = new Set(steps.slice(0, uptoIndex).filter(s => s.phase === 'propose' || s.phase === 'revise').map(s => s.key));
  const best = new Map();
  for (const m of messages) {
    if (m.kind === 'member' && done(m) && keys.has(m.stepKey)) best.set(m.memberId, m);
  }
  return [...best.values()];
}

export function truncate(entries, maxChars) {
  const size = es => es.reduce((n, e) => n + entrySize(e), 0);
  const out = [...entries];
  while (size(out) > maxChars) {
    const i = out.findIndex(e => !e.pinned);
    if (i < 0) break;
    out.splice(i, 1);
  }
  if (out.length < entries.length) {
    const firstFree = out.findIndex(e => !e.pinned);
    const note = { role: 'user', name: '系统', content: `（上下文过长，已省略最早的 ${entries.length - out.length} 条发言）`, pinned: true };
    out.splice(firstFree < 0 ? out.length - 1 : firstFree, 0, note);
  }
  return out;
}

const entrySize = e => e.content.length + (e.name?.length || 0) + 8;

// 按顺序装入资料，超出预算时截断：跨过预算的那一份只取前一部分，后面的整份省略，并在最前面写明
export function packMaterials(materials, budget) {
  const total = materials.reduce((n, x) => n + x.content.length, 0);
  const full = materials.map(x => `### ${x.name}\n${x.content}`).join('\n\n');
  if (total <= budget) return { text: full, truncated: null };
  const parts = [], omitted = [];
  let used = 0, included = 0, partial = null;
  for (const x of materials) {
    const left = budget - used;
    if (left <= 0) { omitted.push(x.name); continue; }
    if (x.content.length <= left) { parts.push(`### ${x.name}\n${x.content}`); used += x.content.length; included++; }
    else {
      parts.push(`### ${x.name}\n${x.content.slice(0, left)}\n……（这份资料后面还有 ${x.content.length - left} 字被截断）`);
      used = budget; partial = x.name;
    }
  }
  const shown = omitted.slice(0, 20).map(n => `「${n}」`).join('、') + (omitted.length > 20 ? ` 等` : '');
  const note = `【资料已截断】资料库共 ${materials.length} 份、${total} 字，超出本次上下文的资料预算（${budget} 字）。`
    + `只收录了前 ${included} 份${partial ? `和「${partial}」的前一部分` : ''}${omitted.length ? `；省略了 ${omitted.length} 份：${shown}` : ''}。请不要假设被省略的资料里写了什么。`;
  return { text: `${note}\n\n${parts.join('\n\n')}`, truncated: { count: materials.length, total, budget, used, included, omitted: omitted.length, partial } };
}

export function buildContext({ room, messages, steps, stepIndex, phase, round = 1, member, members, maxChars = DEFAULT_MAX_CONTEXT_CHARS, materialsBudget = DEFAULT_MATERIALS_BUDGET }) {
  const pinned = [];
  pinned.push({ role: 'user', name: '用户', content: `会议议题：${room.topic}`, pinned: true });
  const materialsSlot = pinned.length; // 资料在知道其他内容有多大之后再装入
  const card = messages.find(m => m.stepKey === 'topic' && m.kind === 'member' && done(m));
  if (card && phase !== 'topic') {
    const mod = members.get(card.memberId);
    pinned.push({ role: card.memberId === member.id ? 'assistant' : 'user', name: `议题卡（主控 ${mod?.name || card.name} 整理）`, content: card.content, pinned: true });
  }

  let body = [];
  let required = []; // 本阶段必需的发言：截断时一定保留
  if (room.mode === 'chat' || phase === 'chat' || phase === 'summary') {
    body = messages.filter(m => done(m) && (m.kind === 'user' || m.kind === 'member'));
  } else if (phase === 'topic' || phase === 'propose') {
    body = [];
  } else if (phase === 'critique') {
    body = required = latestProposals(messages, steps, stepIndex);
  } else if (phase === 'revise') {
    const critKey = `critique:${round}`;
    const critIdx = steps.findIndex(s => s.key === critKey);
    body = required = [
      ...latestProposals(messages, steps, critIdx < 0 ? stepIndex : critIdx),
      ...messages.filter(m => m.kind === 'member' && done(m) && m.stepKey === critKey),
    ];
  } else if (phase === 'resolve') {
    body = messages.filter(m => m.kind === 'member' && done(m) && m.stepKey && m.stepKey !== 'topic' && m.stepKey !== 'resolve');
    required = latestProposals(messages, steps, stepIndex);
  }
  const requiredIds = new Set(required.map(m => m.id));
  if (!(room.mode === 'chat' || phase === 'chat' || phase === 'summary')) {
    const ids = new Set(body.map(m => m.id));
    body = body.concat(messages.filter(m => isExtra(m) && !ids.has(m.id)));
  }
  body.sort((a, b) => a.seq - b.seq);

  const others = room.memberIds.filter(id => id !== member.id).map(id => members.get(id)).filter(Boolean);
  const instr = phaseInstruction({ phase, round, member, room, others });
  const final = {
    role: 'user', name: '主持流程', pinned: true,
    content: `【当前阶段：${phaseTitle(phase, round, room.rounds)}】\n请你（${member.name}）发言。\n${instr}\n字数上限：${member.maxChars} 字。`,
  };
  const bodyEntries = body.map(m => ({ ...entryFor(m, member, members), pinned: requiredIds.has(m.id) }));
  // 资料预算：不超过设定值，也不超过"总预算减去其他钉住内容和必需发言"之后剩下的部分（至少留 4000 字）
  let materialsInfo = null;
  if (room.materials?.length) {
    const fixed = [...pinned, ...bodyEntries.filter(e => e.pinned), final].reduce((n, e) => n + entrySize(e), 0);
    const budget = Math.min(materialsBudget, Math.max(4000, maxChars - fixed - 200));
    const packed = packMaterials(room.materials, budget);
    materialsInfo = packed.truncated;
    pinned.splice(materialsSlot, 0, { role: 'user', name: '资料库', pinned: true, content: packed.text });
  }
  const entries = truncate([...pinned, ...bodyEntries, final], maxChars);
  return {
    system: systemPrompt({ member, room, members }),
    transcript: entries.map(({ role, name, content }) => ({ role, name, content })),
    materialsTruncated: materialsInfo,
  };
}
