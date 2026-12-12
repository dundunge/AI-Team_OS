#!/usr/bin/env node

/**
 * Minimal stdio MCP server for delegating one task to Codex CLI (`codex exec`).
 *
 * Main use: art. Codex has a built-in image generation skill; the generated
 * PNGs land in ~/.codex/generated_images/<thread>/ and Codex copies them where
 * the task says. This server also reports every PNG generated during the run,
 * so the caller can find them even if Codex forgot to copy.
 *
 * Follow-ups (rework on the same pictures) should pass `sessionId` from the
 * previous result, which runs `codex exec resume <id>` with the full history.
 *
 * Calls run as background jobs (../mcp-jobs/jobs.mjs): codex_start / _wait /
 * _result / _cancel, codex_run = start + one wait.
 *
 * Multi-account: with CODEX_ACCOUNTS=acc1,acc2,acc3 each job picks one of
 * the logged-in homes ~/.codex-accN (reset_5h_first order, see accounts.mjs), and falls back to
 * CODEX_HOME (the relay) per CODEX_ACCOUNTS_FALLBACK. Without CODEX_ACCOUNTS nothing changes.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import {
  runBridge, spawnLogged, stopChild, currentJobDir, jobCancelled, setProgressNote, tryTakeSlot, releaseSlotLock, countSlots,
} from '../mcp-jobs/jobs.mjs'
import {
  parseAccounts, stateStore, rankAccounts, earliestRecovery, effectiveUsage, readSessionSnapshot, findSessionFile, fetchWham,
  recordSnapshot, recordSession, markQuota, markAuth, markCapacity, modelKey, clearErrorsOnSuccess, classifyError, quotaResetAt, usageLine, fmtTime,
  scrub, statusLines, STALE_MS,
} from './accounts.mjs'
import { applyProxyDefaults } from '../mcp-jobs/proxy.mjs'

const SERVER_NAME = 'codex-mcp'
const SERVER_VERSION = '0.3.0'
// Jobs run in the background now, so the timeout only guards against a hung CLI.
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000
const MAX_TIMEOUT_MS = 3 * 60 * 60 * 1000
const OUTPUT_LIMIT = 60_000

const DEFAULT_CLI = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
applyProxyDefaults() // 沿用已有代理变量或 AI_BRIDGE_PROXY；都没有就不注入（直连），见 mcp-jobs/proxy.mjs
const cliPath = process.env.CODEX_CLI_PATH || DEFAULT_CLI
const defaultCwd = process.env.CODEX_DEFAULT_CWD || process.cwd()
const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')
// Default model when a job names none: the `model` line of the main ~/.codex/config.toml (what the Codex
// desktop app updates). Read on every job and passed as -m, because the account homes (~/.codex-accN)
// have their own config.toml without a model line and would otherwise fall back to the CLI's built-in default.
const mainConfig = join(homedir(), '.codex', 'config.toml')
export function defaultModel(file = mainConfig) {
  let conf = ''
  try { conf = readFileSync(file, 'utf8') } catch { return undefined }
  // top-level key only: stop at the first [table]
  const top = conf.split(/^\s*\[/m)[0]
  const m = top.match(/^\s*model\s*=\s*"([^"]+)"/m)
  return m ? m[1] : undefined
}
const imagesRoot = join(codexHome, 'generated_images')
// Absolute, so workers (cwd = their job dir) share it; runBridge passes it on as AI_JOBS_DIR.
const jobsRoot = resolve(process.env.AI_JOBS_DIR || join(defaultCwd, 'tmp/ai-jobs'))
const maxConcurrent = Math.max(1, Number(process.env.CODEX_MAX_CONCURRENT) || 2)

// ---------- multi-account settings (all inert without CODEX_ACCOUNTS) ----------
const ACCOUNTS = parseAccounts(process.env.CODEX_ACCOUNTS, homedir())
const multi = ACCOUNTS.length > 0
const FALLBACK = ['relay', 'wait', 'fail'].includes(process.env.CODEX_ACCOUNTS_FALLBACK) ? process.env.CODEX_ACCOUNTS_FALLBACK : 'relay'
const perAccount = Math.max(1, Number(process.env.CODEX_ACCOUNT_MAX_CONCURRENT) || 4)
const autopause5h = Number(process.env.CODEX_AUTOPAUSE_5H) > 0 ? Number(process.env.CODEX_AUTOPAUSE_5H) : 90
const whamUrl = process.env.CODEX_WHAM_URL || 'https://chatgpt.com/backend-api/wham/usage' // 'off' = never ask
const WAIT_POLL_MS = Math.max(200, Number(process.env.CODEX_ACCOUNT_WAIT_POLL_MS) || 15_000)
const MAX_SWITCHES = 2
// "Selected model is at capacity": that model on that account rests this long.
const modelCooldownMs = Math.max(1, Number(process.env.CODEX_MODEL_COOLDOWN_MIN) || 10) * 60_000
const store = multi ? stateStore(join(jobsRoot, '_codex_accounts.json')) : null
const acctSlots = (name) => join(jobsRoot, '_slots', `codex-acct-${name}`)
const relaySlots = join(jobsRoot, '_slots', 'codex-relay')
// Job-level slots: every account's share plus the relay's own CODEX_MAX_CONCURRENT.
const bridgeMax = multi ? perAccount * ACCOUNTS.length + maxConcurrent : maxConcurrent

// MCP servers from ~/.codex/config.toml that must not start inside delegated runs:
// dsh would allow recursive delegation. Add more (comma-separated) via CODEX_DISABLED_MCP.
const DISABLED_MCP = (process.env.CODEX_DISABLED_MCP || 'dsh').split(',').filter(Boolean)

const RESULT_HINT = '\n\n（完成后，最后一条回复请列出本次产出或修改的每个文件的绝对路径，一行一个。）'

function listImages(sinceMs, threadId, root = imagesRoot) {
  const found = []
  if (!existsSync(root)) return found
  for (const dir of readdirSync(root)) {
    if (threadId && dir !== threadId) continue
    const full = join(root, dir)
    let st
    try { st = statSync(full) } catch { continue }
    if (!st.isDirectory() || st.mtimeMs < sinceMs) continue
    for (const f of readdirSync(full)) {
      const p = join(full, f)
      try { if (statSync(p).mtimeMs >= sinceMs) found.push(p) } catch {}
    }
  }
  return found.sort()
}

// An account home only gets "disable" flags for MCP servers its own config.toml defines.
function disabledMcpFor(home) {
  if (!home || home === codexHome) return DISABLED_MCP
  let conf = ''
  try { conf = readFileSync(join(home, 'config.toml'), 'utf8') } catch {}
  return DISABLED_MCP.filter((name) => conf.includes(`[mcp_servers.${name}]`) || conf.includes(`mcp_servers.${name}.`))
}

function buildArgs({ task, cwd, sessionId, model, effort, images, sandbox, lastFile, home }) {
  const common = [
    '--skip-git-repo-check',
    '--json',
    '-o', lastFile,
    '-c', 'approval_policy="never"',
    '-c', `sandbox_mode="${sandbox}"`,
    ...disabledMcpFor(home).flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`]),
    ...(model ? ['-m', model] : []),
    ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
    ...images.flatMap((img) => ['-i', img]),
  ]
  if (sessionId) return ['exec', 'resume', ...common, sessionId, task]
  return ['exec', ...common, '-C', cwd, task]
}

function runCodex(opts, timeoutMs) {
  return new Promise((resolvePromise) => {
    const lastFile = join(currentJobDir(), 'last.txt')
    const args = buildArgs({ ...opts, lastFile })
    const env = opts.home && opts.home !== codexHome ? { ...process.env, CODEX_HOME: opts.home } : process.env
    const child = spawnLogged(cliPath, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], env })
    let threadId = opts.sessionId || ''
    let buffer = ''
    const commands = []
    const errors = []
    const changed = []
    let stderr = ''
    let usage = null
    let timedOut = false
    let settled = false
    const done = (r) => { if (settled) return; settled = true; clearTimeout(timer); resolvePromise(r) }
    const lastText = () => { try { return readFileSync(lastFile, 'utf8') } catch { return '' } }

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString()
      let nl
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        let ev
        try { ev = JSON.parse(line) } catch { continue }
        if (ev.type === 'thread.started' && ev.thread_id) threadId = ev.thread_id
        if (ev.type === 'turn.completed' && ev.usage) usage = ev.usage
        if (ev.type === 'item.completed' && ev.item?.type === 'command_execution' && ev.item.command) {
          commands.push(ev.item.command.slice(0, 300))
        }
        if (ev.type === 'item.completed' && ev.item?.type === 'file_change') {
          for (const c of Array.isArray(ev.item.changes) ? ev.item.changes : [{}]) changed.push(String(c?.path || '(file change)'))
        }
        if (ev.type === 'error' && ev.message) errors.push(String(ev.message).slice(0, 500))
        if (ev.type === 'turn.failed') errors.push(String(ev.error?.message || 'turn failed').slice(0, 500))
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
      if (stderr.length > OUTPUT_LIMIT) stderr = stderr.slice(-OUTPUT_LIMIT)
    })
    // TERM, then KILL after 5 s; if the pipes still do not close, return without waiting for them.
    const timer = setTimeout(() => {
      timedOut = true
      stopChild(child, () => done({ code: null, timedOut, threadId, last: lastText(), commands, stderr: `${stderr}\n(codex did not exit after SIGKILL; stopped waiting)`, usage, errors, changed }))
    }, timeoutMs)
    child.on('close', (code) => done({ code, timedOut, threadId, last: lastText(), commands, stderr, usage, errors, changed }))
    child.on('error', (err) => done({ code: -1, timedOut, threadId, last: '', commands, stderr: String(err), usage, errors, changed }))
  })
}

function prepare(a) {
  if (typeof a.task !== 'string' || !a.task.trim()) return { error: '`task` is required.' }
  const cwd = resolve(a.cwd || defaultCwd)
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return { error: `cwd does not exist: ${cwd}` }
  const images = Array.isArray(a.images) ? a.images.map((p) => resolve(cwd, p)) : []
  const missing = images.filter((p) => !existsSync(p))
  if (missing.length) return { error: `image not found: ${missing.join(', ')}` }
  return { args: {
    task: a.task,
    cwd,
    images,
    timeoutMs: Number.isInteger(a.timeoutMs) ? Math.min(Math.max(a.timeoutMs, 10_000), MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS,
    sandbox: a.sandbox === 'read-only' ? 'read-only' : 'workspace-write',
    sessionId: typeof a.sessionId === 'string' && a.sessionId.trim() ? a.sessionId.trim() : undefined,
    model: typeof a.model === 'string' && a.model.trim() ? a.model.trim() : defaultModel(),
    effort: a.reasoningEffort,
  } }
}

async function execute(a) {
  if (multi) return executeMulti(a)
  const { text, isError, final } = await executeOn(a, codexHome)
  return { text, isError, final }
}

async function executeOn({ task, cwd, images, timeoutMs, sandbox, sessionId, model, effort }, home) {
  const started = Date.now() - 1000
  const r = await runCodex({
    task: task + (sandbox === 'read-only' ? '' : RESULT_HINT), cwd, sessionId, model, effort, images, sandbox, home,
  }, timeoutMs)
  const generated = listImages(started, r.threadId, join(home, 'generated_images'))
  return { ...formatRun(r, generated, timeoutMs), run: r, generated }
}

function formatRun(r, generated, timeoutMs) {
  const parts = []
  if (r.timedOut) parts.push(`Codex timed out after ${timeoutMs} ms.`)
  else if (r.code !== 0) parts.push(`Codex exited with code ${r.code}.`)
  parts.push(`## Codex final message\n${r.last.trim() || '(empty)'}`)
  parts.push(`## Generated images this run (${generated.length})\n${generated.join('\n') || '(none)'}`)
  if (r.commands.length) parts.push(`## Commands run (${r.commands.length})\n${r.commands.slice(-15).map((c) => `- ${c.replace(/\s+/g, ' ')}`).join('\n')}`)
  const errLines = r.stderr.split('\n').filter((l) => l.trim() && !/rmcp::transport|127\.0\.0\.1:3000/.test(l))
  if ((r.code !== 0 || r.timedOut) && errLines.length) parts.push(`## stderr (tail)\n${errLines.slice(-30).join('\n')}`)
  parts.push(`sessionId: ${r.threadId || '(unknown)'}${r.usage ? `\nusage: ${JSON.stringify(r.usage)}` : ''}\n(pass sessionId to continue this Codex conversation, e.g. for rework)`)
  return { text: parts.join('\n\n'), isError: r.code !== 0 || r.timedOut, final: r.last.trim() }
}

// ---------- multi-account ----------

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))
const jobLabel = () => currentJobDir().split('/').pop() || `pid-${process.pid}`
let heldSlot = null // the account or relay slot this worker holds; freed on exit, also after cancel
process.on('exit', () => releaseSlotLock(heldSlot))
const release = () => { releaseSlotLock(heldSlot); heldSlot = null }
const busy = (name) => countSlots(acctSlots(name), perAccount)

// Commands that only read; anything else in a writable sandbox counts as "may have written".
const READ_ONLY_CMD = /^(?:\S*\/)?(?:(?:ba|z)?sh\s+-l?c\s+)?['"]?\s*(?:cat|ls|sed\s+-n|rg|grep|head|tail|find|wc|pwd|echo|stat|file|which|tree|nl|git\s+(?:status|log|diff|show))\b/

function mayHaveWritten(r, generated, sandbox) {
  if (r.changed.length || generated.length) return true
  if (sandbox === 'read-only') return false
  return r.commands.some((c) => !READ_ONLY_CMD.test(c.trim()))
}

/** Ask wham/usage for accounts whose data is stale (> 30 min) or whose 5h window has passed. */
async function refreshStale() {
  if (whamUrl === 'off') return
  const now = Date.now()
  const due = store.update((s) => {
    const list = []
    for (const a of ACCOUNTS) {
      const st = (s.accounts[a.name] ||= {})
      const u = st.usage
      const stale = !u || now - (u.updatedAt || 0) > STALE_MS || (u.reset5h && u.reset5h * 1000 <= now)
      if (stale && now - (st.whamTriedAt || 0) > 5 * 60_000) { st.whamTriedAt = now; list.push(a) }
    }
    return { ret: list }
  })
  if (!due.length) return
  const got = await Promise.all(due.map(async (a) => ({ a, r: await fetchWham(a.home, whamUrl) })))
  store.update((s) => {
    for (const { a, r } of got) {
      const st = (s.accounts[a.name] ||= {})
      if (r.snap) { recordSnapshot(s, a.name, r.snap); delete st.whamError } else st.whamError = r.error
    }
  })
}

