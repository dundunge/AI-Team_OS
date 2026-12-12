#!/usr/bin/env node

/**
 * Minimal stdio MCP server for one-shot image review by Gemini through the
 * Antigravity CLI (`agy -p`). Written after ../codex-mcp.
 *
 * Main use: first-pass art review (is the picture itself right?) so the
 * planner opens fewer images. Gemini is a different vendor from the GPT that
 * draws the art.
 *
 * Safety: agy may read and edit files in its workspace, so every call copies
 * the images into a fresh temp directory and runs agy there; the project is
 * never agy's workspace. Headless agy also auto-denies file writes and shell
 * commands, and the turn then ends with no answer, so the prompt asks for a
 * text-only reply.
 *
 * Images: `@file` mentions attach nothing in print mode (tested 2026-10-24,
 * agy 1.4.7); the model has to open each file with its read tool. The result
 * lists which files Gemini actually opened.
 *
 * Follow-ups pass `sessionId` (agy conversation id); the temp directory of
 * that conversation is reused (map kept on disk, dirs removed after 24 h), so
 * earlier images stay readable.
 *
 * Calls run as background jobs (../mcp-jobs/jobs.mjs): gemini_start / _wait /
 * _result / _cancel, gemini_run = start + one wait.
 *
 * Second bridge in this file (2026-11-10): read-only code audit by Gemini 4
 * Carbon. Started through ./audit-server.mjs (sets GEMINI_BRIDGE_MODE=audit),
 * tools gemaudit_start / _wait / _result / _cancel / _run. The audited project
 * is copied into a temp snapshot that becomes agy's workspace; the project
 * itself is never opened by agy. See the "audit bridge" section below and
 * README.md for what was measured.
 *
 * Third bridge (2026-11-11): image generation. Started through ./image-server.mjs
 * (GEMINI_BRIDGE_MODE=image), tools gemimg_start / _wait / _result / _cancel / _run.
 * agy draws through its built-in image-generator subagent in an empty temp
 * workspace; the bridge copies the pictures into the project. See the "image
 * generation bridge" section below.
 *
 * Two agy accounts: sub = the signed-in Antigravity subscription, key = the same agy
 * on a Gemini API key (--settings {"modelProvider":"gemini"} + GEMINI_API_KEY, this run only).
 * account "auto" re-runs on key when sub is out of quota or signed out, only if AGY_KEY_AUTO=1. See runOnAccounts and
 * ./api.mjs (key, ledger, monthly budget).
 */

