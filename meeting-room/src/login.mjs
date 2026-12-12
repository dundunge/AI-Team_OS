// 订阅账号登录：只通过各家的官方命令行（OAuth 流程由 CLI 完成，会议室不碰 token）。
// 事件模型参照 DSH llm-pi-ai/login.ts：登录过程中用 notify({message, url, code}) 告诉用户要打开的链接和设备码；
// 需要用户输入时用 prompt({kind, message}) 提问；整个流程可以取消，有超时。
// 安全：CLI 的输出只在服务端解析。浏览器只拿到解析出的网址（限官方域名）、设备码和我们自己写的固定文案，
// 原始输出既不转发，也不写日志——里面可能有 token。
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

// 允许展示给用户的登录网址域名
const ALLOWED_HOSTS = ['claude.ai', 'claude.com', 'anthropic.com', 'openai.com', 'chatgpt.com', 'x.ai', 'grok.com'];
export const stripAnsi = s => String(s).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');

export function allowedUrl(u) {
  try {
    const url = new URL(u);
    if (url.protocol !== 'https:') return false;
    return ALLOWED_HOSTS.some(h => url.hostname === h || url.hostname.endsWith('.' + h));
  } catch { return false; }
}

// 设备码：形如 ABCD-EFGH / ABCD-12345，常见于 "code" 那一行或紧跟在它后面的行
const CODE_RE = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,6})\b/;
// CLI 在等人输入（Claude 有时要求把网页上的代码粘贴回来）
// 只有以冒号/尖括号结尾的"请输入代码"才算等人输入；
// 设备码流程里的 "Enter this one-time code (expires in 15 minutes)" 不是提问。
const PROMPT_RE = /(paste|enter|输入|粘贴).{0,80}[:：>]\s*$/i;

// 浏览器授权：官方 CLI 在本机起一个回调服务，授权后浏览器跳到
// http://127.0.0.1:<port>/auth/callback?code=…&state=…。
// 如果浏览器和会议室不在同一台机器，用户可以把这个地址粘回面板，由服务端转交给本机 CLI。
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
function callbackInfo(authUrl) {
  try {
    const u = new URL(authUrl);
    const redirect = new URL(u.searchParams.get('redirect_uri') || '');
    if (redirect.protocol !== 'http:' || !LOOPBACK.has(redirect.hostname)) return null;
    return { base: redirect.origin, path: redirect.pathname || '/auth/callback', state: u.searchParams.get('state') || '' };
  } catch { return null; }
}

export class LoginManager {
  constructor({ timeoutMs = 10 * 60 * 1000, urlIdleMs = 1000, onFinish } = {}) {
    this.timeoutMs = timeoutMs;
    this.urlIdleMs = urlIdleMs;
    this.onFinish = onFinish; // (session) => 成功后刷新状态
    this.sessions = new Map();
  }

  // spec: { providerId, bin, args, env, cwd, hint, manualCallback }
  start(spec) {
    for (const s of this.sessions.values()) {
      if (s.providerId === spec.providerId && !s.done) this.cancel(s.id); // 同一个服务商只保留一次登录
    }
    const id = 'login-' + randomBytes(6).toString('hex');
    const s = {
      id, providerId: spec.providerId, state: 'starting', notices: [], prompt: null, error: '', done: false,
      startedAt: Date.now(), child: null, buf: '', timer: null, urlTimer: null, codes: new Set(), urls: new Set(),
      manualCallback: !!spec.manualCallback, callback: null, callbackSubmitted: false,
    };
    this.sessions.set(id, s);
    if (spec.hint) s.notices.push({ message: spec.hint });
    let child;
    try {
      child = spawn(spec.bin, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      this.#finish(s, 'failed', `无法启动命令行：${e.code || e.message}`);
      return this.view(id);
    }
    s.child = child;
    s.state = 'waiting';
    s.notices.push({ message: '正在启动官方命令行的登录流程…' });
    const onData = d => this.#parse(s, d.toString());
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.stdin.on('error', () => {});
    child.on('error', e => this.#finish(s, 'failed', e.code === 'ENOENT' ? '找不到命令行程序' : '命令行启动失败'));
    child.on('close', code => {
      if (s.done) return;
      if (code === 0) this.#finish(s, 'success', '');
      else this.#finish(s, 'failed', `登录没有成功（命令行退出码 ${code}）。可以重试；如果一直失败，也可以在终端里运行官方命令登录。`);
    });
    s.timer = setTimeout(() => {
      if (s.done) return;
      this.#kill(s);
      this.#finish(s, 'timeout', `登录超时（${Math.round(this.timeoutMs / 60000) || 1} 分钟内没有完成），已取消。`);
    }, this.timeoutMs);
    s.timer.unref?.();
    return this.view(id);
  }

  #parse(s, chunk) {
    if (s.done) return;
    s.buf += stripAnsi(chunk);
    if (s.buf.length > 20000) s.buf = s.buf.slice(-20000);
    clearTimeout(s.urlTimer);
    s.urlTimer = null;
    this.#scanUrls(s);
    const lines = s.buf.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(CODE_RE);
      if (!m || s.codes.has(m[1])) continue;
      const near = [lines[i - 1] || '', lines[i - 2] || '', lines[i]].join(' ');
      if (/code|代码|验证码/i.test(near)) {
        s.codes.add(m[1]);
        // 网址已经单独通知过，这里不再重复；设备码单独一条，方便复制
        s.notices.push({ message: '在验证页面输入这个设备码完成登录：', code: m[1] });
      }
    }
    const tail = lines.at(-1) || lines.at(-2) || '';
    if (!s.prompt && PROMPT_RE.test(tail)) {
      s.prompt = { kind: 'text', message: '命令行在等你输入网页上显示的代码，请粘贴到这里：', placeholder: '粘贴代码' };
      s.state = 'prompt';
    }
  }

