// 三个订阅服务商的官方命令行：登录、查看状态、退出、获取模型目录。全部只调用官方 CLI。
import * as claude from './adapters/claude-cli.mjs';
import * as grok from './adapters/grok-cli.mjs';
import * as codex from './adapters/codex-cli.mjs';
import { cleanEnv, makeWorkdir, removeDir, runCli } from './adapters/cli-util.mjs';
import { SUBSCRIPTIONS } from './catalog.mjs';

const adapterOf = { 'claude-cli': claude, 'grok-cli': grok, 'codex-cli': codex };

function binOf(p) {
  if (p.type === 'claude-cli') return claude.resolveBin(p);
  if (p.type === 'grok-cli') return grok.resolveBin(p);
  return codex.resolveBin(p);
}

function envOf(p) {
  return p.type === 'codex-cli' ? codex.codexEnv(p.codexHome) : cleanEnv();
}

async function run(p, args, sandboxRoot, timeoutMs = 25000) {
  const dir = makeWorkdir(sandboxRoot);
  try { return await runCli({ bin: binOf(p), args, cwd: dir, env: envOf(p), timeoutMs, who: p.name }); }
  finally { removeDir(dir); }
}

export function loginSpec(p, sandboxRoot) {
  // Codex 用浏览器授权（本机 localhost 回调），不用设备码：
  // 用户的 ChatGPT 安全设置里关闭了设备代码登录，--device-auth 会被拒绝。
  const args = { 'claude-cli': ['auth', 'login', '--claudeai'], 'grok-cli': ['login', '--device-auth'], 'codex-cli': ['login'] }[p.type];
  const dir = makeWorkdir(sandboxRoot);
  return {
    providerId: p.id, bin: binOf(p), args, env: { ...envOf(p), BROWSER: '' }, cwd: dir,
    hint: SUBSCRIPTIONS.find(s => s.type === p.type)?.loginHint,
    // Codex 的浏览器授权在本机 127.0.0.1 回调；允许把回调地址手动粘回面板
    manualCallback: p.type === 'codex-cli',
    cleanup: () => removeDir(dir),
  };
}

// 返回 { loggedIn: true|false|null, label }。只给固定文案，不把命令行原文传给浏览器
export async function checkStatus(p, sandboxRoot) {
  const a = adapterOf[p.type];
  if (!binOf(p)) return { loggedIn: false, label: '未安装' };
  let r;
  try {
    if (p.type === 'claude-cli') r = await run(p, ['auth', 'status'], sandboxRoot);
    else if (p.type === 'grok-cli') r = await run(p, ['models'], sandboxRoot);
    else r = await run(p, ['login', 'status'], sandboxRoot);
  } catch (e) {
    return { loggedIn: null, label: e.code === 'not_installed' ? '未安装' : '无法确认（命令行没有响应）' };
  }
  const out = `${r.stdout}\n${r.stderr}`;
  let res;
  if (p.type === 'claude-cli') {
    let j = null; try { j = JSON.parse(r.stdout); } catch {}
    if (j) res = { loggedIn: !!j.loggedIn, label: j.loggedIn ? `已登录${j.subscriptionType ? `（${String(j.subscriptionType).replace(/[^\w-]/g, '').slice(0, 20)}）` : ''}` : '未登录' };
    else res = { loggedIn: r.code === 0 ? null : false, label: r.code === 0 ? '无法确认' : '未登录' };
    // auth status 不查令牌是否过期：说已登录时真发一次极小的请求确认
    if (res.loggedIn === true) {
      const v = await claude.verifyCall(p, sandboxRoot);
      if (v.ok === false) {
        claude.noteAuth(false, v.error);
        return { loggedIn: false, label: v.expired ? claude.EXPIRED_LABEL : '未登录（试调用被拒）' };
      }
      if (v.ok === null) res.label += '，试调用没成功（网络、限额或超时）';
    }
  } else if (p.type === 'grok-cli') {
    if (/not signed in|not logged in/i.test(out)) res = { loggedIn: false, label: '未登录' };
    else if (r.code === 0 && /logged in/i.test(out)) res = { loggedIn: true, label: '已登录' };
    else res = { loggedIn: null, label: '无法确认' };
  } else {
    if (/not logged in/i.test(out)) res = { loggedIn: false, label: '未登录' };
    else if (r.code === 0 && /logged in/i.test(out)) res = { loggedIn: true, label: /chatgpt/i.test(out) ? '已登录（ChatGPT）' : '已登录（API key）' };
    else res = { loggedIn: null, label: '无法确认' };
  }
  if (res.loggedIn !== null) (a.setAuth || a.noteAuth)(res.loggedIn);
  return res;
}

export async function logout(p, sandboxRoot) {
  const args = { 'claude-cli': ['auth', 'logout'], 'grok-cli': ['logout'], 'codex-cli': ['logout'] }[p.type];
  const r = await run(p, args, sandboxRoot);
  if (r.code === 0) (adapterOf[p.type].setAuth || adapterOf[p.type].noteAuth)(false);
  return { ok: r.code === 0 };
}

// 模型目录：Claude 用内置目录；Grok 解析 `grok models`；Codex 解析 `codex debug models`（JSON）
export function parseGrokModels(text) {
  const out = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*[*-]\s+([A-Za-z0-9][\w.:-]*)(\s+\(default\))?\s*$/);
    if (m) out.push({ id: m[1], default: !!m[2] });
  }
  return out;
}

export function parseCodexModels(text) {
  const j = JSON.parse(text);
  return (j.models || []).filter(m => m.visibility === 'list' && m.slug).map(m => {
    const levels = (m.supported_reasoning_levels || []).map(x => x.effort).filter(Boolean);
    const entry = { id: m.slug, name: m.display_name || m.slug };
    if (levels.length) {
      entry.reasoningEfforts = Object.fromEntries(levels.map(l => [l, l]));
      if (m.default_reasoning_level && levels.includes(m.default_reasoning_level)) entry.defaultEffort = m.default_reasoning_level;
    }
    return entry;
  });
}

export async function listCliModels(p, sandboxRoot) {
  if (p.type === 'claude-cli') return SUBSCRIPTIONS.find(s => s.id === 'claude').models.map(m => ({ ...m }));
  if (p.type === 'grok-cli') {
    const r = await run(p, ['models'], sandboxRoot);
    if (/not signed in|not logged in/i.test(r.stdout + r.stderr)) throw new Error('Grok 未登录，请先登录再获取模型');
    const tpl = SUBSCRIPTIONS.find(s => s.id === 'grok').models[0];
    return parseGrokModels(r.stdout).map(m => ({ id: m.id, reasoningEfforts: { ...tpl.reasoningEfforts }, defaultEffort: tpl.defaultEffort }));
  }
  const r = await run(p, ['debug', 'models'], sandboxRoot);
  return parseCodexModels(r.stdout);
}