import { existsSync, statSync, lstatSync, mkdtempSync, rmSync, copyFileSync, readdirSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { runBridge, spawnLogged, stopChild, setProgressNote, jobCancelled, currentJobDir } from '../mcp-jobs/jobs.mjs'
import { applyProxyDefaults } from '../mcp-jobs/proxy.mjs'
import { keyBlocked, keyEnv, agyDownReason, recordKeyRun, monthSpent, KEY_SETTINGS, KEY_AUTO } from './api.mjs'

const SERVER_NAME = 'gemini-mcp'
const SERVER_VERSION = '0.3.0'
// gemini-3.8-flash-* was dropped from agy by 1.5.28 (2026-12-10); Hydrogen is the fast tier now.
const DEFAULT_MODEL = 'gemini-4-hydrogen-medium'
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const MAX_TIMEOUT_MS = 60 * 60 * 1000
const MAX_FILE_BYTES = 20 * 1024 * 1024
const STDERR_LIMIT = 30_000
const RUN_DIR_PREFIX = 'gemini-mcp-'
const STALE_DIR_MS = 24 * 60 * 60 * 1000
applyProxyDefaults() // 默认走本机代理（AI_BRIDGE_PROXY 可改地址或 off 直连），见 mcp-jobs/proxy.mjs
const AUDIT = process.env.GEMINI_BRIDGE_MODE === 'audit'
const DRAW = process.env.GEMINI_BRIDGE_MODE === 'image'

const cliPath = process.env.AGY_CLI_PATH || join(homedir(), '.local/bin/agy')
const defaultCwd = process.env.GEMINI_DEFAULT_CWD || process.cwd()
// Absolute, so workers (cwd = their job dir) share it and the session map below; runBridge passes it on as AI_JOBS_DIR.
const jobsRoot = resolve(process.env.AI_JOBS_DIR || join(defaultCwd, 'tmp/ai-jobs'))
const maxConcurrent = Math.max(1, Number(process.env.GEMINI_MAX_CONCURRENT) || 2)

// agy conversation id -> temp workspace, one small file per conversation (jobs run in
// separate worker processes), so a follow-up can still open the same images.
const sessionsDir = join(jobsRoot, '_gemini-sessions')
const sessionFile = (id) => join(sessionsDir, id.replace(/[^\w.-]/g, '_'))
function sessionDir(id) {
  try { const d = readFileSync(sessionFile(id), 'utf8').trim(); return existsSync(d) ? d : '' } catch { return '' }
}
// Which account (sub / key) a conversation ran on, so a follow-up goes back to it.
const accountFile = (id) => `${sessionFile(id)}.account`
function sessionAccount(id) {
  try { return readFileSync(accountFile(id), 'utf8').trim() === 'key' ? 'key' : 'sub' } catch { return 'sub' }
}
function rememberSession(id, dir, account = 'sub') {
  mkdirSync(sessionsDir, { recursive: true })
  writeFileSync(sessionFile(id), dir)
  writeFileSync(accountFile(id), account)
}

// ---------- two agy accounts (see ./api.mjs) ----------
// Like codex-mcp's accounts, agy runs on one of two:
//   sub  the Antigravity subscription agy is signed in with (free)
//   key  the same agy with --settings {"modelProvider":"gemini"} and GEMINI_API_KEY: requests go
//        straight to the Gemini API and cost money (recorded in key-ledger.jsonl, monthly budget)
// account "auto" (default; AGY_ACCOUNT sets another default): a conversation goes back to the
// account it ran on (new ones start on sub); when sub reports its quota used up, rate limiting or
// not signed in, the same prompt is re-run on key - only when AGY_KEY_AUTO=1 (off by default, so a
// GEMINI_API_KEY lying around in the environment never gets spent by surprise). agy keeps
// conversations locally, so a follow-up of a sub conversation can carry on on key. Other failures
// are reported, not re-run.
const ACCOUNT_CHOICES = ['auto', 'sub', 'key']
const DEFAULT_ACCOUNT = ACCOUNT_CHOICES.includes(process.env.AGY_ACCOUNT) ? process.env.AGY_ACCOUNT : 'auto'

// Shared argument check for the three bridges: { error } or { account }.
function accountArgs(a) {
  if (a.account !== undefined && !ACCOUNT_CHOICES.includes(a.account)) return { error: '`account` must be auto, sub or key.' }
  if (!existsSync(cliPath)) return { error: `agy not found at ${cliPath}. Install: curl -fsSL https://antigravity.google/cli/install.sh | bash` }
  const account = a.account || DEFAULT_ACCOUNT
  if (account === 'key') { const b = keyBlocked(); if (b) return { error: `account "key" cannot be used: ${b}` } }
  return { account }
}

const blockedRun = (why) => ({ code: -1, timedOut: false, wallSec: '0', conversationId: '', result: null, tools: [], toolErrors: [], subagents: [], stderr: `account key: ${why}` })

// One agy turn on the requested account (see above). judge(r) -> { failed, extra } decides
// whether the run worked (the image bridge counts pictures, so it judges for itself).
// The returned run carries .account, .switched (why sub was left), .keySkipped, .usd.
async function runOnAccounts({ account, sessionId, args, cwd, timeoutMs, bridge, model, judge }) {
  const first = account !== 'auto' ? account : sessionId ? sessionAccount(sessionId) : 'sub'
  const order = account === 'auto' && first === 'sub' && KEY_AUTO ? ['sub', 'key'] : [first]
  let prev = null
  for (let i = 0; i < order.length; i++) {
    const acc = order[i]
    if (acc === 'key') {
      const b = keyBlocked()
      if (b && prev) { prev.keySkipped = b; return prev }
      if (b) return Object.assign(blockedRun(b), { account: 'key', switched: '' })
    }
    if (prev) setProgressNote(`sub 号用不了（${prev.downReason}），换 key 号重跑`)
    const key = acc === 'key'
    const settings = key ? { ...(args.settings || {}), ...KEY_SETTINGS } : args.settings
    const t0 = Date.now()
    const r = await runAgy(buildArgs({ ...args, settings }), cwd, timeoutMs, key ? keyEnv() : process.env)
    r.account = acc
    r.switched = prev?.downReason || ''
    r.wallSec = ((Date.now() - t0) / 1000).toFixed(1)
    const { failed, extra } = judge(r)
    if (key) r.usd = recordKeyRun({ bridge, model, usage: r.result?.usage, ok: !failed, sec: Math.round((Date.now() - t0) / 1000), job: basename(currentJobDir() || '') })
    r.downReason = failed ? agyDownReason(r, { failed, extra }) : ''
    if (r.downReason && i < order.length - 1 && !jobCancelled()) { prev = r; continue }
    return r
  }
}

// Footer line: which account answered and what the key cost.
function accountLine(r, { image = false } = {}) {
  if (r.account === 'key') {
    return `account: key (Gemini API key${r.switched ? `; sub could not run it: ${r.switched}` : ''}); this run about $${r.usd ?? '?'} (estimated from agy's token counts${image ? '; picture tokens not included' : ''}); key total this month about $${monthSpent()}`
  }
  return `account: sub (subscription)${r.keySkipped ? `; sub could not run it (${r.downReason}) and key was not tried: ${r.keySkipped}` : ''}`
}

const RULES = [
  '看图规矩：',
  '- 用读文件工具（read_file）逐个打开上面列的每个文件，看原图；不要只凭文件名判断，一个都不要漏。',
  '- 只读：不要写文件、不要运行命令、不要联网。这些操作在这里会被拒绝，整轮会直接中断，你的结论就丢了。',
  '- 结论直接写在最后一条回复里。',
].join('\n')

// Temp workspaces older than a day (follow-ups on them are no longer possible).
function removeStaleRunDirs() {
  const root = tmpdir()
  let names = []
  try { names = readdirSync(root) } catch { return }
  for (const name of names) {
    if (!name.startsWith(RUN_DIR_PREFIX)) continue
    const full = join(root, name)
    try { if (Date.now() - statSync(full).mtimeMs > STALE_DIR_MS) rmSync(full, { recursive: true, force: true }) } catch {}
  }
}

function copyInto(dir, files) {
  let n = readdirSync(dir).length
  return files.map((src) => {
    n += 1
    const dest = join(dir, `${String(n).padStart(2, '0')}-${basename(src).replace(/[\s/\\]+/g, '_')}`)
    copyFileSync(src, dest)
    return { src, dest }
  })
}

function buildPrompt(task, copied) {
  if (!copied.length) return `${task}\n\n只读：不要写文件、不要运行命令、不要联网；结论直接写在回复里。`
  const list = copied.map((c, i) => `${i + 1}. ${c.dest}（原文件 ${c.src}）`).join('\n')
  return `${task}\n\n---\n附带文件（已复制到你的工作目录，按顺序）：\n${list}\n\n${RULES}`
}

function buildArgs({ prompt, model, effort, sessionId, timeoutMs, settings }) {
  return [
    `-p=${prompt}`, // `-p "<prompt>"` breaks when the prompt starts with "-"
    '--model', model,
    '--output-format', 'stream-json',
    '--print-timeout', `${Math.ceil(timeoutMs / 1000)}s`,
    '--sandbox',
    '--disable-slash-commands',
    ...(effort ? ['--effort', effort] : []),
    ...(sessionId ? ['--conversation', sessionId] : []),
    ...(settings ? ['--settings', JSON.stringify(settings)] : []), // this run only, agy never saves it
  ]
}

function runAgy(args, cwd, timeoutMs, env = process.env) {
  return new Promise((resolvePromise) => {
    const child = spawnLogged(cliPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env })
    let buffer = ''
    let stderr = ''
    let conversationId = ''
    let result = null
    let timedOut = false
    let settled = false
    const done = (r) => { if (settled) return; settled = true; clearTimeout(timer); resolvePromise(r) }
    const tools = []
    const toolErrors = []
    const subagents = [] // conversation ids of subagents the main agent started

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString()
      let nl
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        let ev
        try { ev = JSON.parse(line) } catch { continue }
        if (ev.event === 'init' && ev.conversation_id) conversationId = ev.conversation_id
        const step = ev.step_update
        if (step?.step_type === 'tool' && step.state === 'DONE') {
          // DONE alone does not mean it worked: an auto-denied call is also DONE, just without `output`.
          tools.push({ name: step.tool_name, params: step.tool_info?.parameters || {}, ok: step.tool_info?.output != null && !step.tool_info?.error })
        }
        if (step?.step_type === 'tool' && step.state === 'ERROR') {
          toolErrors.push({ name: step.tool_name, params: step.tool_info?.parameters || {}, message: String(step.tool_info?.error?.message || '') })
        }
        for (const sa of step?.subagent_info?.subagents || []) { if (sa?.conversation_id && !subagents.includes(sa.conversation_id)) subagents.push(sa.conversation_id) }
        if (ev.event === 'result' && ev.result) result = ev.result
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
      if (stderr.length > STDERR_LIMIT) stderr = stderr.slice(-STDERR_LIMIT)
    })
    // --print-timeout should end the turn first; this is the hard stop: TERM, KILL after 5 s,
    // and if the pipes still do not close, return without waiting for them.
    const timer = setTimeout(() => {
      timedOut = true
      stopChild(child, () => done({ code: null, timedOut, conversationId: result?.conversation_id || conversationId, result, tools, toolErrors, subagents, stderr: `${stderr}\n(agy did not exit after SIGKILL; stopped waiting)` }))
    }, timeoutMs + 30_000)
    child.on('close', (code) => done({ code, timedOut, conversationId: result?.conversation_id || conversationId, result, tools, toolErrors, subagents, stderr }))
    child.on('error', (err) => done({ code: -1, timedOut, conversationId, result, tools, toolErrors, subagents, stderr: String(err) }))
  })
}