  #scanUrls(s, idle = false) {
    for (const m of s.buf.matchAll(/https:\/\/[^\s"'<>`)\]]+/g)) {
      const raw = m[0];
      const next = s.buf[m.index + raw.length];
      if (next === undefined && !idle) {
        s.urlTimer = setTimeout(() => {
          s.urlTimer = null;
          if (!s.done) this.#scanUrls(s, true);
        }, this.urlIdleMs);
        s.urlTimer.unref?.();
        continue;
      }
      // 正则的结束符（括号、引号等）和空白都表示网址已完整。
      const url = raw.replace(/[.,;]+$/, '');
      if (!allowedUrl(url)) continue;
      if (!s.urls.has(url)) {
        // 停顿时记录的短网址后来补齐：原位替换通知，保持只有一条。
        const shorter = [...s.urls].find(old => url.startsWith(old));
        if (shorter) {
          s.urls.delete(shorter);
          const notice = s.notices.find(n => n.url === shorter);
          if (notice) notice.url = url;
        } else if ([...s.urls].some(old => old.startsWith(url))) continue;
        else s.notices.push({ message: '请打开这个网址继续登录：', url });
        s.urls.add(url);
      }
      if (s.manualCallback) {
        const info = callbackInfo(url);
        if (info) s.callback = info;
      }
    }
  }

  answer(id, text) {
    const s = this.sessions.get(id);
    if (!s || s.done || !s.child) throw new Error('这次登录已经结束');
    const v = String(text ?? '').trim();
    if (!v || v.length > 4000 || /[\r\n]/.test(v)) throw new Error('请输入一行代码');
    s.child.stdin.write(v + '\n');
    s.prompt = null;
    s.state = 'waiting';
    s.notices.push({ message: '已提交，正在等待命令行确认…' });
    return this.view(id);
  }

  // 浏览器授权失败时，用户把浏览器地址栏里的回调地址粘回来。
  // 只把 code/state 转交给这次登录记录里的本机 CLI，不请求用户给的任意地址（防 SSRF）。
  async submitCallback(id, input) {
    const s = this.sessions.get(id);
    if (!s || s.done || !s.child) throw new Error('这次登录已经结束');
    if (!s.manualCallback) throw new Error('这种登录方式不需要手动回调');
    if (!s.callback) throw new Error('还没有拿到授权网址，请稍等一两秒再试');
    const raw = String(input ?? '').trim();
    if (!raw || raw.length > 8192 || /[\r\n]/.test(raw)) throw new Error('请粘贴浏览器地址栏里的完整回调地址（一行）');
    let u;
    try { u = new URL(raw); } catch { throw new Error('回调地址格式不对，应类似 http://127.0.0.1:1455/auth/callback?code=...&state=...'); }
    if (u.origin !== s.callback.base || u.pathname !== s.callback.path) {
      throw new Error(`这不是本次登录的回调地址（应为 ${s.callback.base}${s.callback.path}）`);
    }
    const code = u.searchParams.get('code') || '';
    const state = u.searchParams.get('state') || '';
    if (!code) throw new Error('回调地址里没有 code：请复制登录完成、浏览器跳转后的那个地址');
    if (code.length > 4096 || /[\s<>]/.test(code)) throw new Error('回调地址里的 code 格式不对');
    if (s.callback.state && state !== s.callback.state) throw new Error('回调地址里的 state 和这次登录不匹配，请重新复制');
    const target = new URL(s.callback.base + s.callback.path);
    target.searchParams.set('code', code);
    if (state) target.searchParams.set('state', state);
    let res;
    try {
      res = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
    } catch { throw new Error('连不上官方命令行的本地回调服务：可能登录已经取消，请重新点“登录”'); }
    if (res.status >= 400) throw new Error(`官方命令行没有接受这个回调（HTTP ${res.status}），请重新复制地址`);
    s.callbackSubmitted = true;
    s.notices.push({ message: '已提交回调地址，正在等待官方命令行完成登录…' });
    return this.view(id);
  }

  cancel(id) {
    const s = this.sessions.get(id);
    if (!s || s.done) return s ? this.view(id) : null;
    this.#kill(s);
    this.#finish(s, 'cancelled', '已取消登录。');
    return this.view(id);
  }

  #kill(s) {
    if (!s.child) return;
    try { process.kill(-s.child.pid, 'SIGTERM'); } catch { try { s.child.kill('SIGTERM'); } catch {} }
    setTimeout(() => { try { process.kill(-s.child.pid, 'SIGKILL'); } catch {} }, 2000).unref();
  }

  #finish(s, state, error) {
    if (s.done) return;
    s.done = true;
    s.state = state;
    s.error = error;
    s.prompt = null;
    clearTimeout(s.timer);
    clearTimeout(s.urlTimer);
    s.urlTimer = null;
    if (state === 'success') s.notices.push({ message: '登录成功。' });
    s.buf = ''; // 丢掉原始输出
    Promise.resolve(this.onFinish?.(s)).catch(() => {});
  }

  // 浏览器能看到的全部内容
  view(id) {
    const s = this.sessions.get(id);
    if (!s) return null;
    return {
      id: s.id, providerId: s.providerId, state: s.state, done: s.done, startedAt: s.startedAt,
      notices: s.notices.slice(-10), prompt: s.prompt, error: s.error,
      canManualCallback: !!(s.manualCallback && s.callback && !s.done),
    };
  }

  latest(providerId) {
    const all = [...this.sessions.values()].filter(s => s.providerId === providerId);
    return all.length ? this.view(all.at(-1).id) : null;
  }
}
