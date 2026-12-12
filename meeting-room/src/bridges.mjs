// 动手成员：通过本机已有的 MCP 桥（AI Team/global-mcp.json 里登记的那几个）真的去干活。
// 会议室在这里当 MCP 客户端：用 stdio 起桥的服务，调 <前缀>_start 拿到 job_id，再反复 <前缀>_wait 直到任务结束。
// 任务目录放在本群工作目录的 tmp/ai-jobs 下，和其他项目用桥时一样，菜单栏的任务监控也能看到。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { SpeakError } from './adapters/errors.mjs';
import { log } from './env.mjs';

// role：code 写代码（会改工作目录）/ image 画图 / review 只读审查。lock 相同的成员不同时开工，免得互相覆盖文件。
export const WORKER_CATALOG = [
  {
    id: 'w-codex', bridge: 'codex', prefix: 'codex', name: '动手·Codex', color: '#10a37f', role: 'code', lock: 'write',
    does: 'GPT（Codex CLI）在工作目录里写代码、改文件、跑命令。活比较复杂或要求质量时派给它。',
    args: (task, cwd) => ({ task, cwd }),
  },
  {
    id: 'w-dsh', bridge: 'dsh', prefix: 'dsh', name: '动手·DeepSeek', color: '#4d6bfe', role: 'code', lock: 'write',
    does: 'DeepSeek Harness 在工作目录里写代码、改文件、跑命令。便宜，适合说明清楚、范围小的活。',
    args: (task, cwd) => ({ task, cwd }),
  },
  {
    id: 'w-gemimg', bridge: 'gemini-image', prefix: 'gemimg', name: '画图·Gemini', color: '#8e75f0', role: 'image',
    does: 'Gemini 按文字描述生成图片，存到工作目录的 art/ 下。一个任务一张图，约 1～3 分钟。',
    args: (task, cwd, t) => ({ prompt: task, cwd, outDir: 'art', name: t?.id || 'image' }),
  },
  {
    id: 'w-codeximg', bridge: 'codex-image', prefix: 'codeximg', name: '画图·GPT', color: '#0e8a6c', role: 'image',
    does: 'GPT 的图像工具按文字描述生成 PNG，存到工作目录的 art/ 下。要透明背景时在描述里写明。',
    args: (task, cwd, t) => ({ prompt: task, cwd, outDir: 'art', name: t?.id || 'image' }),
  },
  {
    id: 'w-grok', bridge: 'grok', prefix: 'grok', name: '审查·Grok', color: '#9ca3af', role: 'review',
    does: 'Grok 只读检查工作目录里的代码，找 bug 和没按规格做的地方，不改文件。',
    args: (task, cwd) => ({ task, cwd }),
  },
  {
    id: 'w-gemaudit', bridge: 'gemini-audit', prefix: 'gemaudit', name: '审查·Gemini', color: '#6d8bf0', role: 'review',
    does: 'Gemini 只读审计工作目录的快照，给出带文件和行号的问题清单，不改文件。',
    args: (task, cwd) => ({ project: cwd, task }),
  },
];

// 读 global-mcp.json，标出哪些动手成员能用
export function loadWorkers({ configFile, extra = [] } = {}) {
  let servers = {};
  let problem = '';
  if (!configFile) problem = '没有配置桥的登记文件';
  else if (!existsSync(configFile)) problem = `找不到桥的登记文件：${configFile}`;
  else {
    try { servers = JSON.parse(readFileSync(configFile, 'utf8')).mcpServers || {}; }
    catch (e) { problem = `桥的登记文件读不出来：${e.message}`; }
  }
  const map = new Map();
  for (const w of WORKER_CATALOG) {
    const s = servers[w.bridge];
    const script = s?.args?.find(a => /\.m?js$/.test(a));
    let reason = problem;
    if (!reason && !s) reason = `登记文件里没有 ${w.bridge} 这个桥`;
    else if (!reason && !existsSync(s.command)) reason = `找不到 ${s.command}`;
    else if (!reason && script && !existsSync(script)) reason = `找不到 ${script}`;
    map.set(w.id, { ...w, server: s || null, available: !reason, reason });
  }
  for (const w of extra) map.set(w.id, { available: true, reason: '', ...w });
  return map;
}

