// OpenAI Chat Completions 协议：DeepSeek 官方 / 第三方，以及支持该协议的 GPT 中转。
import { joinUrl, parseSSE, postJson, isEventStream, requireHttpConfig, httpStatus } from './http-util.mjs';
import { SpeakError } from './errors.mjs';
import { labeled } from './label.mjs';

// 每段内容前加【发言者 · 阶段】（和 CLI 成员同一格式）；连续同角色的发言合并时标签保留，
// 这样既不会触发部分服务端"不能有连续 user 消息"的限制，也不会丢掉谁说了什么
export function toChatMessages(system, transcript, selfName) {
  const msgs = [];
  if (system) msgs.push({ role: 'system', content: system });
  for (const t of transcript) {
    const role = t.role === 'assistant' ? 'assistant' : 'user';
    const content = labeled(t, selfName);
    const last = msgs[msgs.length - 1];
    if (last && last.role === role && role !== 'system') last.content += '\n\n' + content;
    else msgs.push({ role, content });
  }
  return msgs;
}

export async function speak({ member, system, transcript, signal, onDelta }) {
  requireHttpConfig(member);
  const who = member.name;
  const { res, done, wrap } = await postJson({
    url: joinUrl(member.baseUrl, '/chat/completions'),
    // 只有模型声明了推理档位、且选了一个会发送值的档位时，才带 reasoning_effort
    body: { model: member.model, messages: toChatMessages(system, transcript, member.name), stream: true, ...(member.effort ? { reasoning_effort: member.effort } : {}) },
    apiKey: member.apiKey, signal, timeoutMs: member.timeoutSec * 1000, who,
  });
  let text = '';
  let usage;
  let finish = null;   // finish_reason
  let sawDone = false; // 收到 [DONE]
  try {
    if (!isEventStream(res)) {
      const j = await res.json();
      text = j?.choices?.[0]?.message?.content ?? '';
      finish = j?.choices?.[0]?.finish_reason ?? 'stop';
      usage = j?.usage;
      if (text) onDelta?.(text);
    } else {
      for await (const ev of parseSSE(res.body)) {
        if (ev.data === '[DONE]') { sawDone = true; break; }
        let j;
        try { j = JSON.parse(ev.data); } catch { continue; }
        if (j.error) throw new SpeakError('http_5xx', `${who} 流式返回错误：${j.error.message || JSON.stringify(j.error)}`);
        const d = j.choices?.[0]?.delta?.content;
        if (d) { text += d; onDelta?.(d); }
        if (j.choices?.[0]?.finish_reason) finish = j.choices[0].finish_reason;
        if (j.usage) usage = j.usage;
      }
    }
  } catch (e) { throw wrap(e); } finally { done(); }
  if (!text.trim()) throw new SpeakError('empty', `${who} 返回了空内容`);
  // 回复不完整：保留文字，但标出来（引擎会把这条发言标成"不完整"）
  let incomplete = null;
  if (finish === 'length') incomplete = 'length';
  else if (finish === 'content_filter') incomplete = 'content_filter';
  else if (!finish && !sawDone) incomplete = 'stream_ended';
  return { text, usage, incomplete };
}

export const status = httpStatus;