/** Take a slot on the best usable account (or only on `pinned`). */
function pick(exclude, pinned, model) {
  return store.update((s) => {
    const now = Date.now()
    const pool = pinned ? ACCOUNTS.filter((a) => a.name === pinned) : ACCOUNTS
    const { usable, blocked } = rankAccounts(pool, s, { now, threshold: autopause5h, exclude, model, full: (n) => busy(n) >= perAccount })
    for (const account of usable) {
      const slot = tryTakeSlot(acctSlots(account.name), perAccount, jobLabel())
      if (slot) return { ret: { account, slot, before: effectiveUsage(s.accounts[account.name], now) } }
    }
    return { ret: { none: true, blocked, until: earliestRecovery(blocked) } }
  })
}

/** After MAX_SWITCHES: no more accounts are tried; the rest are reported as such and the fallback decides. */
function noneAfterSwitches(model) {
  const now = Date.now()
  const { usable, blocked } = rankAccounts(ACCOUNTS, store.read(), { now, threshold: autopause5h, model, full: (n) => busy(n) >= perAccount })
  const rest = usable.map((account) => ({ account, reason: `not tried (at most ${MAX_SWITCHES} switches)`, until: null }))
  return { none: true, blocked: [...blocked, ...rest], until: earliestRecovery(blocked) }
}