export const publicWorker = w => ({ id: w.id, name: w.name, color: w.color, role: w.role, does: w.does, bridge: w.bridge || '', available: !!w.available, reason: w.reason || '', fake: !!w.fake });

// ---------- 极简 MCP 客户端（stdio，一行一条 JSON） ----------
export class McpStdio {
  constructor({ command, args = [], env = process.env, cwd }) {
    this.child = spawn(command, args, { stdio: ['pipe', 'pipe', 'ignore'], env, cwd });
    this.waiters = new Map();
    this.nextId = 1;
    this.closed = false;
    this.onProgress = null;
    let buf = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', c => {
      buf += c;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.method === 'notifications/progress') { this.onProgress?.(m.params?.message || ''); continue; }
        // 服务端发来的请求（例如 roots/list）：一律回"不支持"，免得对方一直等
        if (m.method && m.id !== undefined) { this.#write({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'not supported' } }); continue; }
        const w = this.waiters.get(m.id);
        if (w) { this.waiters.delete(m.id); w.resolve(m); }
      }
    });
    const fail = (why) => {
      this.closed = true;
      for (const w of this.waiters.values()) w.reject(new SpeakError('worker_failed', why));
      this.waiters.clear();
    };
    this.child.on('error', e => fail(`桥启动失败：${e.message}`));
    this.child.on('exit', code => fail(`桥的服务进程退出了（退出码 ${code}）`));
    this.child.stdin.on('error', () => {});
  }
  #write(msg) { if (!this.closed) this.child.stdin.write(`${JSON.stringify(msg)}\n`); }
  request(method, params) {
    if (this.closed) return Promise.reject(new SpeakError('worker_failed', '桥的服务进程已经退出'));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.waiters.set(id, { resolve, reject });
      this.#write({ jsonrpc: '2.0', id, method, params });
    });
  }
  async init() {
    const r = await this.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'meeting-room', version: '0.4' } });
    if (r.error) throw new SpeakError('worker_failed', `桥握手失败：${r.error.message}`);
    this.#write({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }
  async callTool(name, args) {
    const r = await this.request('tools/call', { name, arguments: args });
    if (r.error) throw new SpeakError('worker_failed', `桥返回错误：${r.error.message}`);
    const text = (r.result?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
    return { text, isError: !!r.result?.isError };
  }
  close() {
    if (this.closed) return;
    try { this.child.stdin.end(); } catch {}
    const t = setTimeout(() => { try { this.child.kill('SIGTERM'); } catch {} }, 1500);
    t.unref?.();
  }
}

const TERMINAL = new Set(['done', 'failed', 'cancelled', 'lost']);
const readStatus = (jobsDir, jobId) => { try { return JSON.parse(readFileSync(join(jobsDir, jobId, 'status.json'), 'utf8')); } catch { return null; } };
const TRAILER_RE = /\n*\[[^\]\n]+\] job_id: \S+; (done|failed|cancelled|lost)\s*$/;

