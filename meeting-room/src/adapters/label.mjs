// 发言者标签：所有适配器都用同一种格式，让每个模型都知道哪句话是谁、在哪个阶段说的。
// entry.name 由 transcript.mjs 生成，形如"GPT · 第 1 阶段 · 背靠背提案"或"用户插话"。

export function speakerLabel(t, selfName) {
  if (t.role === 'assistant') return `你（${t.name || selfName}）之前的发言`;
  return t.name || '用户';
}

export function labeled(t, selfName) {
  return `【${speakerLabel(t, selfName)}】\n${t.content}`;
}