function prepare(a) {
  if (typeof a.task !== 'string' || !a.task.trim()) return { error: '`task` is required.' }
  const ac = accountArgs(a)
  if (ac.error) return ac
  const cwd = resolve(a.cwd || defaultCwd)
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return { error: `cwd does not exist: ${cwd}` }
  const files = Array.isArray(a.images) ? a.images.map((p) => resolve(cwd, p)) : []
  const bad = files.filter((p) => !existsSync(p) || !statSync(p).isFile() || statSync(p).size > MAX_FILE_BYTES)
  if (bad.length) return { error: `not a readable file (or over 20 MB): ${bad.join(', ')}` }
  return { args: {
    task: a.task,
    files,
    timeoutMs: Number.isInteger(a.timeoutMs) ? Math.min(Math.max(a.timeoutMs, 10_000), MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS,
    model: a.model || DEFAULT_MODEL,
    effort: ['low', 'medium', 'high', 'xhigh', 'max'].includes(a.effort) ? a.effort : '',
    sessionId: typeof a.sessionId === 'string' && a.sessionId.trim() ? a.sessionId.trim() : '',
    account: ac.account,
  } }
}

async function execute({ task, files, timeoutMs, model, effort, sessionId, account = 'auto' }) {
  removeStaleRunDirs()
  const reusedDir = sessionId ? sessionDir(sessionId) : ''
  const reused = !!reusedDir
  const dir = reusedDir || mkdtempSync(join(tmpdir(), RUN_DIR_PREFIX))
  const copied = copyInto(dir, files)

  const reviewFailed = (x) => x.timedOut || x.code !== 0 || (x.result && x.result.status !== 'SUCCESS') || !(x.result?.response || '').trim()
  const r = await runOnAccounts({
    account, sessionId, cwd: dir, timeoutMs, bridge: 'gemini', model,
    args: { prompt: buildPrompt(task, copied), model, effort, sessionId, timeoutMs },
    judge: (x) => ({ failed: reviewFailed(x) }),
  })
  const wallSec = r.wallSec

  const opened = (c) => r.tools.some((t) => Object.values(t.params).some((v) => typeof v === 'string' && (v === c.dest || v.endsWith(basename(c.dest)))))
  const missed = copied.filter((c) => !opened(c))
  const response = (r.result?.response || '').trim()
  const denied = r.result?.denied_actions || []
  const failed = reviewFailed(r)
  if (r.conversationId) rememberSession(r.conversationId, dir, r.account)
  else if (!reused) rmSync(dir, { recursive: true, force: true })

  const parts = []
  if (r.timedOut) parts.push(`agy timed out after ${timeoutMs} ms.`)
  else if (r.code !== 0) parts.push(`agy exited with code ${r.code}.`)
  else if (r.result && r.result.status !== 'SUCCESS') parts.push(`agy status: ${r.result.status}`)
  parts.push(`## Gemini final message\n${response || '(empty)'}`)
  if (copied.length) {
    parts.push(missed.length
      ? `## Files opened: ${copied.length - missed.length}/${copied.length} — NOT opened (Gemini never saw these):\n${missed.map((c) => `- ${c.src}`).join('\n')}`
      : `## Files opened: ${copied.length}/${copied.length} (all)`)
  }
  if (denied.length) parts.push(`## Denied actions (headless agy refuses these and ends the turn)\n${denied.map((d) => `- ${d.display_name || d.action}`).join('\n')}`)
  const errLines = r.stderr.split('\n').filter((l) => l.trim())
  if (failed && errLines.length) parts.push(`## stderr (tail)\n${errLines.slice(-20).join('\n')}`)
  if (failed && /sign in|log ?in|unauthenticated|not signed/i.test(r.stderr)) parts.push('agy is not signed in: run `agy` once in a terminal and sign in.')
  parts.push([
    `sessionId: ${r.conversationId || '(unknown)'}`,
    accountLine(r),
    `model: ${model}${effort ? `, effort ${effort}` : ''}; ${wallSec} s wall`,
    // agy reports usage summed over the whole conversation, so a follow-up includes earlier turns.
    r.result?.usage ? `usage${sessionId ? ' (whole conversation)' : ''}: ${JSON.stringify(r.result.usage)}` : '',
    '(pass sessionId to ask a follow-up about the same images)',
  ].filter(Boolean).join('\n'))
  return { text: parts.join('\n\n'), isError: failed, final: response }
}

// Schema bits shared by the three bridges for the two agy accounts.
const ACCOUNT_PROPS = {
  account: { type: 'string', enum: ACCOUNT_CHOICES, description: 'Which agy account runs it. auto (default): sub first (a follow-up goes back to the account its conversation ran on); if sub reports its quota used up, rate limiting or not signed in, the same prompt is re-run on key only when AGY_KEY_AUTO=1 is set (off by default). sub: the Antigravity subscription only. key: agy on the Gemini API key (paid; recorded in gemini-mcp/key-ledger.jsonl, stops at the monthly budget).' },
}
const ACCOUNT_NOTE = 'agy has two accounts: sub (subscription) and key (Gemini API key, paid). By default sub runs it; key takes over when sub is out of quota or signed out only if AGY_KEY_AUTO=1; the result says which account answered.'

// One line of progress from agy's stream-json: which file Gemini just opened.
function describe(line) {
  let ev
  try { ev = JSON.parse(line) } catch { return '' }
  const step = ev.step_update
  if (step?.step_type === 'tool' && step.state === 'DONE') {
    const v = Object.values(step.tool_info?.parameters || {}).find((x) => typeof x === 'string')
    return `last tool: ${step.tool_name}${v ? ` ${basename(v)}` : ''}`
  }
  const sub = step?.subagent_info?.subagents?.[0]
  if (sub) return `subagent: ${sub.type_name || sub.role || 'started'}`
  return ''
}

const imageBridge = {
  name: SERVER_NAME,
  prefix: 'gemini',
  version: SERVER_VERSION,
  jobsRoot,
  maxConcurrent,
  instructions: 'Read-only first-pass review of images (art frames) by Gemini. Pass the images explicitly; give cwd for relative paths. gemini_run is fine for a few images; for longer reviews use gemini_start then gemini_wait (results survive MCP restarts, fetch with gemini_result).',
  description: [
    'Ask Gemini (Antigravity CLI `agy`, default gemini-4-hydrogen-medium) one read-only question, mainly a first-pass art review: is the picture itself right (anatomy, proportions, pose, phase differences between paired frames, consistency with reference frames)?',
    'Pass every image to look at in `images`; each is copied into a fresh temp directory that becomes Gemini\'s only workspace, so project files are never touched. Gemini opens each file at full size with its read tool; the result says which files it actually opened.',
    'Write the task as a complete brief: what each frame should show, the rules to check against, and the answer format. Do not tell it your own verdict.',
    'Gemini cannot write files, run commands or browse here; its answer is the final message. Pass sessionId back for a follow-up on the same images.',
    ACCOUNT_NOTE,
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'The full instruction for Gemini.' },
      cwd: { type: 'string', description: 'Base directory for relative image paths (not Gemini\'s workspace). Defaults to the project root.' },
      images: { type: 'array', items: { type: 'string' }, description: 'Image (or other reference file) paths, absolute or relative to cwd. Copied, never modified.' },
      model: { type: 'string', description: 'agy model id. Default gemini-4-hydrogen-medium; also -low / -high, gemini-4-carbon-*, gemini-4-neon-* (`agy models` lists all). ' },
      effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Optional agy --effort override.' },
      sessionId: { type: 'string', description: 'Continue an earlier Gemini conversation (agy conversation id from a previous result).' },
      timeoutMs: { type: 'integer', minimum: 10000, maximum: MAX_TIMEOUT_MS, description: 'Defaults to 600000 (10 min), max 60 min.' },
      ...ACCOUNT_PROPS,
    },
    required: ['task'],
  },
  cancelGraceMs: 5_000, // lets a cancelled key-account run record its cost
  prepare,
  execute,
  describe,
}