// 让一个动手成员跑一个任务。返回 { text, jobId, state }；失败、取消都抛 SpeakError
export async function runWorker({ worker, brief, task, cwd, signal, onProgress, pollSec = 20 }) {
  if (!worker?.server) throw new SpeakError('bad_config', `${worker?.name || '这个动手成员'} 现在用不了：${worker?.reason || '没有登记对应的桥'}`);
  if (signal?.aborted) throw new SpeakError('aborted', '已中止');
  const jobsDir = join(cwd, 'tmp', 'ai-jobs');
  mkdirSync(jobsDir, { recursive: true });
  // 明确给出任务目录，桥就不会再去问"项目目录在哪"（AI_BRIDGE_ROOTS 是给 Claude Code 用的）
  const env = { ...process.env, ...(worker.server.env || {}), AI_JOBS_DIR: jobsDir };
  delete env.AI_BRIDGE_ROOTS;
  const client = new McpStdio({ command: worker.server.command, args: worker.server.args || [], env, cwd });
  const p = worker.prefix;
  let jobId = '';
  let onAbort;
  const aborted = new Promise((_, rej) => {
    onAbort = () => rej(new SpeakError('aborted', '已中止'));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  aborted.catch(() => {});
  try {
    await Promise.race([client.init(), aborted]);
    const started = await Promise.race([client.callTool(`${p}_start`, worker.args(brief, cwd, task)), aborted]);
    jobId = (started.text.match(/job_id: (\S+)/) || [])[1] || '';
    if (started.isError || !jobId) throw new SpeakError('worker_failed', `${worker.name} 没接下这个任务：${started.text.slice(0, 600) || '桥没有返回任务编号'}`);
    onProgress?.({ jobId, note: '已派给桥，排队或运行中' });
    for (;;) {
      const r = await Promise.race([client.callTool(`${p}_wait`, { job_id: jobId, timeoutSec: pollSec }), aborted]);
      const st = readStatus(jobsDir, jobId);
      const state = st?.state || (r.text.match(TRAILER_RE) || [])[1] || '';
      if (TERMINAL.has(state)) {
        const text = r.text.replace(TRAILER_RE, '').trim();
        if (state !== 'done' || r.isError) throw new SpeakError('worker_failed', `${worker.name} 的任务${state === 'done' ? '报告失败' : `以 ${state} 结束`}（${jobId}）：${text.slice(-1500) || st?.error || '没有输出'}`, { jobId });
        return { text, jobId, state };
      }
      const pr = st?.progress;
      onProgress?.({ jobId, note: [st?.state === 'queued' ? '排队中' : '运行中', pr?.note, pr?.outputLines ? `已输出 ${pr.outputLines} 行` : ''].filter(Boolean).join(' · ') });
    }
  } catch (e) {
    if (e?.code === 'aborted' && jobId && !client.closed) {
      // 会议被停掉：把桥那边的任务也取消，免得它在后台继续花额度
      try { await Promise.race([client.callTool(`${p}_cancel`, { job_id: jobId }), new Promise(r => setTimeout(r, 5000))]); }
      catch (err) { log.warn(`取消 ${jobId} 失败：${err?.message || err}`); }
    }
    if (e instanceof SpeakError) throw e;
    throw new SpeakError('worker_failed', `${worker.name} 出错：${e?.message || e}`);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    client.close();
  }
}

// ---------- 工作目录里的产物 ----------
const SKIP_DIRS = new Set(['tmp', 'node_modules', '.git']);
export function snapshotDir(root, limit = 3000) {
  const out = new Map();
  const walk = dir => {
    let names; try { names = readdirSync(dir); } catch { return; }
    for (const n of names) {
      if (out.size >= limit) return;
      if (n.startsWith('.') || (dir === root && SKIP_DIRS.has(n)) || n === 'node_modules') continue;
      const f = join(dir, n);
      let st; try { st = statSync(f); } catch { continue; }
      if (st.isDirectory()) walk(f);
      else if (st.isFile()) out.set(relative(root, f), `${st.size}:${Math.round(st.mtimeMs)}`);
    }
  };
  walk(root);
  return out;
}
// 新增或改动过的文件（相对路径）
export function changedFiles(before, after) {
  return [...after.entries()].filter(([f, sig]) => before.get(f) !== sig).map(([f]) => f).sort();
}

// ---------- 假的动手成员：不调用任何桥和模型，只在 MEETING_FAKE_MEMBERS=1 或测试里出现 ----------
export const FAKE_WORKER = {
  id: 'w-fake', name: '动手·假成员', color: '#f59e0b', role: 'code', lock: 'write', fake: true, bridge: '',
  does: '测试专用：不调用任何模型，只在工作目录里写一个 index.html 和一张小图。',
};
const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
export async function fakeRunWorker({ task, cwd, signal, onProgress }) {
  onProgress?.({ jobId: `fake-${task?.id || 'job'}`, note: '运行中 · 假成员正在写文件' });
  await new Promise((res, rej) => {
    const t = setTimeout(res, 600);
    signal?.addEventListener('abort', () => { clearTimeout(t); rej(new SpeakError('aborted', '已中止')); }, { once: true });
  });
  mkdirSync(join(cwd, 'art'), { recursive: true });
  writeFileSync(join(cwd, 'index.html'), `<!doctype html><meta charset="utf-8"><title>假原型</title><h1>假原型（${task?.id || ''}）</h1><p>这是测试用的假成员写的文件。</p>\n`);
  writeFileSync(join(cwd, 'art', `${task?.id || 'image'}.png`), Buffer.from(TINY_PNG, 'base64'));
  return { text: `（假成员）已在工作目录写了 index.html 和 art/${task?.id || 'image'}.png。`, jobId: `fake-${task?.id || 'job'}`, state: 'done' };
}