function whyBlocked(blocked) {
  return blocked.map((b) => `${b.account.name}: ${b.reason}${b.until ? ` until ${fmtTime(b.until)}` : ''}`).join('; ') || 'no accounts'
}

/** Which account ran this Codex session: the state file, else a session log in an account home. */
function sessionAccount(sessionId) {
  const rec = store.read().sessions[sessionId]
  if (rec && ACCOUNTS.some((a) => a.name === rec.account)) return rec.account
  return ACCOUNTS.find((a) => findSessionFile(a.home, sessionId))?.name || null
}

async function runRelay(a, notes, meta) {
  const deadline = Date.now() + a.timeoutMs
  while (!(heldSlot = tryTakeSlot(relaySlots, maxConcurrent, jobLabel()))) {
    if (jobCancelled()) return { text: 'cancelled while waiting for a relay slot', isError: true }
    if (Date.now() > deadline) return { text: `Gave up after waiting ${Math.round(a.timeoutMs / 60_000)} min for a relay slot (max ${maxConcurrent}).`, isError: true }
    setProgressNote(`waiting for a relay slot (max ${maxConcurrent})`)
    await sleep(Math.min(WAIT_POLL_MS, 2_000))
  }
  setProgressNote('running on the relay (CODEX_HOME)')
  try {
    const out = await executeOn(a, codexHome)
    const tail = `[codex-mcp] account: relay (${codexHome === join(homedir(), '.codex') ? '~/.codex' : 'CODEX_HOME'})`
    const text = [...notes, out.text, tail].filter(Boolean).join('\n\n')
    return { text: scrub(text), isError: out.isError, final: scrub(out.final), meta: { ...meta, account: 'relay' } }
  } finally { release() }
}

