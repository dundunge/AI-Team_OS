// 系统提示词与各阶段说明。所有成员共用发言规则，人设来自 members.json。

export const PHASES = {
  topic:    { n: 0, label: '议题卡' },
  propose:  { n: 1, label: '背靠背提案' },
  critique: { n: 2, label: '交叉挑刺' },
  revise:   { n: 3, label: '修订' },
  resolve:  { n: 4, label: '决议' },
  chat:     { n: null, label: '自由群聊' },
  summary:  { n: null, label: '主控总结' },
};

export function phaseTitle(phase, round, rounds) {
  const p = PHASES[phase];
  if (!p) return phase;
  const r = (phase === 'critique' || phase === 'revise') && rounds > 1 ? `（第 ${round} 轮）` : '';
  return p.n == null ? p.label : `第 ${p.n} 阶段 · ${p.label}${r}`;
}

export const COMMON_RULES = [
  '不客套，不复述别人的话。',
  '同意或反对都要给出理由；没有把握时直说。',
  '引用别人的观点时，写明是谁说的（例如"GPT 提到……"）。',
  '遵守字数上限。',
  '你只能输出文字：不能调用工具、读写文件、联网或执行代码。',
  '用中文回答，可以用简单的 Markdown（标题、列表、粗体）。',
];

export function systemPrompt({ member, room, members }) {
  const roster = room.memberIds
    .map(id => members.get(id)).filter(Boolean)
    .map(m => `- ${m.name}${m.id === room.moderatorId ? '（主控）' : ''}`).join('\n');
  const mod = members.get(room.moderatorId);
  return [
    `你是 ${member.name}，正在参加一场多模型的${room.mode === 'chat' ? '群聊讨论' : '头脑风暴会'}，会议名称是"${room.title}"。`,
    mod && mod.id !== member.id ? `本场主控是 ${mod.name}。` : (mod ? '本场由你担任主控。' : ''),
    '参会成员：',
    roster || '- （无）',
    '',
    '你的角色：',
    member.persona || '正常参与讨论。',
    '',
    '所有成员共用的发言规则：',
    ...COMMON_RULES.map((r, i) => `${i + 1}. ${r}`),
    '',
    `本次发言不超过 ${member.maxChars} 字。`,
  ].filter(s => s !== '').join('\n');
}

export function phaseInstruction({ phase, round, member, room, others }) {
  const otherNames = others.map(m => m.name).join('、') || '其他成员';
  switch (phase) {
    case 'topic':
      return '你是主控。请把用户的问题整理成"议题卡"：\n1. 复述问题（一两句）\n2. 列出约束条件\n3. 列出本次不讨论的范围\n4. 列出判断方案好坏的标准\n不要给出你自己的方案。';
    case 'propose':
      return '请独立提出一个完整方案。你看不到其他人的方案，这是背靠背环节。方案要具体、可执行，并简要说明理由。';
    case 'critique':
      return `请逐个审视其他成员（${otherNames}）的方案。对每一个方案：至少指出 3 个具体问题，再说 1 个值得借鉴的点。不许空泛地夸，不要评价你自己的方案。${round > 1 ? `这是第 ${round} 轮挑刺，针对的是上一轮修订后的方案。` : ''}`;
    case 'revise':
      return '请根据大家的挑刺修订你自己的方案。可以合并别人方案里的好点子（注明来自谁）。最后用一小段说明"改了什么、为什么改、哪些批评你不接受及理由"。';
    case 'resolve':
      return '你是主控。请根据全部讨论写出决议，严格分三栏：\n## 已达成共识\n## 仍有分歧（列出各方及其理由）\n## 需要用户拍板\n不要偏袒你自己的方案。';
    case 'summary':
      return '你是主控。请总结目前的群聊：大家的主要观点（注明是谁）、已有共识、仍有分歧、建议下一步。';
    case 'chat':
    default:
      return '请回应用户最新的发言（以及其他成员说过的相关内容）。';
  }
}