// ---------- audit bridge (GEMINI_BRIDGE_MODE=audit, started through ./audit-server.mjs) ----------
//
// Measured 2026-11-10 on agy 1.5.5 (details in README.md):
// - Carbon has no directory-listing or search tool in headless print mode, only read_file /
//   write_file / edit_file / run_command (+ web search), so the prompt carries the file list.
// - By default a denied call (write, command, read outside the workspace) still throws away the
//   whole answer. With explicit deny rules passed through `--settings` (this run only, nothing is
//   saved) the same call becomes an ordinary tool error and the model carries on.
// - The project is still never agy's workspace: it gets a snapshot copy, so nothing agy does can
//   touch project files even if someone later adds allow rules to settings.json.

const AUDIT_MODEL = 'gemini-4-carbon-high'
const AUDIT_TIMEOUT_MS = 60 * 60 * 1000 // Carbon high thinks for a long time after reading; the user asked for generous limits (2026-11-11)
const AUDIT_MAX_TIMEOUT_MS = 3 * 60 * 60 * 1000
const AUDIT_DIR_PREFIX = `${RUN_DIR_PREFIX}audit-` // also matched by removeStaleRunDirs
const AUDIT_MAX_FILES = 1500
const READ_MAX_LINES = 800 // agy read_file: "Each read returns at most 800 lines or 46080 bytes"
const READ_MAX_BYTES = 46080
const AUDIT_MAX_TEXT_BYTES = 1024 * 1024
const AUDIT_MAX_IMAGE_BYTES = 5 * 1024 * 1024
const AUDIT_MAX_TOTAL_BYTES = 150 * 1024 * 1024
const AUDIT_SKIP_DIRS = new Set(['node_modules', '__pycache__'])
const AUDIT_SKIP_EXT = new Set(['.uid', '.import', '.pyc', '.o', '.a', '.so', '.dylib', '.dll', '.exe', '.zip', '.gz', '.tar', '.7z', '.pck', '.wasm', '.mp3', '.ogg', '.wav', '.mp4', '.mov', '.ttf', '.otf', '.woff', '.woff2', '.pdf', '.psd', '.blend', '.glb', '.fbx', '.bin', '.dat', '.db', '.sqlite', '.lock'])
const AUDIT_IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])
// Places a stray read might go. A snapshot under one of these drops that rule (deny beats allow).
const AUDIT_DENY_READ_ROOTS = ['/Users', '/home', '/private/tmp', '/tmp', '/etc', '/private/etc', '/usr', '/opt', '/bin', '/sbin', '/Applications', '/Library', '/System', '/Volumes', '/dev']
const AUDIT_DEFAULT_TASK = '全面审计这个项目：正确性缺陷、边界条件、状态和时序问题、性能隐患、测试是否真的验了它声称验的东西、说明文档（交付说明、README）里的说法和代码是否一致。'

function auditSettings(dest) {
  const roots = AUDIT_DENY_READ_ROOTS.filter((r) => !dest.startsWith(`${r}/`))
  return { permissions: { deny: ['write_file(*)', 'edit_file(*)', 'command(*)', ...roots.map((r) => `read_file(${r}/*)`)] } }
}

const underAny = (rel, list) => list.some((x) => rel === x || rel.startsWith(`${x}/`))

// Walk the project and sort every file into text / image / skipped. Nothing is copied here.
function scanProject(project, include, exclude) {
  const text = []; const images = []; const skipped = []
  const skip = (rel, why) => skipped.push({ rel, why })
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name)
      const rel = relative(project, full).split(sep).join('/')
      let st
      try { st = lstatSync(full) } catch { continue }
      if (st.isSymbolicLink()) { skip(rel, 'symlink'); continue } // never follow: could point outside the project
      if (underAny(rel, exclude) || exclude.includes(name)) { skip(rel + (st.isDirectory() ? '/' : ''), 'excluded'); continue }
      if (st.isDirectory()) {
        if (name.startsWith('.') || AUDIT_SKIP_DIRS.has(name)) { skip(`${rel}/`, 'hidden or dependency dir'); continue }
        // Keep walking only if this dir is inside an include, or an include is somewhere below it.
        if (include.length && !underAny(rel, include) && !include.some((x) => x.startsWith(`${rel}/`))) continue
        walk(full)
        continue
      }
      if (!st.isFile()) continue
      if (include.length && !underAny(rel, include)) continue
      const ext = extname(name).toLowerCase()
      if (name.startsWith('.')) { skip(rel, 'hidden file'); continue }
      if (AUDIT_SKIP_EXT.has(ext)) { skip(rel, 'binary or generated'); continue }
      if (AUDIT_IMAGE_EXT.has(ext)) {
        if (st.size > AUDIT_MAX_IMAGE_BYTES) skip(rel, 'image over 5 MB'); else images.push({ rel, bytes: st.size })
        continue
      }
      if (st.size > AUDIT_MAX_TEXT_BYTES) { skip(rel, 'over 1 MB'); continue }
      let buf
      try { buf = readFileSync(full) } catch { skip(rel, 'unreadable'); continue }
      if (buf.subarray(0, 8192).includes(0)) { skip(rel, 'binary'); continue }
      let lines = 0
      for (const b of buf) if (b === 10) lines += 1
      if (buf.length && buf[buf.length - 1] !== 10) lines += 1
      text.push({ rel, bytes: st.size, lines })
    }
  }
  walk(project)
  return { text, images, skipped }
}

function takeSnapshot(project, scan) {
  // realpath-like: macOS tmpdir is /var/folders/… -> /private/var/…; agy reports the latter as cwd.
  const root = mkdtempSync(join(tmpdir(), AUDIT_DIR_PREFIX))
  const dest = join(root, 'project')
  for (const f of [...scan.text, ...scan.images]) {
    const to = join(dest, f.rel)
    mkdirSync(dirname(to), { recursive: true })
    copyFileSync(join(project, f.rel), to)
  }
  return { root, dest }
}

// Every file under the snapshot with size and mtime; compared before and after the run.
function fingerprint(dir) {
  const out = []
  const walk = (d) => {
    let names = []
    try { names = readdirSync(d).sort() } catch { return }
    for (const name of names) {
      const full = join(d, name)
      let st
      try { st = lstatSync(full) } catch { continue }
      if (st.isDirectory()) walk(full)
      else out.push(`${relative(dir, full)}:${st.size}:${st.mtimeMs}`)
    }
  }
  walk(dir)
  return out.join('\n')
}

