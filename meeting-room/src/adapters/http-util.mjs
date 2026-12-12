// OpenAI 兼容 HTTP 适配器共用：发请求、超时与中止、SSE 解析、错误翻译。
import { SpeakError } from './errors.mjs';
import { redact } from '../env.mjs';

export function joinUrl(base, path) {
  return base.replace(/\/+$/, '') + path;
}

// 按 SSE 规范把字节流切成事件：空行分隔，data: 可多行
export async function* parseSSE(body) {
  const decoder = new TextDecoder();
  let buf = '';
  let event = null;
  let data = [];
  const flush = function* () {
    if (data.length) yield { event: event || 'message', data: data.join('\n') };
    event = null; data = [];
  };
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      let line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') { yield* flush(); continue; }
      if (line.startsWith(':')) continue;
      const c = line.indexOf(':');
      const field = c < 0 ? line : line.slice(0, c);
      let value = c < 0 ? '' : line.slice(c + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
  }
  buf += decoder.decode();
  if (buf.trim()) {
    for (const line of buf.split(/\r?\n/)) if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  yield* flush();
}

function redirectError(res, who) {
  let to = res.headers.get('location') || '';
  try { to = new URL(to, res.url).origin; } catch {}
  return new SpeakError('redirect', `${who} 调用失败：上游返回了重定向（HTTP ${res.status}${to ? '，指向 ' + to : ''}）。为防止会议内容被转发到别的主机，没有跟随。请在成员面板点「配置」把 API 地址改成正确的地址`, { status: res.status });
}

function httpError(status, bodyText, who) {
  let detail = bodyText;
  try {
    const j = JSON.parse(bodyText);
    detail = j?.error?.message || j?.message || j?.error || bodyText;
    if (typeof detail !== 'string') detail = JSON.stringify(detail);
  } catch {}
  detail = redact(String(detail || '').slice(0, 300));
  const hint =
    status === 401 || status === 403 ? 'API key 无效或没有权限，请在成员面板点「配置」检查 key' :
    status === 404 ? '地址或模型不存在，请在成员面板点「配置」检查 API 地址（是否需要 /v1）和模型名' :
    status === 429 ? '请求太频繁或额度用完' :
    status >= 500 ? '服务端错误' : '请求被拒绝';
  return new SpeakError(status >= 500 ? 'http_5xx' : 'http_4xx', `${who} 调用失败（HTTP ${status}）：${hint}。${detail ? '详情：' + detail : ''}`, { status });
}

// 发 POST，返回 Response；负责超时和中止的区分
export async function postJson({ url, body, apiKey, signal, timeoutMs, who }) {
  const timeoutCtl = new AbortController();
  const timer = setTimeout(() => timeoutCtl.abort(new Error('timeout')), timeoutMs);
  const sig = signal ? AbortSignal.any([signal, timeoutCtl.signal]) : timeoutCtl.signal;
  const wrap = (e) => {
    if (signal?.aborted) return new SpeakError('aborted', `${who} 的发言已中止`);
    if (timeoutCtl.signal.aborted) return new SpeakError('timeout', `${who} 超时（${Math.round(timeoutMs / 1000)} 秒没有完成）`);
    if (e instanceof SpeakError) return e;
    return new SpeakError('network', `${who} 网络错误：${e?.cause?.code || e?.message || e}`);
  };
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream, application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: sig,
      redirect: 'manual', // 不跟随重定向：307/308 会把会议正文原样转发到别的主机
    });
  } catch (e) { clearTimeout(timer); throw wrap(e); }
  if (res.status >= 300 && res.status < 400) {
    clearTimeout(timer);
    throw redirectError(res, who);
  }
  if (!res.ok) {
    let text = '';
    try { text = await res.text(); } catch {}
    clearTimeout(timer);
    throw httpError(res.status, text, who);
  }
  return { res, done: () => clearTimeout(timer), wrap };
}

export function isEventStream(res) {
  return (res.headers.get('content-type') || '').includes('text/event-stream');
}

// 缺哪项就说哪项；面板在前，.env 放在括号里作为备选
function missingConfig(member) {
  const items = [], envs = [];
  if (!member.baseUrl) { items.push('API 地址'); if (member.baseUrlEnv) envs.push(member.baseUrlEnv); }
  if (!member.apiKey) { items.push('API key'); if (member.apiKeyEnv) envs.push(member.apiKeyEnv); }
  if (!member.model) { items.push('模型'); if (member.modelEnv) envs.push(member.modelEnv); }
  if (!items.length) return null;
  return `点「配置」填写 ${items.join('、')}${envs.length ? `（也可以写在 .env 的 ${envs.join('、')} 里）` : ''}`;
}

export function requireHttpConfig(member) {
  const m = missingConfig(member);
  if (m) throw new SpeakError('not_configured', `${member.name} 未配置：请在成员面板${m}`);
}

export function httpStatus(member) {
  const m = missingConfig(member);
  return m ? { configured: false, label: '未配置', hint: m } : { configured: true, label: '已配置' };
}

// GET {base}/models，返回模型 id 列表（"获取可用模型"）
export async function listModels({ baseUrl, apiKey, timeoutMs = 20000 }) {
  let res;
  try {
    res = await fetch(joinUrl(baseUrl, '/models'), {
      headers: { accept: 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    });
  } catch (e) {
    throw new SpeakError('network', `获取模型列表失败：${e?.name === 'TimeoutError' ? '超时' : (e?.cause?.code || e?.message || e)}`);
  }
  if (res.status >= 300 && res.status < 400) throw redirectError(res, '获取模型列表');
  const text = await res.text();
  if (!res.ok) throw httpError(res.status, text, '获取模型列表');
  let j;
  try { j = JSON.parse(text); } catch { throw new SpeakError('bad_output', '获取模型列表失败：返回的不是 JSON'); }
  const arr = Array.isArray(j) ? j : (j.data || j.models || []);
  return [...new Set(arr.map(x => (typeof x === 'string' ? x : x?.id || x?.name)).filter(Boolean))].sort();
}