async function executeMulti(a) {
  const notes = []
  const tried = []
  const meta = { account: null, switchedFrom: [] }
  let switches = 0
  let exhausted = false
  let waitedSince = 0
  // Rework stays on the account that holds the conversation; an unknown session is a relay one.
  const pinned = a.sessionId ? sessionAccount(a.sessionId) : null
  if (a.sessionId && !pinned) return runRelay(a, [], meta)
  const policy = pinned ? (FALLBACK === 'fail' ? 'fail' : 'wait') : FALLBACK
  const mk = modelKey(a.model)

  for (;;) {
    if (jobCancelled()) return { text: 'cancelled', isError: true }
    await refreshStale().catch(() => {})
    const got = exhausted && policy !== 'wait' ? noneAfterSwitches(a.model) : pick(tried, pinned, a.model)
    if (got.none) {
      const when = got.until ? fmtTime(got.until) : 'unknown'
      const why = whyBlocked(got.blocked)
      if (policy === 'relay') {
        notes.push(`(no Codex account free: ${why}; fell back to the relay)`)
        return runRelay(a, notes, meta)
      }
      // Only busy (all slots taken): that clears by itself, so even 'fail' queues.
      const onlyBusy = got.blocked.some((b) => b.reason === 'busy') && got.blocked.every((b) => b.reason === 'busy' || b.reason === 'tried')
      if (policy === 'fail' && !onlyBusy) {
        const hint = pinned ? ` This sessionId belongs to ${pinned}; to go on elsewhere, start again without sessionId and attach the last result as reference.` : ''
        return { text: scrub([...notes, `No Codex account can take this job now (${why}). Earliest recovery: ${when}.${hint}`].join('\n\n')), isError: true, meta: { ...meta, earliestRecovery: got.until } }
      }
      waitedSince ||= Date.now()
      if (Date.now() - waitedSince > a.timeoutMs) {
        return { text: scrub([...notes, `Gave up after waiting ${Math.round(a.timeoutMs / 60_000)} min for ${pinned || 'a Codex account'} (${why}). Earliest recovery: ${when}.`].join('\n\n')), isError: true, meta }
      }
      setProgressNote(`waiting for ${pinned || 'an account'}: ${why}; earliest ${when}`)
      await sleep(WAIT_POLL_MS)
      continue
    }
    waitedSince = 0
    heldSlot = got.slot
    const { account, before } = got
    meta.account = account.name
    setProgressNote(`running on ${account.name}`)
    let out
    try { out = await executeOn(a, account.home) } finally { release() }
    const r = out.run
    const after = readSessionSnapshot(account.home, r.threadId)
    const failed = r.code !== 0 || r.timedOut
    const errText = [...r.errors, r.stderr].join('\n')
    const kind = failed ? classifyError(errText) : ''
    const resetAt = kind === 'quota' ? quotaResetAt(after, errText) : kind === 'capacity' ? Date.now() + modelCooldownMs : null
    store.update((s) => {
      recordSnapshot(s, account.name, after)
      if (r.threadId) recordSession(s, r.threadId, account.name)
      if (kind === 'capacity') markCapacity(s, account.name, a.model, resetAt, r.errors[0] || 'model at capacity')
      else if (kind === 'quota') markQuota(s, account.name, resetAt, r.errors[0] || 'usage limit')
      else if (kind === 'auth') markAuth(s, account.name, r.errors[0] || 'unauthorized')
      else if (!failed) clearErrorsOnSuccess(s, account.name)
    })
    meta.usageBefore = before
    meta.usageAfter = after
    const line = usageLine(account.name, before, after)

    if (kind) {
      const wrote = mayHaveWritten(r, out.generated, a.sandbox)
      const what = kind === 'capacity' ? `reported model ${mk} at capacity (that model rests on ${account.name} until ${fmtTime(resetAt)}; other models stay usable)`
        : kind === 'quota' ? `hit its usage limit (cooling down until ${fmtTime(resetAt)})` : `login is no longer valid (401; paused 6 h, run \`codex login\` for ${account.name})`
      if (!wrote && !pinned && switches < MAX_SWITCHES) {
        notes.push(`(account ${account.name} ${what} before writing anything; retried on the next account)`)
        meta.switchedFrom.push(account.name)
        tried.push(account.name)
        switches++
        continue
      }
      // Switches used up, nothing written: the fallback decides (relay / wait / fail).
      if (!wrote && !pinned) {
        notes.push(`(account ${account.name} ${what} before writing anything; no more account switches)`)
        meta.switchedFrom.push(account.name)
        tried.push(account.name)
        exhausted = true
        continue
      }
      if (!wrote && pinned && kind !== 'auth' && policy === 'wait') {
        notes.push(`(account ${account.name} ${what} before writing anything; waiting for it, since this sessionId belongs to it)`)
        continue
      }
      const files = [...new Set([...r.changed, ...out.generated])]
      const head = `Account ${account.name} ${what}.${wrote ? ` The run had already written files, so it was not retried on another account:\n${files.map((f) => `- ${f}`).join('\n') || '- (shell commands ran; see the list below)'}` : ''}${kind === 'quota' || kind === 'capacity' ? `\nEarliest recovery of ${account.name}${kind === 'capacity' ? ` for ${mk}` : ''}: ${fmtTime(resetAt)}.` : ''}`
      return { text: scrub([...notes, head, out.text, line].join('\n\n')), isError: true, final: scrub(out.final), meta: { ...meta, error: kind, wrote, files } }
    }
    return { text: scrub([...notes, out.text, line].join('\n\n')), isError: out.isError, final: scrub(out.final), meta }
  }
}