const AUDIT_FORMAT = [
  '## 回复格式',
  '1. 总评，三句话以内。',
  '2. 问题清单，从严重到轻排，每条编号，并写明：',
  '   - 严重程度：高 / 中 / 低',
  '   - 位置：`相对路径:行号`（可以多处），写成纯文字，不要写成 file:// 链接；并原样引用那里的一两行关键代码，方便对方核对',
  '   - 问题是什么、什么条件下触发、后果是什么',
  '   - 依据：是读代码确认的，还是推测的；推测的要写明还要验证什么',
  '   - 建议怎么改，一两句话，不用写代码',
  '3. 你认为做得对、不该动的关键设计，最多 5 条，每条一句。',
  '4. 你没读或没读完的文件，以及因为不能运行而判断不了的事。',
  '不要为了凑数报问题，拿不准的标“推测”。不影响行为的风格、命名、注释问题不用报，除非它会误导维护的人。',
].join('\n')

function skippedSummary(scan) {
  const why = {}
  for (const s of scan.skipped) (why[s.why] ||= []).push(s.rel)
  return Object.entries(why).map(([k, v]) => `- ${k}（${v.length}）：${v.slice(0, 12).join('、')}${v.length > 12 ? ' 等' : ''}`).join('\n')
}

function buildAuditPrompt(task, dest, scan) {
  const totalLines = scan.text.reduce((n, f) => n + f.lines, 0)
  const skippedText = skippedSummary(scan)
  return [
    '你是这个项目的第二审计方，做独立复审。项目由别的 AI 写成，你要找出其中真实存在的问题。你只出审计意见，不改任何东西。',
    `## 审计要求\n${task}`,
    [
      '## 工作方式（这些限制实测过，请照做）',
      `- 你的工作区是项目的一份只读快照，根目录：${dest}`,
      '- 这里只有 read_file 能用。没有列目录和搜索的工具；写文件、改文件、运行命令都会被拒绝。不要尝试这些，也不要启动子代理。',
      '- 只读下面“文件清单”里的文件，路径写成：根目录 + "/" + 清单里的相对路径。清单以外的路径（包括快照目录外的任何地方）不要读。',
      '- 先读说明类文件（README、交付说明、项目配置），弄清项目要做什么；再读源码。和审计要求有关的源码要把整个文件读完。read_file 一次最多返回 800 行或 46080 字节，清单里行数更多或更大的文件要用 StartLine 接着读，直到读到最后一行。',
      '- 结论全部写在最后一条回复里，用中文。',
    ].join('\n'),
    AUDIT_FORMAT,
    `## 文件清单（${scan.text.length} 个文本文件，共 ${totalLines} 行）\n${scan.text.map((f) => `- ${f.rel}（${f.lines} 行）`).join('\n')}`,
    scan.images.length ? `## 图片（需要时可以用 read_file 打开看，共 ${scan.images.length} 张）\n${scan.images.map((f) => `- ${f.rel}`).join('\n')}` : '',
    skippedText ? `## 没放进快照的（你读不到，知道有就行）\n${skippedText}` : '',
  ].filter(Boolean).join('\n\n')
}

// Scan the project and copy it into a fresh snapshot (manifest.json beside it).
// Returns { dest, scan, takenAt } or a finished { text, isError } when there is nothing / too much.
function auditSnapshot(project, include, exclude) {
  const scan = scanProject(project, include, exclude)
  const n = scan.text.length + scan.images.length
  const bytes = [...scan.text, ...scan.images].reduce((s, f) => s + f.bytes, 0)
  if (!scan.text.length) return { text: `nothing to audit: no text files found under ${project}${include.length ? ` matching include ${JSON.stringify(include)}` : ''}.`, isError: true }
  if (n > AUDIT_MAX_FILES || bytes > AUDIT_MAX_TOTAL_BYTES) {
    const top = {}
    for (const f of scan.text) { const k = f.rel.includes('/') ? `${f.rel.split('/')[0]}/` : '(root files)'; top[k] = (top[k] || 0) + 1 }
    return { text: `too much to audit in one go: ${n} files, ${(bytes / 1e6).toFixed(1)} MB (limits ${AUDIT_MAX_FILES} files, ${AUDIT_MAX_TOTAL_BYTES / 1e6} MB). Narrow it with \`include\` / \`exclude\`. Text files per top-level entry:\n${Object.entries(top).map(([k, v]) => `- ${k} ${v}`).join('\n')}`, isError: true }
  }
  const snap = takeSnapshot(project, scan)
  const takenAt = new Date().toISOString()
  scan.takenAt = takenAt
  scan.project = project
  writeFileSync(join(snap.root, 'manifest.json'), JSON.stringify(scan)) // beside the workspace, not in it
  return { dest: snap.dest, scan, takenAt }
}
const readManifest = (dest) => { try { return JSON.parse(readFileSync(join(dirname(dest), 'manifest.json'), 'utf8')) } catch { return null } }

function prepareAudit(a) {
  const ac = accountArgs(a)
  if (ac.error) return ac
  const sessionId = typeof a.sessionId === 'string' && a.sessionId.trim() ? a.sessionId.trim() : ''
  if (typeof a.project !== 'string' || !a.project.trim()) return { error: '`project` (the directory to audit) is required.' }
  const project = resolve(defaultCwd, a.project)
  if (!existsSync(project) || !statSync(project).isDirectory()) return { error: `project is not a directory: ${project}` }
  if (sessionId && (typeof a.task !== 'string' || !a.task.trim())) return { error: 'a follow-up (sessionId) needs `task`: the question to ask.' }
  const rels = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => relative(project, resolve(project, x)).split(sep).join('/')).filter((x) => x && !x.startsWith('..')) : [])
  return { args: {
    task: typeof a.task === 'string' && a.task.trim() ? a.task.trim() : AUDIT_DEFAULT_TASK,
    project,
    include: rels(a.include),
    exclude: rels(a.exclude),
    timeoutMs: Number.isInteger(a.timeoutMs) ? Math.min(Math.max(a.timeoutMs, 10_000), AUDIT_MAX_TIMEOUT_MS) : AUDIT_TIMEOUT_MS,
    model: a.model || AUDIT_MODEL,
    effort: ['low', 'medium', 'high', 'xhigh', 'max'].includes(a.effort) ? a.effort : '',
    sessionId,
    account: ac.account,
  } }
}

