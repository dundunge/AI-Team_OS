// OpenAI Responses 协议（Codex 的 wire_api = "responses"），用于 GPT 中转。
import { joinUrl, parseSSE, postJson, isEventStream, requireHttpConfig, httpStatus } from './http-util.mjs';
import { SpeakError } from './errors.mjs';
import { labeled } from './label.mjs';

// 和 Chat 协议一样：每段带【发言者 · 阶段】标签，合并连续同角色发言时保留标签
export function toResponsesInput(transcript, selfName) {
  const input = [];
  for (const t of transcript) {
    const role = t.role === 'assistant' ? 'assistant' : 'user';
    const content = labeled(t, selfName);
    const last = input[input.length - 1];
    if (last && last.role === role) last.content += '\n\n' + content;
    else input.push({ role, content });
  }
  return input;
}

function outputText(resp) {
  if (typeof resp?.output_text === 'string') return resp.output_text;
  let s = '';
  for (const item of resp?.output || []) {
    for (const c of item.content || []) if (c.type === 'output_text' && c.text) s += c.text;
  }
  return s;
}

export async function speak({ member, system, transcript, signal, onDelta }) {
  requireHttpConfig(member);
  const who = member.name;
  const { res, done, wrap } = await postJson({
    url: joinUrl(member.baseUrl, '/responses'),
    body: { model: member.model, instructions: system, input: toResponsesInput(transcript, member.name), stream: true, store: false, ...(member.effort ? { reasoning: { effort: member.effort } } : {}) },
    apiKey: member.apiKey, signal, timeoutMs: member.timeoutSec * 1000, who,
  });
  let text = '';
  let usage;
  let incomplete = null;
  try {
    if (!isEventStream(res)) {
      const j = await res.json();
      text = outputText(j);
      usage = j?.usage;
      // 非流式也要按终态判断：failed / cancelled 不能因为带了部分文字就当成功
      if (j?.status === 'failed' || j?.status === 'cancelled' || j?.status === 'canceled') {
        const msg = j?.error?.message || j?.incomplete_details?.reason || j.status;
        throw new SpeakError('http_5xx', `${who} 生成失败：${msg}`);
      }
      if (j?.status === 'incomplete') incomplete = j.incomplete_details?.reason || 'incomplete';
      else if (Object.hasOwn(j, 'status') && j.status !== 'completed') {
        throw new SpeakError('http_5xx', `${who} 返回了非成功状态：${String(j.status)}`);
      }
      if (text) onDelta?.(text);
    } else {
      let finalText = '';
      let completed = false;
      for await (const ev of parseSSE(res.body)) {
        if (ev.data === '[DONE]') break;
        let j;
        try { j = JSON.parse(ev.data); } catch { continue; }
        const type = j.type || ev.event;
        if (type === 'response.output_text.delta' && j.delta) { text += j.delta; onDelta?.(j.delta); }
        else if (type === 'response.completed') { completed = true; usage = j.response?.usage; finalText = outputText(j.response); }
        else if (type === 'response.incomplete' && text) {
          // 已经有部分文字：保留，但标成不完整
          incomplete = j.response?.incomplete_details?.reason || 'incomplete';
          usage = j.response?.usage;
          completed = true;
        } else if (type === 'response.failed' || type === 'response.cancelled' || type === 'response.canceled' || (type === 'response.incomplete' && !text)) {
          const msg = j.response?.error?.message || j.response?.incomplete_details?.reason || type;
          throw new SpeakError('http_5xx', `${who} 生成失败：${msg}`);
        } else if (type === 'error') {
          throw new SpeakError('http_5xx', `${who} 流式返回错误：${j.message || j.error?.message || JSON.stringify(j)}`);
        }
      }
      if (!text && finalText) { text = finalText; onDelta?.(finalText); }
      if (!completed && !incomplete) incomplete = 'stream_ended'; // 流中途断开，没有收到 completed
    }
  } catch (e) { throw wrap(e); } finally { done(); }
  if (!text.trim()) throw new SpeakError('empty', `${who} 返回了空内容`);
  return { text, usage, incomplete };
}

export const status = httpStatus;