function accountsStatus() {
  if (!multi) return ''
  const now = Date.now()
  const head = statusLines(ACCOUNTS, store.read(), { now, threshold: autopause5h, busy, maxPer: perAccount })
  return `${head}\n- relay: running ${countSlots(relaySlots, maxConcurrent)}/${maxConcurrent}\nfallback when no account is free: ${FALLBACK}; 5h pause at ${autopause5h}%`
}

// One line of progress from `codex exec --json`: the last command or finished item.
function describe(line) {
  let ev
  try { ev = JSON.parse(line) } catch { return '' }
  if (ev.type === 'item.completed' && ev.item?.type === 'command_execution' && ev.item.command) return `last command: ${ev.item.command.replace(/\s+/g, ' ').slice(0, 150)}`
  if (ev.type === 'item.completed' && ev.item?.type) return `last item: ${ev.item.type}`
  return ''
}

runBridge({
  name: SERVER_NAME,
  prefix: 'codex',
  version: SERVER_VERSION,
  jobsRoot,
  maxConcurrent: bridgeMax,
  ...(multi ? { recentExtra: accountsStatus } : {}),
  instructions: 'Hand art (image generation/editing) or other bounded tasks to Codex CLI; give cwd explicitly. Art and audits take minutes: call codex_start, then codex_wait with the job_id until it returns the result; codex_result fetches it later, even after an MCP restart.',
  description: [
    'Delegate one bounded task to the local Codex CLI (GPT). Main uses: drawing / editing game art with Codex\'s built-in image generation; read-only cross-audit of code (sandbox read-only, reasoningEffort high). Without `model` every account runs the `model` set in ~/.codex/config.toml.',
    'Write the task as a complete brief (or point to a brief file inside cwd and say "read it and do it"); say exactly where output files go.',
    'Codex runs non-interactively with workspace-write sandbox rooted at cwd and never asks for approval.',
    'Returns Codex\'s final message, every PNG generated during the run, and a sessionId. Pass sessionId back for rework so Codex keeps the history.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'The full instruction for Codex.' },
      cwd: { type: 'string', description: 'Absolute working directory (writable root). Defaults to the project root.' },
      images: { type: 'array', items: { type: 'string' }, description: 'Reference image paths to attach (absolute or relative to cwd).' },
      sessionId: { type: 'string', description: 'Continue an earlier Codex conversation (from a previous result).' },
      model: { type: 'string', description: 'Override model. Defaults to the `model` line of ~/.codex/config.toml (read per job, passed to every account).' },
      sandbox: { type: 'string', enum: ['workspace-write', 'read-only'], description: 'Default workspace-write. Use read-only for audits / cross-review (Codex can read but not change files; its findings come back as the final message).' },
      reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'], description: 'Override reasoning effort. Defaults to config (high). Use medium for mechanical art tasks.' },
      timeoutMs: { type: 'integer', minimum: 10000, maximum: MAX_TIMEOUT_MS, description: 'Hard stop for a hung CLI. Defaults to 3600000 (60 min).' },
    },
    required: ['task'],
  },
  prepare,
  execute,
  describe,
})