async function executeAudit({ task, project, include, exclude, timeoutMs, model, effort, sessionId, account = 'auto' }) {
  removeStaleRunDirs()
  // A follow-up keeps the snapshot of its conversation, so line numbers stay the same.
  let dest = sessionId ? sessionDir(sessionId) : ''
  let scan = null
  if (dest) { try { scan = JSON.parse(readFileSync(join(dirname(dest), 'manifest.json'), 'utf8')) } catch { dest = '' } }
  const reused = !!dest
  let prompt
  let takenAt = ''
  if (reused) {
    takenAt = scan.takenAt || ''
    prompt = `${task}\n\n（规矩照旧：只用 read_file 读快照 ${dest} 里清单上的文件，不写文件、不运行命令，结论写在回复里，问题要带 \`相对路径:行号\`。）`
  } else {
    const snap = auditSnapshot(project, include, exclude)
    if (snap.isError) return snap
    ;({ dest, scan, takenAt } = snap)
    prompt = buildAuditPrompt(task, dest, scan)
  }

  const before = fingerprint(dest)
  const r = await runOnAccounts({
    account, sessionId, cwd: dest, timeoutMs, bridge: 'gemaudit', model,
    args: { prompt, model, effort, sessionId, timeoutMs, settings: auditSettings(dest) },
    judge: (x) => ({ failed: x.timedOut || x.code !== 0 || (x.result && x.result.status !== 'SUCCESS') || !(x.result?.response || '').trim() }),
  })
  const wallSec = r.wallSec
  const unchanged = fingerprint(dest) === before
  if (r.conversationId) rememberSession(r.conversationId, dest, r.account)
  else if (!reused) rmSync(dirname(dest), { recursive: true, force: true })

  // What it really opened: successful read_file calls only, mapped back to snapshot-relative paths.
  // read_file returns at most 800 lines or 46080 bytes per call (agy 1.5.5 tool description), so a
  // long file needs several calls with StartLine. Coverage below is estimated from those ranges.
  const reads = new Map()
  const spans = new Map()
  const lineInfo = new Map(scan.text.map((f) => [f.rel, f]))
  const otherReads = []
  for (const t of r.tools) {
    if (t.name !== 'read_file' || !t.ok) continue
    const p = Object.values(t.params).find((v) => typeof v === 'string') || ''
    const abs = resolve(dest, p)
    const hit = [dest, dest.replace(/^\/private\//, '/'), `/private${dest}`].find((d) => abs.startsWith(`${d}/`))
    if (!hit) { otherReads.push(p); continue }
    const rel = abs.slice(hit.length + 1)
    reads.set(rel, (reads.get(rel) || 0) + 1)
    const f = lineInfo.get(rel)
    if (f) {
      const start = Math.max(1, Number(t.params.StartLine) || 1)
      const byBytes = f.bytes > READ_MAX_BYTES ? Math.max(1, Math.floor(READ_MAX_BYTES / (f.bytes / Math.max(1, f.lines)))) : READ_MAX_LINES
      const end = Math.min(f.lines, Number(t.params.EndLine) || f.lines, start + Math.min(READ_MAX_LINES, byBytes) - 1)
      if (!spans.has(rel)) spans.set(rel, [])
      if (end >= start) spans.get(rel).push([start, end])
    }
  }
  // Lines of a file covered by the union of its read ranges.
  const covered = (rel) => {
    let n = 0; let upto = 0
    for (const [a, b] of (spans.get(rel) || []).sort((x, y) => x[0] - y[0])) { if (b > upto) { n += b - Math.max(a, upto + 1) + 1; upto = b } }
    return n
  }
  const listed = [...scan.text, ...scan.images]
  const openedText = scan.text.filter((f) => reads.has(f.rel))
  const missedText = scan.text.filter((f) => !reads.has(f.rel))
  const openedImages = scan.images.filter((f) => reads.has(f.rel))
  // agy turns every path into a [label](file:///…snapshot…#L1-L6) link; keep the label only.
  const response = (r.result?.response || '').trim().replace(/\[([^\]\n]+)\]\(file:\/\/[^)\s]*\)/g, '$1')
  const denied = r.result?.denied_actions || []
  const failed = r.timedOut || r.code !== 0 || (r.result && r.result.status !== 'SUCCESS') || !response

  const parts = []
  if (r.timedOut) parts.push(`agy timed out after ${timeoutMs} ms.`)
  else if (r.code !== 0) parts.push(`agy exited with code ${r.code}.`)
  else if (r.result && r.result.status !== 'SUCCESS') parts.push(`agy status: ${r.result.status}`)
  parts.push(`## Gemini final message\n${response || '(empty)'}`)
  parts.push([
    `## Files Gemini actually opened: ${openedText.length}/${scan.text.length} text files, about ${openedText.reduce((n, f) => n + covered(f.rel), 0)}/${scan.text.reduce((n, f) => n + f.lines, 0)} lines${scan.images.length ? `, ${openedImages.length}/${scan.images.length} images` : ''}${reused ? ' — this turn only' : ''}`,
    ...openedText.map((f) => `- ${f.rel} (${covered(f.rel) >= f.lines ? `all ${f.lines} lines` : `about ${covered(f.rel)}/${f.lines} lines${reused ? '' : ' — NOT READ TO THE END'}`}${reads.get(f.rel) > 1 ? `, ${reads.get(f.rel)} reads` : ''})`),
    ...openedImages.map((f) => `- ${f.rel} (image)`),
    missedText.length ? `NOT opened${reused ? ' this turn' : ''} (anything it says about these is a guess):\n${missedText.map((f) => `- ${f.rel} (${f.lines} lines)`).join('\n')}` : '',
    otherReads.length ? `Also read outside the snapshot: ${otherReads.join(', ')}` : '',
    'Counted from successful read_file calls. Line coverage is an estimate: one call returns at most 800 lines or 46080 bytes, and the byte cut-off is worked out from the file\'s average line length.',
  ].filter(Boolean).join('\n'))
  if (r.toolErrors.length || denied.length) {
    parts.push([
      `## Refused or failed tool calls (${r.toolErrors.length})`,
      ...r.toolErrors.slice(0, 30).map((t) => `- ${t.name} ${JSON.stringify(t.params).slice(0, 160)} — ${t.message.split('\n')[0].slice(0, 200)}`),
      denied.length ? `agy auto-denied (the answer is dropped when this happens): ${denied.map((d) => d.display_name || d.action).join(', ')}` : '',
    ].filter(Boolean).join('\n'))
  }
  if (!unchanged) parts.push('## WARNING: the snapshot was modified during the run\nThe deny rules did not hold. The project itself is untouched (Gemini only had the copy), but tell the user and check agy settings.')
  const errLines = r.stderr.split('\n').filter((l) => l.trim())
  if (failed && errLines.length) parts.push(`## stderr (tail)\n${errLines.slice(-20).join('\n')}`)
  if (failed && /sign in|log ?in|unauthenticated|not signed/i.test(r.stderr)) parts.push('agy is not signed in: run `agy` once in a terminal and sign in.')
  parts.push([
    `project: ${scan.project || project}`,
    `snapshot: ${dest} (${listed.length} files, taken ${takenAt}${reused ? ', reused for this follow-up' : ''}; ${unchanged ? 'unchanged after the run' : 'CHANGED during the run'}). Line numbers refer to the snapshot: re-check against the project if it changed since.`,
    scan.skipped.length ? `not in the snapshot: ${scan.skipped.length} entries (${[...new Set(scan.skipped.map((s) => s.why))].join(', ')})` : '',
    `sessionId: ${r.conversationId || '(unknown)'}`,
    accountLine(r),
    `model: ${model}${effort ? `, effort ${effort}` : ''}; ${wallSec} s wall`,
    r.result?.usage ? `usage${sessionId ? ' (whole conversation)' : ''}: ${JSON.stringify(r.result.usage)}` : '',
    '(pass sessionId with a new task to ask a follow-up on the same snapshot; snapshots are removed after 24 h)',
  ].filter(Boolean).join('\n'))
  return { text: parts.join('\n\n'), isError: failed, final: response }
}

