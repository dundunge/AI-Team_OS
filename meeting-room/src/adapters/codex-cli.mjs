// Codex（ChatGPT 订阅）：调用官方 codex 命令行的无头模式 `codex exec --json`。
// 使用会议室自己的 CODEX_HOME（data/codex-home），在面板里单独登录 ChatGPT 账号；
// 不读取、不修改用户的 ~/.codex。
import { existsSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { SpeakError } from './errors.mjs';
import { cleanEnv, makeWorkdir, writeTemp, removeDir, transcriptToText, runCli } from './cli-util.mjs';

const CANDIDATES = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  join(homedir(), 'Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'),
  '/opt/homebrew/bin/codex',
  '/usr/local/bin/codex',
];

export function findCodexBin() {
  return CANDIDATES.find(p => existsSync(p)) || '';
}

export function resolveBin(member) {
  return member.bin || findCodexBin();
}

// 关掉 Codex 默认开启的所有工具和附加能力（实测 0.163：features list 里默认为 true 的这些）
export const DISABLED_FEATURES = [
  'apps', 'browser_annotation_api', 'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'computer_use',
  'goals', 'hooks', 'image_generation', 'in_app_browser', 'multi_agent', 'plugin_sharing', 'plugins', 'remote_plugin',
  'shell_snapshot', 'shell_tool', 'skill_mcp_dependency_install', 'skill_search', 'sleep_tool', 'tool_call_mcp_elicitation',
  'tool_suggest', 'unified_exec', 'unified_exec_tty', 'view_image',
];

const toml = s => JSON.stringify(String(s)); // JSON 字符串同时是合法的 TOML 基本字符串

export function codexEnv(codexHome) {
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  try { chmodSync(codexHome, 0o700); } catch {}
  return cleanEnv(process.env, { CODEX_HOME: codexHome });
}

export function buildArgs({ instructionsFile, model, effort, cwd }) {
  const args = [
    'exec', '--json',
    '--ephemeral',             // 不保存会话
    '--sandbox', 'read-only',
    '--skip-git-repo-check',
    '--ignore-user-config',    // 不加载 $CODEX_HOME/config.toml
    '--ignore-rules',          // 不加载 execpolicy .rules
    '-C', cwd,
  ];
  for (const f of DISABLED_FEATURES) args.push('--disable', f);
  args.push(
    '-c', 'project_doc_max_bytes=0',                 // 不读取 AGENTS.md
    '-c', 'web_search="disabled"',
    '-c', 'skills.include_instructions=false',
    '-c', 'skills.bundled.enabled=false',
    '-c', 'include_environment_context=false',
    '-c', `model_instructions_file=${toml(instructionsFile)}`, // 会议提示词走文件，不放进命令行参数
  );
  if (model) args.push('-m', model);
  if (effort) args.push('-c', `model_reasoning_effort=${toml(effort)}`);
  args.push('-'); // 对话从标准输入读
  return args;
}

const LOGIN_RE = /401|unauthorized|not logged in|login|missing bearer|authentication/i;

export function loginHint() {
  return '请在"设置 → 模型 → Codex"里点「登录」（会议室用独立的 CODEX_HOME，和你自己的 ~/.codex 无关）';
}

// JSONL：item.completed（agent_message）→ 回复正文；turn.completed → 用量；turn.failed / error → 失败
export function parseOutput({ stdout, stderr, code }, who) {
  const events = [];
  for (const line of stdout.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try { events.push(JSON.parse(t)); } catch {}
  }
  const failed = events.find(e => e.type === 'turn.failed');
  const errMsg = failed?.error?.message || [...events].reverse().find(e => e.type === 'error')?.message || '';
  if (failed || (code !== 0 && errMsg)) {
    if (LOGIN_RE.test(errMsg)) throw new SpeakError('not_logged_in', `${who} 未登录：${loginHint()}`);
    throw new SpeakError('cli_error', `${who} 调用失败：${String(errMsg).slice(0, 300) || '未知错误'}`);
  }
  const texts = events.filter(e => e.type === 'item.completed' && (e.item?.type === 'agent_message' || e.item?.item_type === 'assistant_message'))
    .map(e => e.item.text ?? e.item.content ?? '').filter(Boolean);
  const usage = [...events].reverse().find(e => e.type === 'turn.completed')?.usage;
  if (code !== 0) throw new SpeakError('exit_code', `${who} 退出码 ${code}：${(stderr || '').trim().split('\n').pop()?.slice(0, 300) || '没有输出'}`);
  const text = texts.join('\n\n');
  if (!text.trim()) throw new SpeakError('empty', `${who} 返回了空内容`);
  return { text, usage };
}

export async function speak({ member, system, transcript, signal, sandboxRoot }) {
  const who = member.name;
  const bin = resolveBin(member);
  if (!bin || !existsSync(bin)) throw new SpeakError('not_installed', `${who} 找不到 codex 命令行：请安装 ChatGPT 桌面版，或在"设置 → 模型 → Codex"里填写程序路径`);
  if (!member.codexHome) throw new SpeakError('bad_config', `${who} 没有配置 CODEX_HOME`);
  const dir = makeWorkdir(sandboxRoot);
  try {
    const instructionsFile = writeTemp(dir, '.instructions.md', system);
    const out = await runCli({
      bin, args: buildArgs({ instructionsFile, model: member.model, effort: member.effort, cwd: dir }),
      stdin: transcriptToText(transcript, who), cwd: dir, env: codexEnv(member.codexHome),
      timeoutMs: member.timeoutSec * 1000, signal, who,
    });
    return parseOutput(out, who);
  } finally { removeDir(dir); }
}

let lastAuth = null;
export function noteAuth(state) { lastAuth = state; }
export function setAuth(state) { lastAuth = state; }

export function status(member) {
  const bin = resolveBin(member);
  if (!bin || !existsSync(bin)) return { configured: false, label: '未安装', hint: '找不到 codex 命令行（ChatGPT 桌面版自带）' };
  if (lastAuth === false) return { configured: false, label: '未登录', hint: '在"设置 → 模型 → Codex"里点「登录」' };
  return { configured: lastAuth === true, label: lastAuth ? '已登录' : '未确认', hint: lastAuth ? '' : '登录状态在首次检查时确认' };
}
