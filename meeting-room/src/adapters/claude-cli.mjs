// Claude 订阅账号：调用 Claude Desktop 自带的 claude 命令行（无头 -p），关闭全部工具，用会议提示词替换默认提示词。
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { SpeakError } from './errors.mjs';
import { cleanEnv, makeWorkdir, writeTemp, removeDir, transcriptToText, runCli } from './cli-util.mjs';

const ROOT = join(homedir(), 'Library/Application Support/Claude/claude-code');

function cmpVersion(a, b) {
  const pa = a.split(/[.\-]/).map(n => parseInt(n, 10) || 0);
  const pb = b.split(/[.\-]/).map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

// 版本号目录会变：找 <root>/<版本>/<hash>/claude.app/Contents/MacOS/claude 里版本最新的一个
export function findClaudeBin(root = ROOT) {
  let versions;
  try { versions = readdirSync(root).filter(v => /^\d/.test(v)).sort(cmpVersion).reverse(); } catch { return ''; }
  for (const v of versions) {
    let hashes = [];
    try { hashes = readdirSync(join(root, v)); } catch {}
    for (const h of hashes) {
      const p = join(root, v, h, 'claude.app/Contents/MacOS/claude');
      if (existsSync(p)) return p;
    }
  }
  return '';
}

export function resolveBin(member) {
  return member.bin || findClaudeBin();
}

export function loginCommand(bin) {
  return `"${bin || '<claude 路径>'}" auth login`;
}

// 实际使用的参数（README 里有逐条说明）
export function buildArgs({ systemFile, model, effort }) {
  const args = [
    '-p',
    '--output-format', 'json',
    '--tools', '',                    // 关闭全部内置工具
    '--system-prompt-file', systemFile, // 用会议提示词替换默认系统提示词
    '--setting-sources', '',          // 不加载 user / project / local 设置
    '--safe-mode',                    // 不加载 CLAUDE.md、技能、插件、钩子、MCP 等自定义内容
    '--strict-mcp-config',            // 不加载任何 MCP 服务器
    '--disable-slash-commands',
    '--no-session-persistence',       // 无状态：不保存会话
  ];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort); // 推理强度：low / medium / high / xhigh / max
  return args;
}

const LOGIN_RE = /not logged in|please run \/login|\/login|invalid api key|authentication|oauth token|oauth access token|token has expired|re-?authenticate|unauthorized|401/i;
// 令牌过期或被撤销：`auth status` 仍说已登录，但真实调用返回 401
// 真实输出：{"is_error":true,"api_error_status":401,"result":"Failed to authenticate. API Error: 401 OAuth access token has expired. ..."}
const EXPIRED_RE = /\b401\b|expired|re-?authenticate/i;
export const EXPIRED_LABEL = '登录已失效（调用返回 401）';

function loginError(who, bin, expired) {
  return expired
    ? new SpeakError('not_logged_in', `${who} ${EXPIRED_LABEL}：登录令牌过期或被撤销，请在终端运行 ${loginCommand(bin)} 重新登录`)
    : new SpeakError('not_logged_in', `${who} 未登录：请在终端运行 ${loginCommand(bin)}`);
}

export function parseOutput({ stdout, stderr, code }, who, bin) {
  let j = null;
  const trimmed = stdout.trim();
  try { j = JSON.parse(trimmed); } catch {
    const last = trimmed.split('\n').filter(Boolean).pop();
    try { j = JSON.parse(last); } catch {}
  }
  if (j && typeof j === 'object') {
    const result = typeof j.result === 'string' ? j.result : '';
    if (j.is_error || j.subtype && j.subtype !== 'success') {
      if (j.api_error_status === 401 || LOGIN_RE.test(result)) throw loginError(who, bin, j.api_error_status === 401 || EXPIRED_RE.test(result));
      throw new SpeakError('cli_error', `${who} 调用失败：${result || j.subtype || '未知错误'}`);
    }
    // JSON 看起来成功、但退出码不是 0：不能当作成功
    if (code !== 0) throw new SpeakError('exit_code', `${who} 退出码 ${code}：${(stderr || '').trim().slice(0, 300) || '输出看起来成功，但程序异常退出'}`);
    if (!result.trim()) throw new SpeakError('empty', `${who} 返回了空内容`);
    return { text: result, usage: j.usage };
  }
  const errText = (stderr || stdout).trim().slice(0, 400);
  if (LOGIN_RE.test(errText)) throw loginError(who, bin, EXPIRED_RE.test(errText));
  if (code !== 0) throw new SpeakError('exit_code', `${who} 退出码 ${code}：${errText || '没有输出'}`);
  throw new SpeakError('bad_output', `${who} 输出无法解析：${errText || '没有输出'}`);
}

export async function speak({ member, system, transcript, signal, sandboxRoot }) {
  const who = member.name;
  const bin = resolveBin(member);
  if (!bin) throw new SpeakError('not_installed', `${who} 找不到 claude 命令行：请安装 Claude Desktop，或在 .env 里设置 CLAUDE_BIN`);
  const dir = makeWorkdir(sandboxRoot);
  try {
    const systemFile = writeTemp(dir, '.system.txt', system);
    const prompt = transcriptToText(transcript, who);
    const out = await runCli({
      bin, args: buildArgs({ systemFile, model: member.model, effort: member.effort }), stdin: prompt,
      cwd: dir, env: cleanEnv(), timeoutMs: member.timeoutSec * 1000, signal, who,
    });
    return parseOutput(out, who, bin);
  } finally { removeDir(dir); }
}

// 最近一次得知的登录状态：来自状态检查或真实调用。at 用来和服务商面板上次检查的时间比先后。
let lastAuth = null;
let authInfo = { at: 0, expired: false };
export function noteAuth(state, err) {
  lastAuth = state;
  authInfo = { at: Date.now(), expired: state === false && EXPIRED_RE.test(String(err?.message || '')) };
}
export function authState() { return { loggedIn: lastAuth, at: authInfo.at, expired: authInfo.expired }; }

export function status(member) {
  const bin = resolveBin(member);
  if (!bin) return { configured: false, label: '未安装', hint: '找不到 Claude Desktop 自带的 claude 命令行' };
  if (lastAuth === false) return { configured: false, label: authInfo.expired ? EXPIRED_LABEL : '未登录', hint: `在终端运行 ${loginCommand(bin)}` };
  return { configured: true, label: lastAuth ? '已登录' : '已安装', hint: lastAuth ? '' : '登录状态在首次调用时确认' };
}

// `auth status` 只看本机有没有登录记录，不查令牌是否过期。
// 它说已登录之后，再真发一次极小的请求（haiku、不带工具、回一个词）确认令牌能用。
// 成功返回 { ok: true }；登录问题返回 { ok: false, expired }；其他失败（网络、限额、超时）返回 { ok: null }。
export async function verifyCall(p, sandboxRoot, timeoutMs = 30000) {
  const bin = resolveBin(p);
  const who = p.name || 'Claude';
  if (!bin) return { ok: null };
  const dir = makeWorkdir(sandboxRoot);
  try {
    const systemFile = writeTemp(dir, '.system.txt', '只回复 OK 两个字母，不要别的。');
    const out = await runCli({ bin, args: buildArgs({ systemFile, model: 'haiku' }), stdin: 'OK?', cwd: dir, env: cleanEnv(), timeoutMs, who });
    parseOutput(out, who, bin);
    return { ok: true };
  } catch (e) {
    if (e?.code === 'not_logged_in') return { ok: false, expired: EXPIRED_RE.test(e.message), error: e };
    return { ok: null };
  } finally { removeDir(dir); }
}
