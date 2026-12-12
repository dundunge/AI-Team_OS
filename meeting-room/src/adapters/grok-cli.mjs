// Grok 订阅账号：调用 Grok Build 命令行（无头 --prompt-file），关闭工具和联网搜索，用会议提示词覆盖默认提示词。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { SpeakError } from './errors.mjs';
import { cleanEnv, makeWorkdir, writeTemp, removeDir, transcriptToText, runCli } from './cli-util.mjs';

export const DEFAULT_BIN = join(homedir(), '.grok/bin/grok');

export function resolveBin(member) {
  return member.bin || DEFAULT_BIN;
}

// 关闭 Grok 的跨会话记忆和后台工作流
export const GROK_ENV = { GROK_MEMORY: '0', GROK_WORKFLOWS: '0' };

export const LOGIN_COMMAND = '~/.grok/bin/grok login';

// 系统提示词写进临时目录里的 agent 定义文件（Markdown + YAML 头），用 --agent 传入，
// 不放在命令行参数里，同一台机器上的其他用户用 ps 看不到人设和会议标题。
// 实测（grok 1.0.62）：身份设定生效，输入 token 和 --system-prompt-override 相当；工具仍然关闭。
export function agentFileContent(system) {
  return `---\nname: meeting-member\ndescription: AI 会议室的参会成员（只输出文字）\n---\n${system}\n`;
}

export function buildArgs({ promptFile, agentFile, model, effort, cwd }) {
  const args = [
    '--prompt-file', promptFile,         // 对话内容走文件，不放命令行参数
    '--output-format', 'json',
    // 关闭全部工具：实测 `--tools ""` 不生效（空的白名单等于不限制），
    // 所以先只允许一个无害工具，再用黑名单把它和 MCP 元工具一起去掉（黑名单优先）
    '--tools', 'todo_write',
    '--disallowed-tools', 'todo_write,search_tool,use_tool,Agent',
    '--disable-web-search',              // 关闭联网搜索和抓取
    '--agent', agentFile,                // 会议提示词（文件），代替默认系统提示词
    '--no-subagents',
    '--no-plan',
    '--max-turns', '2',
    '--cwd', cwd,
  ];
  if (model) args.push('-m', model);
  if (effort) args.push('--reasoning-effort', effort);
  return args;
}

const LOGIN_RE = /not signed in|not logged in|grok login|unauthenticated|unauthorized/i;

function pickText(j) {
  if (!j || typeof j !== 'object') return '';
  for (const k of ['result', 'text', 'response', 'output', 'content', 'message']) {
    const v = j[k];
    if (typeof v === 'string' && v.trim()) return v;
    if (Array.isArray(v)) {
      const s = v.map(x => (typeof x === 'string' ? x : x?.text || '')).join('');
      if (s.trim()) return s;
    }
    if (v && typeof v === 'object') {
      const s = pickText(v);
      if (s) return s;
    }
  }
  return '';
}

// Grok 在出错时退出码也可能是 0，所以必须看 JSON 内容
export function parseOutput({ stdout, stderr, code }, who) {
  const lines = stdout.split('\n').map(s => s.trim()).filter(Boolean);
  const objs = [];
  try { objs.push(JSON.parse(stdout.trim())); } catch {
    for (const l of lines) { try { objs.push(JSON.parse(l)); } catch {} }
  }
  const all = (stdout + '\n' + stderr);
  const err = objs.find(o => o?.type === 'error' || o?.is_error || o?.error);
  if (err) {
    const msg = typeof err.message === 'string' ? err.message : (err.error?.message || err.error || JSON.stringify(err));
    if (LOGIN_RE.test(String(msg))) throw new SpeakError('not_logged_in', `${who} 未登录：请在终端运行 ${LOGIN_COMMAND}（没有浏览器时用 ${LOGIN_COMMAND} --device-code）`);
    throw new SpeakError('cli_error', `${who} 调用失败：${String(msg).slice(0, 400)}`);
  }
  // 非零退出码（例如 max turns reached）即使有文字也算失败，否则会把半截回复当成发言
  if (code !== 0) {
    const reason = stderr.trim().split('\n').pop() || objs.at(-1)?.stopReason || '';
    if (LOGIN_RE.test(all)) throw new SpeakError('not_logged_in', `${who} 未登录：请在终端运行 ${LOGIN_COMMAND}（没有浏览器时用 ${LOGIN_COMMAND} --device-code）`);
    throw new SpeakError('exit_code', `${who} 退出码 ${code}：${reason.slice(0, 400) || '没有输出'}`);
  }
  for (let i = objs.length - 1; i >= 0; i--) {
    const t = pickText(objs[i]);
    if (t.trim()) return { text: t, usage: objs[i].usage };
  }
  if (LOGIN_RE.test(all)) throw new SpeakError('not_logged_in', `${who} 未登录：请在终端运行 ${LOGIN_COMMAND}（没有浏览器时用 ${LOGIN_COMMAND} --device-code）`);
  if (code !== 0) throw new SpeakError('exit_code', `${who} 退出码 ${code}：${(stderr || stdout).trim().slice(0, 400) || '没有输出'}`);
  if (!objs.length && stdout.trim()) return { text: stdout.trim() };
  throw new SpeakError('bad_output', `${who} 输出无法解析：${(stderr || stdout).trim().slice(0, 400) || '没有输出'}`);
}

export async function speak({ member, system, transcript, signal, sandboxRoot }) {
  const who = member.name;
  const bin = resolveBin(member);
  if (!existsSync(bin)) throw new SpeakError('not_installed', `${who} 找不到 grok 命令行：${bin}`);
  const dir = makeWorkdir(sandboxRoot);
  try {
    const promptFile = writeTemp(dir, '.prompt.txt', transcriptToText(transcript, who));
    const agentFile = writeTemp(dir, '.agent.md', agentFileContent(system));
    const out = await runCli({
      bin, args: buildArgs({ promptFile, agentFile, model: member.model, effort: member.effort, cwd: dir }), stdin: '',
      cwd: dir, env: cleanEnv(process.env, GROK_ENV), timeoutMs: member.timeoutSec * 1000, signal, who,
    });
    return parseOutput(out, who);
  } finally { removeDir(dir); }
}

let lastAuth = null;
export function noteAuth(state) { lastAuth = state; }

export function status(member) {
  const bin = resolveBin(member);
  if (!existsSync(bin)) return { configured: false, label: '未安装', hint: `找不到 ${bin}` };
  if (lastAuth === false) return { configured: false, label: '未登录', hint: `在终端运行 ${LOGIN_COMMAND}` };
  return { configured: true, label: lastAuth ? '已登录' : '已安装', hint: lastAuth ? '' : '登录状态在首次调用时确认' };
}
