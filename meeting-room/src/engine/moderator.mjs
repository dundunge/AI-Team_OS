// 主控策略接口（可替换）：
//   next(roomState) -> { action: 'ask', memberIds, phase, round, instruction }
//                    | { action: 'summarize' } | { action: 'wait_user' } | { action: 'done' }
// 持有主控身份的成员由 room.moderatorId 指定，任何成员都可以当主控。
// 以后可以加 LLMModerator（让主控模型自己决定下一步点谁），接口不变。
import { phaseInstruction } from './prompts.mjs';

export function buildSteps(rounds = 1) {
  const steps = [{ key: 'topic', phase: 'topic', round: 1 }, { key: 'propose', phase: 'propose', round: 1 }];
  for (let r = 1; r <= Math.max(1, rounds); r++) {
    steps.push({ key: `critique:${r}`, phase: 'critique', round: r });
    steps.push({ key: `revise:${r}`, phase: 'revise', round: r });
  }
  steps.push({ key: 'resolve', phase: 'resolve', round: 1 });
  return steps;
}

export class ProtocolModerator {
  next({ room }) {
    const flow = room.flow;
    if (flow.status !== 'running') return { action: 'wait_user' };
    const steps = buildSteps(room.rounds);
    const step = steps[flow.stepIndex];
    if (!step) return { action: 'done' };
    if (step.phase === 'resolve') return { action: 'summarize', phase: 'resolve', step };
    const memberIds = step.phase === 'topic' ? [room.moderatorId] : [...room.memberIds];
    return {
      action: 'ask', memberIds, phase: step.phase, round: step.round, step,
      instruction: phaseInstruction({ phase: step.phase, round: step.round, room, others: [] }),
    };
  }
}

export const moderators = { protocol: ProtocolModerator };
export function createModerator(kind = 'protocol') {
  const M = moderators[kind] || ProtocolModerator;
  return new M();
}