const auditBridge = {
  name: 'gemini-audit-mcp',
  prefix: 'gemaudit',
  version: SERVER_VERSION,
  jobsRoot,
  maxConcurrent,
  instructions: 'Read-only second-opinion code audit of a project directory by Gemini 4 Carbon. It reads a snapshot copy and returns findings with file:line; it cannot run anything, so treat its findings as claims to verify. Audits take minutes: use gemaudit_start then gemaudit_wait (results survive MCP restarts, fetch with gemaudit_result).',
  description: [
    'Ask Gemini 4 Carbon (Antigravity CLI `agy`, default gemini-4-carbon-high) for an independent read-only audit of a project directory, as a second auditor next to your own review.',
    'The project is copied into a temp snapshot (hidden dirs, node_modules, binaries and files over 1 MB left out) and only that copy is Gemini\'s workspace: project files cannot be changed. Gemini can only read files there; it cannot list directories, write, or run commands, tests or the app.',
    'The result is its findings (each with relative path:line and a quoted line), the list of files it actually opened, refused tool calls, time and token usage.',
    'Use `task` to say what to focus on and what the project is supposed to do; do not tell it your own findings. Use `include` / `exclude` (paths relative to the project) to leave out backups and generated files. Verify each finding in the code before acting on it.',
    ACCOUNT_NOTE,
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Directory to audit, absolute or relative to the server\'s default cwd. Copied, never modified.' },
      task: { type: 'string', description: 'What to audit for and any background Gemini needs. Defaults to a general audit (correctness, edge cases, performance, whether tests test what they claim, docs vs code). Required for a follow-up.' },
      include: { type: 'array', items: { type: 'string' }, description: 'Only these files or subdirectories (relative to project). Default: everything not skipped.' },
      exclude: { type: 'array', items: { type: 'string' }, description: 'Files, subdirectories (relative to project) or bare names to leave out, e.g. backups.' },
      model: { type: 'string', description: 'agy model id. Default gemini-4-carbon-high; also -medium / -low (`agy models` lists all).' },
      effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Optional agy --effort override.' },
      sessionId: { type: 'string', description: 'Continue an earlier audit conversation on its same snapshot (id from a previous result).' },
      timeoutMs: { type: 'integer', minimum: 10000, maximum: AUDIT_MAX_TIMEOUT_MS, description: 'Defaults to 3600000 (60 min), max 180 min.' },
      ...ACCOUNT_PROPS,
    },
    required: ['project'],
  },
  cancelGraceMs: 5_000,
  title: (a) => `audit ${basename(a.project)}: ${a.task}`,
  prepare: prepareAudit,
  execute: executeAudit,
  describe,
}

// ---------- image generation bridge (GEMINI_BRIDGE_MODE=image, started through ./image-server.mjs) ----------
//
// Measured 2026-11-11 on agy 1.5.5 (details in README.md):
// - Headless agy lists a generate_image tool, but the main agent does not call it itself: it hands
//   the request to the built-in `image-generator` subagent (invoke_subagent). That subagent runs
//   on the main model, which writes the prompt for the image tool and decides whether to redraw,
//   so the main model is not a mere relay. Same-prompt comparison (3 prompts, README.md):
//   gemini-4-carbon-low passed the prompt on verbatim and drew once (76-169 s);
//   gemini-3.8-flash-medium rewrote it into ~800 characters of English, redrew 2-3 times
//   (205 s to over 5 min) and every version got saved. Default is Carbon low (user's call, 2026-11-11).
// - agy saves the picture under ~/.gemini/antigravity-cli/brain/<conversation id>/ (1024x1024 JPEG
//   in the test), not in the workspace. The bridge looks there (main conversation and subagents)
//   and in the workspace for image files made during the run and copies them to outDir.
// - No permission was asked for and nothing was denied with the default settings, so no --settings.

const DRAW_MODEL = 'gemini-4-carbon-low'
const DRAW_TIMEOUT_MS = 15 * 60 * 1000
const DRAW_DIR_PREFIX = `${RUN_DIR_PREFIX}img-` // also matched by removeStaleRunDirs
const DRAW_MAX_N = 4
const DRAW_OUT_DIR = 'tmp/gemini-images'
const BRAIN_DIR = join(homedir(), '.gemini/antigravity-cli/brain')

function prepareDraw(a) {
  if (typeof a.prompt !== 'string' || !a.prompt.trim()) return { error: '`prompt` is required.' }
  const ac = accountArgs(a)
  if (ac.error) return ac
  const cwd = resolve(a.cwd || defaultCwd)
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return { error: `cwd does not exist: ${cwd}` }
  const n = a.n === undefined ? 1 : a.n
  if (!Number.isInteger(n) || n < 1 || n > DRAW_MAX_N) return { error: `n must be an integer 1..${DRAW_MAX_N}` }
  const files = Array.isArray(a.images) ? a.images.map((p) => resolve(cwd, p)) : []
  const bad = files.filter((p) => !existsSync(p) || !statSync(p).isFile() || statSync(p).size > MAX_FILE_BYTES)
  if (bad.length) return { error: `not a readable file (or over 20 MB): ${bad.join(', ')}` }
  return { args: {
    task: a.prompt, // kept under `task` so job lists and the menu bar show it like other bridges
    cwd, n, files,
    outDir: resolve(cwd, a.outDir || DRAW_OUT_DIR),
    name: String(a.name || 'image').replace(/[^\w.\-一-鿿]+/g, '_').slice(0, 60) || 'image',
    model: a.model || DRAW_MODEL,
    effort: ['low', 'medium', 'high', 'xhigh', 'max'].includes(a.effort) ? a.effort : '',
    timeoutMs: Number.isInteger(a.timeoutMs) ? Math.min(Math.max(a.timeoutMs, 10_000), MAX_TIMEOUT_MS) : DRAW_TIMEOUT_MS,
    account: ac.account,
  } }
}

function buildDrawPrompt(task, n, copied) {
  return [
    `生成 ${n} 张图片。画面要求（原样交给出图工具，不要改写、增删）：`,
    '',
    task,
    '',
    ...(copied.length ? ['参考图（已复制到你的工作目录，一并交给出图工具）：', ...copied.map((c, i) => `${i + 1}. ${c.dest}`), ''] : []),
    '做法：',
    `- 用内置的出图能力（image-generator 子代理，或 generate_image 工具）出图${n > 1 ? `，一共 ${n} 张，一张一张生成` : ''}。`,
    '- 不要写别的文件、不要运行命令、不要联网。',
    '- 最后一条回复里逐行列出每张生成图片的绝对路径；出图失败就原样贴出错误信息，不要编路径。',
  ].join('\n')
}

