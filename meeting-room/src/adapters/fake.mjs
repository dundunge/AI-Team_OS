// 测试专用的假成员：不调用任何模型。只在测试里，或设置 MEETING_FAKE_MEMBERS=1 时出现。
// 回复内容根据阶段说明生成，并逐字流式输出，方便验证看板。
import { SpeakError } from './errors.mjs';

const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(new SpeakError('aborted', '发言已中止')); }, { once: true });
});

// 派活群里的假主持人：第一轮给名单里每人派一个任务（动手成员排在动脑成员之后），结果回来后收尾
function fakeHost(member, system, transcript) {
  const roster = [...String(system || '').matchAll(/^- (.+?)｜(动脑|动手)/gm)].map(m => ({ name: m[1], kind: m[2] }));
  const hasResults = transcript.some(t => /· 任务 t\d+/.test(t.name || ''));
  if (hasResults || !roster.length) return `（${member.name}）大家的结果都回来了。结论：先按得票最高的点子做一个最小版本；还没解决的是美术风格，需要你拍板。`;
  const next = Number((transcript.at(-1)?.content.match(/下一个任务编号：t(\d+)/) || [])[1] || 1);
  const thinkers = roster.filter(r => r.kind === '动脑');
  const tasks = roster.map(r => ({
    to: r.name, title: r.kind === '动脑' ? '各提 3 个点子' : '做出最小原型',
    task: r.kind === '动脑' ? '请给出 3 个差别很大的点子，每个一句话。' : '按前面的点子，在工作目录里做一个能打开的 index.html。',
    after: r.kind === '动脑' ? [] : thinkers.map((_, i) => `t${next + i}`),
  }));
  return `（${member.name}）这一轮先让动脑的成员各出点子，再让动手的成员做一个最小原型。\n\n\`\`\`dispatch\n${JSON.stringify(tasks, null, 2)}\n\`\`\``;
}

export function fakeReply(member, transcript, system) {
  const last = transcript[transcript.length - 1]?.content || '';
  if (last.startsWith('【主持人回合】')) return fakeHost(member, system, transcript);
  if (last.startsWith('【任务 ')) return `（${member.name}）任务完成：\n\n1. 摸鱼小站\n2. 晚风合成\n3. 下班喵`;
  const phase = (last.match(/【当前阶段：([^】]+)】/) || [])[1] || '自由发言';
  const names = ['摸鱼小站', '晚风合成', '下班喵', '泡泡解压', '慢慢农场'];
  const pick = names.map((n, i) => names[(i + member.id.length) % names.length]);
  switch (true) {
    case phase.includes('议题卡'):
      return `**问题**：${(transcript.find(t => t.name === '用户')?.content || '').slice(0, 60)}\n\n**约束**：名字 2–4 个字，好记\n\n**不讨论**：美术和玩法细节\n\n**评判标准**：好记、有放松感、不撞名`;
    case phase.includes('背靠背'):
      return `我的方案（${member.name}）：\n\n1. ${pick[0]}\n2. ${pick[1]}\n3. ${pick[2]}\n4. ${pick[3]}\n5. ${pick[4]}\n\n理由：都带"慢"和"轻"的感觉。`;
    case phase.includes('挑刺'):
      return `- 问题 1：有的名字太长\n- 问题 2：有两个和现有产品撞名风险\n- 问题 3：缺少一个英文名\n- 值得借鉴：用动物形象很亲切`;
    case phase.includes('修订'):
      return `修订后（${member.name}）：${pick.slice(0, 5).join('、')}。改动：删掉了撞名的，补了一个英文名 Slowly。`;
    case phase.includes('决议'):
      return `## 已达成共识\n- 名字要短、有放松感\n\n## 仍有分歧\n- 要不要英文名（GPT 赞成，DeepSeek 反对）\n\n## 需要用户拍板\n- 最终从「下班喵」「晚风合成」里选一个`;
    default:
      return `（${member.name}）收到，我的看法是：先定评判标准再讨论。`;
  }
}

export async function speak({ member, system, transcript, signal, onDelta }) {
  if (member.fakeFail) throw new SpeakError('http_5xx', `${member.name} 调用失败（HTTP 500）：假成员按配置故意失败`);
  const text = fakeReply(member, transcript, system);
  const delay = member.fakeDelayMs ?? 15;
  for (let i = 0; i < text.length; i += 4) {
    await sleep(delay, signal);
    onDelta?.(text.slice(i, i + 4));
  }
  // 测试用：让假成员在背靠背提案阶段返回"不完整"的回复
  const incomplete = member.fakeIncomplete && /背靠背/.test(transcript.at(-1)?.content || '') ? 'length' : null;
  return { text, incomplete };
}

export function status() { return { configured: true, label: '假成员（测试）' }; }
