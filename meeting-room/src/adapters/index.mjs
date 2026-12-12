// 适配器注册表：所有成员实现同一个 speak() 接口，主控也只是一个成员。
import * as openaiChat from './openai-chat.mjs';
import * as openaiResponses from './openai-responses.mjs';
import * as claudeCli from './claude-cli.mjs';
import * as grokCli from './grok-cli.mjs';
import * as codexCli from './codex-cli.mjs';
import * as fake from './fake.mjs';
import { SpeakError } from './errors.mjs';

export const adapters = {
  'openai-chat': openaiChat,
  'openai-responses': openaiResponses,
  'claude-cli': claudeCli,
  'grok-cli': grokCli,
  'codex-cli': codexCli,
  fake,
};

export function getAdapter(name) {
  const a = adapters[name];
  if (!a) throw new SpeakError('bad_config', `未知的适配器类型：${name}`);
  return a;
}

// speak({ member, system, transcript, signal, onDelta }) -> Promise<{ text, usage? }>
export async function speak(opts) {
  const a = getAdapter(opts.member.adapter);
  try {
    const r = await a.speak(opts);
    a.noteAuth?.(true);
    return r;
  } catch (e) {
    if (e?.code === 'not_logged_in') a.noteAuth?.(false, e);
    if (e instanceof SpeakError) throw e;
    throw new SpeakError('internal', `${opts.member.name} 出错：${e?.message || e}`);
  }
}

export function memberStatus(member) {
  try { return getAdapter(member.adapter).status(member); }
  catch (e) { return { configured: false, label: '配置错误', hint: e.message }; }
}

export { SpeakError };
