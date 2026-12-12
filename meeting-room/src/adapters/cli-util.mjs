// CLI 适配器共用：隔离目录、干净的环境变量、超时与中止时杀掉整个进程组、把对话拼成一段文字。
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SpeakError } from './errors.mjs';
import { labeled } from './label.mjs';

// 子进程只拿到最基本的环境变量：不继承本机其他服务的密钥，
// 也不继承启动者（例如另一个 Claude Code 会话）的 CLAUDE_* / ANTHROPIC_* 登录信息，
// 这样 CLI 只会使用用户自己在终端里登录的订阅账号。
const PASS_ENV = ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'SHELL', 'TERM'];

export function cleanEnv(src = process.env, extra = {}) {
  const env = {};
  for (const k of PASS_ENV) if (src[k]) env[k] = src[k];
  env.PATH = env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin';
  env.NO_COLOR = '1';
  return { ...env, ...extra };
}

// 每次调用一个独立的空目录，用完删除
export function makeWorkdir(sandboxRoot) {
  mkdirSync(sandboxRoot, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(sandboxRoot, 'call-'));
}

export function writeTemp(dir, name, content) {
  const p = join(dir, name);
  writeFileSync(p, content, 'utf8');
  return p;
}

export function removeDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

// 把结构化的 transcript 拼成 CLI 能吃的一段纯文本
export function transcriptToText(transcript, selfName) {
  return transcript.map(t => labeled(t, selfName)).join('\n\n');
}

export function runCli({ bin, args, stdin, cwd, env, timeoutMs, signal, who }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new SpeakError('aborted', `${who} 的发言已中止`));
    let child;
    try {
      child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      return reject(new SpeakError('not_installed', `${who} 启动失败：${e.message}`));
    }
    let stdout = '', stderr = '';
    let settled = false;
    let reason = null;
    const kill = (why) => {
      if (reason) return;
      reason = why;
      try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
      setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 2000).unref();
    };
    const timer = setTimeout(() => kill('timeout'), timeoutMs);
    const onAbort = () => kill('aborted');
    signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', e => finish(() => reject(
      e.code === 'ENOENT' ? new SpeakError('not_installed', `${who} 的命令行程序不存在：${bin}`)
        : new SpeakError('spawn', `${who} 启动失败：${e.message}`))));
    child.on('close', (code, sig) => finish(() => {
      if (reason === 'timeout') return reject(new SpeakError('timeout', `${who} 超时（${Math.round(timeoutMs / 1000)} 秒没有完成），已结束进程`));
      if (reason === 'aborted') return reject(new SpeakError('aborted', `${who} 的发言已中止`));
      resolve({ stdout, stderr, code, signal: sig });
    }));
    child.stdin.on('error', () => {});
    child.stdin.end(stdin ?? '');
  });
}