// Image files written at or after `since` in the given directories (a few levels deep).
function newImages(roots, since, skip) {
  const found = new Map()
  const walk = (d, depth) => {
    let entries = []
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = join(d, e.name)
      if (e.isDirectory()) { if (depth < 3) walk(full, depth + 1); continue }
      if (!e.isFile() || !AUDIT_IMAGE_EXT.has(extname(e.name).toLowerCase()) || skip.has(full)) continue
      let st
      try { st = statSync(full) } catch { continue }
      if (st.size > 0 && st.mtimeMs >= since) { let key = full; try { key = realpathSync(full) } catch {} found.set(key, { path: full, mtimeMs: st.mtimeMs }) }
    }
  }
  for (const r of roots) walk(r, 0)
  return [...found.values()].sort((a, b) => a.mtimeMs - b.mtimeMs).map((f) => f.path)
}

// <outDir>/<name>_NN.<ext>, taking the next free number: earlier pictures are never overwritten.
function saveDrawn(outDir, name, sources) {
  mkdirSync(outDir, { recursive: true })
  let i = 1
  return sources.map((src) => {
    const ext = extname(src).toLowerCase() || '.jpg'
    let dest
    do { dest = join(outDir, `${name}_${String(i).padStart(2, '0')}${ext}`); i += 1 } while (existsSync(dest))
    copyFileSync(src, dest)
    return dest
  })
}

async function executeDraw({ task, n, files, outDir, name, model, effort, timeoutMs, account = 'auto' }) {
  removeStaleRunDirs()
  const dir = mkdtempSync(join(tmpdir(), DRAW_DIR_PREFIX))
  const copied = copyInto(dir, files)
  const skip = new Set(copied.map((c) => c.dest))
  // Each run's own pictures; agy is told to paste the image tool's error into its reply, so a quota
  // error can arrive in a SUCCESS turn: the reply counts as evidence when no picture came out.
  const r = await runOnAccounts({
    account, sessionId: '', cwd: dir, timeoutMs, bridge: 'gemimg', model,
    args: { prompt: buildDrawPrompt(task, n, copied), model, effort, sessionId: '', timeoutMs },
    judge: (x) => {
      const since = Date.now() - Number(x.wallSec || 0) * 1000 - 2000
      const convs = [x.conversationId, ...x.subagents].filter(Boolean)
      x.sources = newImages([dir, ...convs.map((c) => join(BRAIN_DIR, c))], since, skip)
      return { failed: !x.sources.length, extra: [x.result?.response] }
    },
  })
  const wallSec = r.wallSec
  let saved = []
  let saveError = ''
  try { saved = saveDrawn(outDir, name, r.sources || []) } catch (err) { saveError = String(err?.message || err) }
  rmSync(dir, { recursive: true, force: true })

  const response = (r.result?.response || '').trim()
  const denied = r.result?.denied_actions || []
  const failed = !saved.length
  const parts = []
  if (r.timedOut) parts.push(`agy timed out after ${timeoutMs} ms.`)
  else if (r.code !== 0) parts.push(`agy exited with code ${r.code}.`)
  else if (r.result && r.result.status !== 'SUCCESS') parts.push(`agy status: ${r.result.status}`)
  parts.push(saved.length
    ? `## Generated images (${saved.length}${saved.length !== n ? `, asked for ${n}` : ''})\n${saved.join('\n')}`
    : `## No image was produced${saveError ? ` (saving failed: ${saveError})` : ''}\nNothing new under ${BRAIN_DIR}/<conversation> or the workspace. Read Gemini's message below for the reason.`)
  parts.push(`## Gemini final message\n${response || '(empty)'}`)
  if (denied.length) parts.push(`## Denied actions\n${denied.map((d) => `- ${d.display_name || d.action}`).join('\n')}`)
  if (r.toolErrors.length) parts.push(`## Tool errors\n${r.toolErrors.map((e) => `- ${e.name}: ${e.message}`).join('\n')}`)
  const errLines = r.stderr.split('\n').filter((l) => l.trim())
  if (failed && errLines.length) parts.push(`## stderr (tail)\n${errLines.slice(-20).join('\n')}`)
  if (failed && /sign in|log ?in|unauthenticated|not signed/i.test(r.stderr)) parts.push('agy is not signed in: run `agy` once in a terminal and sign in.')
  parts.push([
    `[gemimg] model: ${model}${effort ? `, effort ${effort}` : ''}; ${wallSec} s wall; conversation ${r.conversationId || '(unknown)'}`,
    accountLine(r, { image: true }),
    r.result?.usage ? `usage: ${JSON.stringify(r.result.usage)}` : '',
    'Open the files and look before using them: the bridge only checks that image files exist.',
  ].filter(Boolean).join('\n'))
  return { text: parts.join('\n\n'), isError: failed, final: saved.join('\n') }
}

const drawBridge = {
  name: 'gemini-image-mcp',
  prefix: 'gemimg',
  version: SERVER_VERSION,
  jobsRoot,
  maxConcurrent,
  instructions: 'Image generation by Gemini (Antigravity CLI). Describe the picture in `prompt`; files are saved under outDir (default <cwd>/tmp/gemini-images). A picture takes about a minute: gemimg_run is fine for one, for several use gemimg_start then gemimg_wait. Look at the files yourself before using them.',
  description: [
    'Generate images with Gemini through the Antigravity CLI (`agy`, default gemini-4-carbon-low, which hands the prompt unchanged to agy\'s built-in image-generator subagent and draws once).',
    'Write `prompt` as the full description of the picture: subject, style, composition, background, any text in the image. Size and aspect ratio can only be asked for in the prompt (in testing the output was a 1024x1024 JPEG).',
    'agy runs in an empty temp workspace, so project files are never touched; reference pictures in `images` are copied there. Finished pictures are copied to outDir as <name>_01.jpg, _02 ... without overwriting earlier files.',
    'The result lists the saved paths. The bridge only checks that image files were produced, not what they show.',
    ACCOUNT_NOTE,
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'Full description of the picture to generate.' },
      cwd: { type: 'string', description: 'Base directory for relative paths (outDir, images). Defaults to the project root.' },
      n: { type: 'integer', minimum: 1, maximum: DRAW_MAX_N, description: `How many pictures. Default 1, max ${DRAW_MAX_N}.` },
      images: { type: 'array', items: { type: 'string' }, description: 'Optional reference pictures, absolute or relative to cwd. Copied, never modified.' },
      outDir: { type: 'string', description: `Where to save, absolute or relative to cwd. Default ${DRAW_OUT_DIR}.` },
      name: { type: 'string', description: 'File name prefix; files are <name>_01.jpg, ... Default "image".' },
      model: { type: 'string', description: 'agy model id of the agent that relays to the image tool. Default gemini-4-carbon-low (`agy models` lists all). Faster tiers (gemini-4-hydrogen-*) are untested here; in 2026-11 the old Flash model rewrote the prompt and redrew 2-3 times.' },
      effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Optional agy --effort override.' },
      timeoutMs: { type: 'integer', minimum: 10000, maximum: MAX_TIMEOUT_MS, description: 'Defaults to 900000 (15 min), max 60 min.' },
      ...ACCOUNT_PROPS,
    },
    required: ['prompt'],
  },
  cancelGraceMs: 5_000,
  title: (a) => `image: ${a.task}`,
  prepare: prepareDraw,
  execute: executeDraw,
  describe,
}

runBridge(AUDIT ? auditBridge : DRAW ? drawBridge : imageBridge)
