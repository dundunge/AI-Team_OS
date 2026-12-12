// 读取 .env（零依赖），并提供打码工具：任何密钥都不能出现在 API 响应和日志里。
import { readFileSync, existsSync } from 'node:fs';

export function parseDotenv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

// .env 的值优先于进程环境变量里同名的空值；进程里已有非空值时保留进程里的。
export function loadEnv(file, base = process.env) {
  const env = { ...base };
  if (file && existsSync(file)) {
    for (const [k, v] of Object.entries(parseDotenv(readFileSync(file, 'utf8')))) {
      if (!env[k]) env[k] = v;
    }
  }
  return env;
}

const secrets = new Set();

export function registerSecret(value) {
  if (typeof value === 'string' && value.length >= 6) secrets.add(value);
}

export function clearSecrets() { secrets.clear(); }

// 常见的密钥形态，即使没注册过也打码
const KEY_PATTERNS = [
  /\bsk-[A-Za-z0-9_\-]{8,}/g,
  /\bxai-[A-Za-z0-9_\-]{8,}/g,
  /(Bearer\s+)[A-Za-z0-9._\-]{8,}/gi,
];

export function redact(input) {
  if (input == null) return input;
  let s = typeof input === 'string' ? input : JSON.stringify(input);
  for (const sec of secrets) s = s.split(sec).join('***');
  for (const re of KEY_PATTERNS) s = s.replace(re, (m, p1) => (typeof p1 === 'string' ? p1 + '***' : '***'));
  return s;
}

// 流式输出用：除了整体打码，还要遮住末尾"像某个 key 开头"的半截，
// 否则 key 被拆在两个片段里时，前一个片段会先把 key 的前半截发出去
// 对外输出的消息内容统一走这里：正在流式输出的内容要遮住末尾的 key 前缀，
// 已经完成的内容整体打码。房间详情、消息查询、SSE 三个出口都调用它。
export function redactContent(input, streaming = false) {
  return streaming ? redactStreaming(input) : redact(input);
}

// 中断和不完整消息即使已经收尾，也可能以密钥前缀结束。
// 兼容旧版截断提示：先打码提示前的正文，保持旧消息只在输出时处理。
export function redactMessageContent(message) {
  const partial = ['streaming', 'aborted', 'error'].includes(message.status) || !!message.incomplete;
  const content = message.content;
  if (partial) {
    const marker = content.match(/\n\n……（超出字数上限 [^\n]*字已截断）$/);
    if (marker) return redactStreaming(content.slice(0, marker.index)) + marker[0];
  }
  return redactContent(content, partial);
}

export function redactStreaming(input) {
  let s = redact(input);
  for (const sec of secrets) {
    for (let k = Math.min(sec.length - 1, s.length); k >= 4; k--) {
      if (s.endsWith(sec.slice(0, k))) { s = s.slice(0, -k) + '***'; break; }
    }
  }
  return s;
}

export const log = {
  info: (...a) => console.log(redact(a.map(String).join(' '))),
  warn: (...a) => console.warn(redact(a.map(String).join(' '))),
  error: (...a) => console.error(redact(a.map(x => (x instanceof Error ? x.stack || x.message : String(x))).join(' '))),
};
