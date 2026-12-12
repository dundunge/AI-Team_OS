#!/usr/bin/env node

/**
 * Minimal stdio MCP server for delegating bounded tasks to local Claude Code CLI (`claude -p`),
 * modeled after `../codex-mcp/server.mjs` and built on `../mcp-jobs/jobs.mjs`.
 *
 * Dual mode (`sandbox`):
 *   - `workspace-write` (default): non-interactive file edits & shell commands rooted at `cwd`.
 *   - `read-only`: restricted strictly to `Read,Glob,Grep` for independent code audits/reviews.
 *
 * Default model: `claude-opus-5-5` with effort `high` (overridable per call via `model` / `effort`
 * or `CLAUDE_DEFAULT_MODEL` / `CLAUDE_DEFAULT_EFFORT`; pass `"default"` to omit the flag).
 *
 * Multi-account scheduling (`CLAUDE_ACCOUNTS`, defaulting to CASE's isolated official CLI scopes
 * under `~/Library/Application Support/CASE`): distinguishes `acc1` (`pro-a · example1`), `acc2`
 * (`pro-b · example2`), `acc3` (`pro-c · example3`). By default (`CLAUDE_REQUIRE_ACCOUNT=1`),
 * callers must specify `account` explicitly for new sessions (no switching/probing on manual calls;
 * pass `account: "auto"` to opt into `reset_7d_first` automatic scheduling).
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import {
  runBridge, spawnLogged, stopChild, currentJobDir, jobCancelled, setProgressNote,
  tryTakeSlot, releaseSlotLock, countSlots,
} from '../mcp-jobs/jobs.mjs'
import { applyProxyDefaults } from '../mcp-jobs/proxy.mjs'
import {
  parseAccounts, accountChoicesText, resolveAccount, stateStore, rankAccounts, earliestRecovery, effectiveUsage,
  readCachedUsage, probeAccountUsage, findSessionFile,
  snapshotFromRateLimitEvent, mergeSnapshots,
  recordSnapshot, recordSession, markQuota, markAuth, markCapacity, modelKey,
  clearErrorsOnSuccess, classifyError, quotaResetAt, usageLine, fmtTime,
  scrub, statusLines, isoToSec, STALE_MS, PROBE_RETRY_MS, DEFAULT_PROBE_SCRIPT,
} from './accounts.mjs'

const SERVER_NAME = 'claude-mcp'
const SERVER_VERSION = '0.1.0'
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000
const MAX_TIMEOUT_MS = 3 * 60 * 60 * 1000
const MAX_FILE_BYTES = 20 * 1024 * 1024
const OUTPUT_LIMIT = 60_000
const DESKTOP_CLI_ROOT = join(homedir(), 'Library/Application Support/Claude/claude-code')

applyProxyDefaults() // 默认走本机代理（AI_BRIDGE_PROXY 可改地址或 off 直连），见 mcp-jobs/proxy.mjs

function cmpVersion(a, b) {
  const pa = a.split(/[.\-]/).map((n) => parseInt(n, 10) || 0)
  const pb = b.split(/[.\-]/).map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0)
  }
  return 0
}

function findClaudeCli() {
  if (process.env.CLAUDE_CLI_PATH) return process.env.CLAUDE_CLI_PATH
  for (const p of [join(homedir(), '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']) {
    if (existsSync(p)) return p
  }
  try {
    const vers = readdirSync(DESKTOP_CLI_ROOT).filter((v) => /^\d/.test(v)).sort(cmpVersion).reverse()
    for (const v of vers) {
      let hashes = []
      try { hashes = readdirSync(join(DESKTOP_CLI_ROOT, v)) } catch {}
      for (const h of hashes) {
        const p = join(DESKTOP_CLI_ROOT, v, h, 'claude.app/Contents/MacOS/claude')
        if (existsSync(p)) return p
      }
    }
  } catch {}
  return join(homedir(), '.local/bin/claude')
}

const cliPath = findClaudeCli()
const defaultCwd = process.env.CLAUDE_DEFAULT_CWD || process.cwd()
const defaultModel = process.env.CLAUDE_DEFAULT_MODEL || 'claude-opus-5-5'
const defaultEffort = process.env.CLAUDE_DEFAULT_EFFORT || 'high'
const singleHome = process.env.CLAUDE_HOME || ''
const caseDir = process.env.CLAUDE_CASE_DIR || join(homedir(), 'Library/Application Support/CASE')
const jobsRoot = resolve(process.env.AI_JOBS_DIR || join(defaultCwd, 'tmp/ai-jobs'))
const maxConcurrent = Math.max(1, Number(process.env.CLAUDE_MAX_CONCURRENT) || 2)

// ---------- multi-account settings ----------
const ACCOUNTS = parseAccounts(process.env.CLAUDE_ACCOUNTS, { homeDir: homedir(), caseDir })
const multi = ACCOUNTS.length > 0
const requireAccount = process.env.CLAUDE_REQUIRE_ACCOUNT !== '0'
const FALLBACK = ['fail', 'wait'].includes(process.env.CLAUDE_ACCOUNTS_FALLBACK) ? process.env.CLAUDE_ACCOUNTS_FALLBACK : 'fail'
const perAccount = Math.max(1, Number(process.env.CLAUDE_ACCOUNT_MAX_CONCURRENT) || 2)
const autopause5h = Number(process.env.CLAUDE_AUTOPAUSE_5H) > 0 ? Number(process.env.CLAUDE_AUTOPAUSE_5H) : 90
const probeMode = (process.env.CLAUDE_USAGE_PROBE || 'on').trim().toLowerCase()
const probeScript = process.env.CLAUDE_USAGE_PROBE_SCRIPT || DEFAULT_PROBE_SCRIPT
const pythonPath = process.env.CLAUDE_PYTHON_PATH || '/usr/bin/python3'
const WAIT_POLL_MS = Math.max(200, Number(process.env.CLAUDE_ACCOUNT_WAIT_POLL_MS) || 15_000)
const MAX_SWITCHES = 2
const modelCooldownMs = Math.max(1, Number(process.env.CLAUDE_MODEL_COOLDOWN_MIN) || 10) * 60_000
const store = multi ? stateStore(join(jobsRoot, '_claude_accounts.json')) : null
const acctSlots = (name) => join(jobsRoot, '_slots', `claude-acct-${name}`)
const bridgeMax = multi ? perAccount * ACCOUNTS.length : maxConcurrent

const SESSION_SETTINGS = JSON.stringify({
  remoteControlAtStartup: false,
  disableAllHooks: true,
  disableDeepLinkRegistration: 'disable',
})
const RESULT_HINT = '\n\n（完成后，最后一条回复请列出本次产出或修改的每个文件的绝对路径，一行一个。）'

/**
 * Strip ambient ANTHROPIC_* / CLAUDE* / NODE_OPTIONS so the spawned Claude CLI runs cleanly in the
 * target account's `CLAUDE_CONFIG_DIR` (never inheriting parent Claude session tokens or
 * CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, which would force permissionMode back to `default`).
 */
export function buildClaudeEnv(configDir = '') {
  const aiCallOff = /^(?:off|none|0|false)$/i.test(String(process.env.CLAUDE_AI_CALL_ACCOUNTS || '').trim())
  const keepNodeOpts = process.env.CLAUDE_KEEP_NODE_OPTIONS === '1'
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('ANTHROPIC_') || k.startsWith('CLAUDE')) continue
    if (k === 'ELECTRON_RUN_AS_NODE') continue
    if (k === 'NODE_OPTIONS' && !keepNodeOpts) continue
    env[k] = v
  }
  env.DISABLE_AUTOUPDATER = '1'
  env.DISABLE_TELEMETRY = '1'
  env.DISABLE_ERROR_REPORTING = '1'
  env.DO_NOT_TRACK = '1'
  env.NO_COLOR = '1'
  if (!aiCallOff) env.CLAUDE_CODE_ENTRYPOINT = 'ai-call'
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir
  return env
}

function extraImageDirs(cwd, images) {
  const dirs = new Set()
  const prefix = cwd.endsWith('/') ? cwd : `${cwd}/`
  for (const img of images) {
    if (!img.startsWith(prefix) && img !== cwd) dirs.add(dirname(img))
  }
  return [...dirs]
}

function buildPrompt(task, images, sandbox) {
  const parts = [task]
  if (images.length) {
    parts.push([
      'Attached image/reference files (open each with the Read tool before answering):',
      ...images.map((p, i) => `${i + 1}. ${p}`),
    ].join('\n'))
  }
  if (sandbox !== 'read-only') parts.push(RESULT_HINT.trim())
  return parts.join('\n\n')
}

export function buildArgs({ cwd, sessionId, model, effort, maxTurns, sandbox, images }) {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-chrome',
    '--settings', SESSION_SETTINGS,
  ]
  if (sandbox === 'read-only') {
    args.push('--tools', 'Read,Glob,Grep')
  }
  args.push(
    '--dangerously-skip-permissions',
    '--permission-mode', 'bypassPermissions',
    '--permission-prompts', 'none',
  )
  if (model) args.push('--model', model)
  if (effort) args.push('--effort', effort)
  if (maxTurns) args.push('--max-turns', String(maxTurns))
  for (const d of extraImageDirs(cwd, images || [])) args.push('--add-dir', d)
  if (sessionId) args.push('--resume', sessionId)
  return args
}

function runClaude(opts, timeoutMs) {
  return new Promise((resolvePromise) => {
    const args = buildArgs(opts)
    const env = buildClaudeEnv(opts.configDir)
    const prompt = buildPrompt(opts.task, opts.images, opts.sandbox)
    const child = spawnLogged(cliPath, args, { cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'], env })

    let sessionId = opts.sessionId || ''
    let wireModel = ''
    let buffer = ''
    let stderr = ''
    let lastAssistantText = ''
    let resultEv = null
    let rateSnap = null
    let rateRejected = false
    let rateRejectedAtSec = null
    let apiErrorStatus = null
    const commands = []
    const changed = []
    const tools = []
    const errors = []
    let timedOut = false
    let settled = false
    const done = (r) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(r)
    }

    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString()
      let nl
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        if (!line.trim()) continue
        let ev
        try { ev = JSON.parse(line) } catch { continue }
        if (typeof ev.session_id === 'string' && ev.session_id) sessionId = ev.session_id
        if (ev.type === 'system' && ev.subtype === 'init' && typeof ev.model === 'string' && ev.model) {
          wireModel = ev.model
        }
        if (ev.type === 'assistant') {
          if (typeof ev.message?.model === 'string' && ev.message.model && ev.message.model !== '<synthetic>') {
            wireModel = ev.message.model
          }
          if (typeof ev.api_error_status === 'number') apiErrorStatus = ev.api_error_status
          const blocks = Array.isArray(ev.message?.content) ? ev.message.content : []
          const texts = []
          for (const b of blocks) {
            if (!b || typeof b !== 'object') continue
            if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
            if (b.type === 'tool_use' && b.name) {
              tools.push({ name: b.name, input: b.input || {} })
              if (b.name === 'Bash' && b.input?.command) {
                commands.push(String(b.input.command).slice(0, 300))
              } else if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(b.name)) {
                const fp = b.input?.file_path || b.input?.notebook_path || '(file write)'
                changed.push(String(fp))
              }
            }
          }
          const joined = texts.join('\n').trim()
          if (ev.is_api_error_message || ev.error) {
            if (joined) errors.push(joined.slice(0, 500))
            if (typeof ev.error === 'string') errors.push(ev.error.slice(0, 500))
            else if (ev.error?.message) errors.push(String(ev.error.message).slice(0, 500))
          } else if (joined) {
            lastAssistantText = joined
          }
        }
        if (ev.type === 'rate_limit_event' && ev.rate_limit_info) {
          const info = ev.rate_limit_info
          rateSnap = mergeSnapshots(rateSnap, snapshotFromRateLimitEvent(info))
          if (info.status === 'rejected') {
            rateRejected = true
            const reset = info.resetsAt
              ?? info.unifiedWindows?.five_hour?.resetsAt
              ?? info.unifiedWindows?.seven_day?.resetsAt
              ?? null
            const resetSec = isoToSec(reset)
            if (resetSec) rateRejectedAtSec = resetSec
          }
        }
        if (ev.type === 'result') {
          resultEv = ev
          if (typeof ev.api_error_status === 'number') apiErrorStatus = ev.api_error_status
          if (Array.isArray(ev.errors)) {
            for (const e of ev.errors) {
              const s = typeof e === 'string' ? e : (e?.message || JSON.stringify(e))
              if (s) errors.push(String(s).slice(0, 500))
            }
          }
          if (ev.is_error && typeof ev.result === 'string' && ev.result.trim()) {
            errors.push(ev.result.trim().slice(0, 500))
          }
          if (!wireModel && ev.modelUsage && typeof ev.modelUsage === 'object') {
            wireModel = Object.keys(ev.modelUsage)[0] || ''
          }
        }
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
      if (stderr.length > OUTPUT_LIMIT) stderr = stderr.slice(-OUTPUT_LIMIT)
    })
    const timer = setTimeout(() => {
      timedOut = true
      stopChild(child, () => done({
        code: null, timedOut, sessionId, wireModel, lastAssistantText, resultEv,
        rateSnap, rateRejected, rateRejectedAtSec, apiErrorStatus,
        commands, changed, tools, errors,
        stderr: `${stderr}\n(claude did not exit after SIGKILL; stopped waiting)`,
      }))
    }, timeoutMs)
    child.on('close', (code) => done({
      code, timedOut, sessionId, wireModel, lastAssistantText, resultEv,
      rateSnap, rateRejected, rateRejectedAtSec, apiErrorStatus,
      commands, changed, tools, errors, stderr,
    }))
    child.on('error', (err) => done({
      code: -1, timedOut, sessionId, wireModel, lastAssistantText: '', resultEv: null,
      rateSnap, rateRejected, rateRejectedAtSec, apiErrorStatus,
      commands, changed, tools, errors: [String(err)], stderr: String(err),
    }))
    child.stdin.on('error', () => {})
    child.stdin.end(prompt)
  })
}

const VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

function prepare(a) {
  if (typeof a.task !== 'string' || !a.task.trim()) return { error: '`task` is required.' }
  if (!existsSync(cliPath)) return { error: `claude CLI not found at ${cliPath}.` }
  const cwd = resolve(a.cwd || defaultCwd)
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return { error: `cwd does not exist: ${cwd}` }
  const images = Array.isArray(a.images) ? a.images.map((p) => resolve(cwd, String(p))) : []
  const bad = images.filter((p) => !existsSync(p) || !statSync(p).isFile() || statSync(p).size > MAX_FILE_BYTES)
  if (bad.length) return { error: `not a readable file (or over 20 MB): ${bad.join(', ')}` }
  const rawModel = typeof a.model === 'string' ? a.model.trim() : ''
  const model = rawModel === 'default' ? '' : (rawModel || (defaultModel === 'default' ? '' : defaultModel))
  const rawEffort = typeof a.effort === 'string' ? a.effort.trim().toLowerCase() : ''
  let effort
  if (rawEffort === 'default') effort = ''
  else if (rawEffort) {
    if (!VALID_EFFORTS.includes(rawEffort)) {
      return { error: `effort must be one of ${VALID_EFFORTS.join(', ')}, or "default".` }
    }
    effort = rawEffort
  } else {
    effort = VALID_EFFORTS.includes(defaultEffort) ? defaultEffort : 'high'
  }
  const maxTurns = Number.isInteger(a.maxTurns) ? Math.min(Math.max(a.maxTurns, 2), 200) : undefined
  const sessionId = typeof a.sessionId === 'string' && a.sessionId.trim() ? a.sessionId.trim() : undefined

  let account
  if (multi) {
    if (a.account !== undefined && typeof a.account !== 'string' && typeof a.account !== 'number') {
      return { error: `account must be a string (${accountChoicesText(ACCOUNTS)}, or "auto").` }
    }
    const accRes = resolveAccount(ACCOUNTS, a.account === undefined ? '' : String(a.account))
    if (accRes.error) return { error: accRes.error }
    if (accRes.account) account = accRes.account.name
    else if (accRes.auto) account = 'auto'
    else if (sessionId) account = undefined
    else if (!requireAccount) account = 'auto'
    else {
      return {
        error: `\`account\` is required: specify which Claude account to use (${accountChoicesText(ACCOUNTS)}), or ask the user first. Pass "auto" only if the user explicitly asked for automatic selection.`,
      }
    }
  }

  return {
    args: {
      task: a.task,
      cwd,
      images,
      timeoutMs: Number.isInteger(a.timeoutMs) ? Math.min(Math.max(a.timeoutMs, 10_000), MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS,
      sandbox: a.sandbox === 'read-only' ? 'read-only' : 'workspace-write',
      sessionId,
      model,
      effort,
      maxTurns,
      ...(account !== undefined ? { account } : {}),
    },
  }
}

async function execute(a) {
  if (multi) return executeMulti(a)
  const out = await executeOn(a, singleHome)
  return {
    text: scrub(out.text),
    isError: out.isError,
    final: scrub(out.final),
    meta: { wireModel: out.run.wireModel || a.model || 'default' },
  }
}

async function executeOn(a, configDir) {
  const started = Date.now()
  const r = await runClaude({ ...a, configDir }, a.timeoutMs)
  const wallSec = ((Date.now() - started) / 1000).toFixed(1)
  return { ...formatRun(r, a, wallSec), run: r }
}

function formatRun(r, a, wallSec) {
  const rev = r.resultEv
  const hasErrorResult = !!rev?.is_error
  const textFromResult = typeof rev?.result === 'string' && rev.result.trim() ? rev.result.trim() : ''
  const final = (!hasErrorResult && textFromResult) ? textFromResult : (r.lastAssistantText || (!hasErrorResult ? '' : textFromResult))
  const failed = r.timedOut || r.code !== 0 || hasErrorResult || r.rateRejected || !final
  const parts = []
  if (r.timedOut) parts.push(`Claude timed out after ${a.timeoutMs} ms.`)
  else if (r.code !== 0) parts.push(`Claude exited with code ${r.code}${rev?.subtype && rev.subtype !== 'success' ? ` (${rev.subtype})` : ''}.`)
  else if (hasErrorResult) parts.push(`Claude reported an error${rev?.subtype ? ` (${rev.subtype})` : ''}.`)
  if (r.errors.length && failed) parts.push(`## Claude error\n${[...new Set(r.errors)].join('\n')}`)
  parts.push(`## Claude final message\n${final || '(empty)'}`)
  if (r.changed.length) {
    parts.push(`## Files changed (${r.changed.length})\n${[...new Set(r.changed)].slice(-20).map((f) => `- ${f}`).join('\n')}`)
  }
  if (r.commands.length) {
    parts.push(`## Commands run (${r.commands.length})\n${r.commands.slice(-15).map((c) => `- ${c.replace(/\s+/g, ' ')}`).join('\n')}`)
  }
  const errLines = r.stderr.split('\n').filter((l) => l.trim())
  if (failed && errLines.length) parts.push(`## stderr (tail)\n${errLines.slice(-20).join('\n')}`)
  const cost = typeof rev?.total_cost_usd === 'number' ? `; cost $${rev.total_cost_usd.toFixed(4)}` : ''
  const turns = rev?.num_turns !== undefined ? `${rev.num_turns} turns; ` : ''
  const metaLines = [
    `sessionId: ${r.sessionId || '(unknown)'}`,
    `model: ${r.wireModel || a.model || 'default'}${a.effort ? `, effort ${a.effort}` : ''}; ${turns}${wallSec} s wall${cost}`,
    rev?.usage ? `usage: ${JSON.stringify(rev.usage)}` : '',
    '(pass sessionId to continue this Claude Code conversation, e.g. for rework)',
  ].filter(Boolean).join('\n')
  parts.push(metaLines)
  return { text: parts.join('\n\n'), isError: failed, final }
}

// ---------- multi-account ----------

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))
const jobLabel = () => currentJobDir().split('/').pop() || `pid-${process.pid}`
let heldSlot = null
process.on('exit', () => releaseSlotLock(heldSlot))
const release = () => { releaseSlotLock(heldSlot); heldSlot = null }
const busy = (name) => countSlots(acctSlots(name), perAccount)

const READ_ONLY_CMD = /^(?:\S*\/)?(?:(?:ba|z)?sh\s+-l?c\s+)?['"]?\s*(?:cat|ls|sed\s+-n|rg|grep|head|tail|find|wc|pwd|echo|stat|file|which|tree|nl|git\s+(?:status|log|diff|show))\b/
const MUTATING_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Agent', 'Task'])

function mayHaveWritten(r, sandbox) {
  if (sandbox === 'read-only') return false
  if (r.changed.length) return true
  if (r.tools.some((t) => MUTATING_TOOLS.has(t.name))) return true
  return r.commands.some((c) => !READ_ONLY_CMD.test(c.trim()))
}

/**
 * Sync `<configDir>/.claude.json` `cachedUsageUtilization` into `_claude_accounts.json` (0ms),
 * then probe accounts whose usage is still missing, stale (> 30 min), or past `reset5h`
 * (throttled to at most once every 5 min per account; disabled when `CLAUDE_USAGE_PROBE=off`).
 */
async function syncCachedUsage() {
  const now = Date.now()
  const due = store.update((s) => {
    const list = []
    for (const a of ACCOUNTS) {
      const st = (s.accounts[a.name] ||= {})
      const cached = readCachedUsage(a.configDir, a.binding?.accountHash)
      if (cached) recordSnapshot(s, a.name, cached)
      if (probeMode === 'off' || !a.binding) continue
      const u = st.usage
      const stale = !u || now - (u.updatedAt || 0) > STALE_MS || (u.reset5h && u.reset5h * 1000 <= now)
      if (stale && now - (st.probeTriedAt || 0) > PROBE_RETRY_MS) {
        st.probeTriedAt = now
        list.push(a)
      }
    }
    return { ret: list }
  })
  if (!due.length) return
  const got = await Promise.all(due.map(async (a) => ({
    a,
    r: await probeAccountUsage(a, { cliPath, probeScript, pythonPath }),
  })))
  store.update((s) => {
    for (const { a, r } of got) {
      const st = (s.accounts[a.name] ||= {})
      if (r.snap) {
        recordSnapshot(s, a.name, r.snap)
        delete st.probeError
      } else if (r.error) {
        st.probeError = r.error
      }
    }
  })
}

function pick(exclude, pinned, model) {
  return store.update((s) => {
    const now = Date.now()
    const pool = pinned ? ACCOUNTS.filter((a) => a.name === pinned) : ACCOUNTS
    const { usable, blocked } = rankAccounts(pool, s, {
      now, threshold: autopause5h, exclude, model, full: (n) => busy(n) >= perAccount,
    })
    for (const account of usable) {
      const slot = tryTakeSlot(acctSlots(account.name), perAccount, jobLabel())
      if (slot) return { ret: { account, slot, before: effectiveUsage(s.accounts[account.name], now) } }
    }
    return { ret: { none: true, blocked, until: earliestRecovery(blocked) } }
  })
}

function noneAfterSwitches(model) {
  const now = Date.now()
  const { usable, blocked } = rankAccounts(ACCOUNTS, store.read(), {
    now, threshold: autopause5h, model, full: (n) => busy(n) >= perAccount,
  })
  const rest = usable.map((account) => ({ account, reason: `not tried (at most ${MAX_SWITCHES} switches)`, until: null }))
  return { none: true, blocked: [...blocked, ...rest], until: earliestRecovery(blocked) }
}

function whyBlocked(blocked) {
  return blocked.map((b) => `${b.account.name}: ${b.reason}${b.until ? ` until ${fmtTime(b.until)}` : ''}`).join('; ') || 'no accounts'
}

function sessionAccount(sessionId) {
  const rec = store.read().sessions[sessionId]
  if (rec && ACCOUNTS.some((a) => a.name === rec.account)) return rec.account
  return ACCOUNTS.find((a) => findSessionFile(a.configDir, sessionId))?.name || null
}

function settleRun(a, account, before, out) {
  const r = out.run
  const cachedAfter = readCachedUsage(account.configDir, account.binding?.accountHash)
  const freshCache = cachedAfter && (!before.updatedAt || cachedAfter.updatedAt >= before.updatedAt) ? cachedAfter : null
  let after = r.rateSnap || freshCache
  if (after && r.rateSnap) {
    const donor = freshCache || (before.updatedAt ? before : null)
    if (donor) {
      after = {
        ...after,
        used5h: after.used5h !== null ? after.used5h : (donor.used5h ?? null),
        reset5h: after.reset5h !== null ? after.reset5h : (donor.reset5h ?? null),
        used7d: after.used7d !== null ? after.used7d : (donor.used7d ?? null),
        reset7d: after.reset7d !== null ? after.reset7d : (donor.reset7d ?? null),
      }
    }
  }
  const failed = out.isError
  const errText = [...r.errors, r.stderr, failed ? out.final : ''].join('\n')
  const kind = failed ? classifyError(errText, r.apiErrorStatus, r.rateRejected) : ''
  const resetAt = kind === 'quota'
    ? quotaResetAt(after, errText, Date.now(), r.rateRejectedAtSec)
    : kind === 'capacity' ? Date.now() + modelCooldownMs : null

  store.update((s) => {
    recordSnapshot(s, account.name, after)
    if (r.sessionId) recordSession(s, r.sessionId, account.name)
    if (kind === 'capacity') markCapacity(s, account.name, a.model, resetAt, r.errors[0] || 'model overloaded')
    else if (kind === 'quota') markQuota(s, account.name, resetAt, r.errors[0] || 'usage limit')
    else if (kind === 'auth') markAuth(s, account.name, r.errors[0] || 'unauthorized')
    else if (!failed) clearErrorsOnSuccess(s, account.name)
  })
  return { r, after, kind, resetAt, line: usageLine(account.name, before, after) }
}

function formatKindError(account, a, kind, resetAt, out, r, notes, meta, line) {
  const mk = modelKey(a.model)
  const wrote = mayHaveWritten(r, a.sandbox)
  const what = kind === 'capacity'
    ? `reported model ${mk} overloaded/at capacity (that model rests on ${account.name} until ${fmtTime(resetAt)}; other models stay usable)`
    : kind === 'quota'
      ? `hit its usage limit (cooling down until ${fmtTime(resetAt)})`
      : `login is no longer valid (401; paused 6 h, re-authenticate ${account.name} via CASE or \`CLAUDE_CONFIG_DIR="${account.configDir}" claude auth login\`)`
  const files = [...new Set([...r.changed, ...r.commands.filter((c) => !READ_ONLY_CMD.test(c.trim())).map((c) => `(bash) ${c}`)])]
  const head = `Account ${account.name} ${what}.${wrote ? ` The run had already written/modified workspace state, so it was not retried on another account:\n${files.map((f) => `- ${f}`).join('\n') || '- (mutating tools ran; see details below)'}` : ''}${kind === 'quota' || kind === 'capacity' ? `\nEarliest recovery of ${account.name}${kind === 'capacity' ? ` for ${mk}` : ''}: ${fmtTime(resetAt)}.` : ''}`
  return {
    what,
    wrote,
    response: {
      text: scrub([...notes, head, out.text, line].join('\n\n')),
      isError: true,
      final: scrub(out.final),
      meta: { ...meta, error: kind, wrote, files },
    },
  }
}

async function executeManual(a, account) {
  const meta = { account: account.name, switchedFrom: [], wireModel: a.model || 'default' }
  const deadline = Date.now() + a.timeoutMs
  let slot = null
  while (!(slot = tryTakeSlot(acctSlots(account.name), perAccount, jobLabel()))) {
    if (jobCancelled()) return { text: 'cancelled while waiting for a slot', isError: true }
    if (Date.now() > deadline) {
      return {
        text: scrub(`Gave up after waiting ${Math.round(a.timeoutMs / 60_000)} min for a slot on ${account.name} (max ${perAccount}).`),
        isError: true,
        meta,
      }
    }
    setProgressNote(`waiting for a slot on ${account.name} (max ${perAccount})`)
    await sleep(Math.min(WAIT_POLL_MS, 2_000))
  }
  heldSlot = slot
  const before = store.update((s) => {
    const now = Date.now()
    const cached = readCachedUsage(account.configDir, account.binding?.accountHash)
    if (cached) recordSnapshot(s, account.name, cached)
    return { ret: effectiveUsage(s.accounts[account.name], now) }
  })
  meta.usageBefore = before
  setProgressNote(`running on ${account.name}`)
  let out
  try { out = await executeOn(a, account.configDir) } finally { release() }
  if (out.run.wireModel) meta.wireModel = out.run.wireModel
  const { r, after, kind, resetAt, line } = settleRun(a, account, before, out)
  meta.usageAfter = after
  if (kind) return formatKindError(account, a, kind, resetAt, out, r, [], meta, line).response
  return {
    text: scrub([out.text, line].join('\n\n')),
    isError: out.isError,
    final: scrub(out.final),
    meta,
  }
}

async function executeMulti(a) {
  const pinned = a.sessionId ? sessionAccount(a.sessionId) : null
  if (a.sessionId && !pinned) {
    return {
      text: scrub(`sessionId ${a.sessionId} was not found in any configured Claude account (${ACCOUNTS.map((x) => x.name).join(', ')}). Start without sessionId to open a new session.`),
      isError: true,
      meta: { account: null, switchedFrom: [], wireModel: a.model || 'default' },
    }
  }
  if (a.sessionId && a.account && a.account !== 'auto' && a.account !== pinned) {
    return {
      text: scrub(`sessionId ${a.sessionId} belongs to ${pinned}, not ${a.account}. Omit \`account\` or pass "${pinned}" to resume it, or omit \`sessionId\` to start fresh on ${a.account}.`),
      isError: true,
      meta: { account: null, switchedFrom: [], wireModel: a.model || 'default' },
    }
  }
  const useManual = a.account !== 'auto' && (Boolean(a.account) || requireAccount)
  if (useManual) {
    const targetName = a.account || pinned
    const account = ACCOUNTS.find((x) => x.name === targetName)
    if (!account) {
      return {
        text: scrub(`Account ${targetName} is not configured. Available accounts: ${accountChoicesText(ACCOUNTS)}.`),
        isError: true,
        meta: { account: null, switchedFrom: [], wireModel: a.model || 'default' },
      }
    }
    return executeManual(a, account)
  }

  return executeAuto(a, pinned)
}

async function executeAuto(a, pinned) {
  const notes = []
  const tried = []
  const meta = { account: null, switchedFrom: [], wireModel: a.model || 'default' }
  let switches = 0
  let runs = 0
  let exhausted = false
  let waitedSince = 0
  const policy = FALLBACK
  // `wait` lets accounts that already failed this job come back once their own cooldown ends; cap total runs.
  const maxRuns = MAX_SWITCHES + 1 + ACCOUNTS.length

  for (;;) {
    if (jobCancelled()) return { text: 'cancelled', isError: true }
    await syncCachedUsage().catch(() => {})
    const got = exhausted && policy !== 'wait' ? noneAfterSwitches(a.model) : pick(tried, pinned, a.model)
    if (got.none) {
      if (policy === 'wait' && tried.length) {
        // Accounts that failed this job carry their own cooldown/auth marks in the state file, so
        // blockReason keeps them out (with an exact `until`) until they recover; `tried` would hide them forever.
        tried.length = 0
        continue
      }
      const when = got.until ? fmtTime(got.until) : 'unknown'
      const why = whyBlocked(got.blocked)
      // Only busy (slots full): always queue so callers don't fail on momentary concurrency spikes.
      const onlyBusy = got.blocked.some((b) => b.reason === 'busy')
        && got.blocked.every((b) => b.reason === 'busy' || b.reason === 'tried')
      if (policy === 'fail' && !onlyBusy) {
        const hint = pinned
          ? ` This sessionId belongs to ${pinned}; to continue elsewhere, start again without sessionId and summarize/attach the previous result.`
          : ''
        return {
          text: scrub([...notes, `No Claude account can take this job now (${why}). Earliest recovery: ${when}.${hint}`].join('\n\n')),
          isError: true,
          meta: { ...meta, earliestRecovery: got.until },
        }
      }
      waitedSince ||= Date.now()
      if (Date.now() - waitedSince > a.timeoutMs) {
        return {
          text: scrub([...notes, `Gave up after waiting ${Math.round(a.timeoutMs / 60_000)} min for ${pinned || 'a Claude account'} (${why}). Earliest recovery: ${when}.`].join('\n\n')),
          isError: true,
          meta,
        }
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
    runs++
    try { out = await executeOn(a, account.configDir) } finally { release() }
    if (out.run.wireModel) meta.wireModel = out.run.wireModel
    const { r, after, kind, resetAt, line } = settleRun(a, account, before, out)
    meta.usageBefore = before
    meta.usageAfter = after

    if (kind) {
      const formatted = formatKindError(account, a, kind, resetAt, out, r, notes, meta, line)
      if (!formatted.wrote && !pinned && switches < MAX_SWITCHES) {
        notes.push(`(account ${account.name} ${formatted.what} before writing anything; retried on the next account)`)
        meta.switchedFrom.push(account.name)
        tried.push(account.name)
        switches++
        continue
      }
      if (!formatted.wrote && !pinned && !(policy === 'wait' && runs >= maxRuns)) {
        notes.push(`(account ${account.name} ${formatted.what} before writing anything; no more account switches)`)
        meta.switchedFrom.push(account.name)
        tried.push(account.name)
        exhausted = true
        continue
      }
      if (!formatted.wrote && pinned && kind !== 'auth' && policy === 'wait') {
        notes.push(`(account ${account.name} ${formatted.what} before writing anything; waiting for it, since this sessionId belongs to it)`)
        continue
      }
      return formatted.response
    }
    return {
      text: scrub([...notes, out.text, line].join('\n\n')),
      isError: out.isError,
      final: scrub(out.final),
      meta,
    }
  }
}

function accountsStatus() {
  if (!multi) return ''
  const now = Date.now()
  const state = store.read()
  for (const a of ACCOUNTS) {
    const cached = readCachedUsage(a.configDir, a.binding?.accountHash)
    if (cached) recordSnapshot(state, a.name, cached)
  }
  const head = statusLines(ACCOUNTS, state, { now, threshold: autopause5h, busy, maxPer: perAccount })
  const modeNote = requireAccount
    ? 'account selection: manual required for new sessions (pass "auto" only if requested)'
    : 'account selection: auto-pick enabled'
  return `${head}\n${modeNote}; auto-fallback: ${FALLBACK}; 5h pause (auto only) at ${autopause5h}%`
}

// One line of progress from `claude -p --output-format stream-json --verbose`.
function describe(line) {
  let ev
  try { ev = JSON.parse(line) } catch { return '' }
  if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
    const tools = ev.message.content.filter((b) => b?.type === 'tool_use')
    const last = tools[tools.length - 1]
    if (last) {
      const inp = last.input || {}
      const detail = inp.command || inp.file_path || inp.pattern || inp.path || ''
      return `last tool: ${last.name}${detail ? ` ${String(detail).replace(/\s+/g, ' ').slice(0, 120)}` : ''}`
    }
  }
  if (ev.type === 'result') return `finished (${ev.subtype || 'done'})`
  return ''
}

const accountListHint = multi ? accountChoicesText(ACCOUNTS) : 'single-account'

runBridge({
  name: SERVER_NAME,
  prefix: 'claude',
  version: SERVER_VERSION,
  jobsRoot,
  maxConcurrent: bridgeMax,
  ...(multi ? { recentExtra: accountsStatus } : {}),
  instructions: `Delegate bounded coding, research, or read-only audit tasks to local Claude Code CLI (default model claude-opus-5-5, effort high); give cwd explicitly. ${multi && requireAccount ? `Always pass \`account\` for new sessions (${accountListHint}); ask the user which account to use if unspecified (do not pass "auto" unless requested). ` : ''}Long tasks take minutes: call claude_start, then claude_wait with the job_id until it returns the result; claude_result fetches it later (or without job_id lists recent jobs and current account quotas), even after an MCP restart.`,
  description: [
    'Delegate one bounded task to the local Claude Code CLI (`claude -p`, default model `claude-opus-5-5`, default effort `high`).',
    'Supports `sandbox: "workspace-write"` (default: non-interactive edits & commands in `cwd`) and `sandbox: "read-only"` (audit/review: only Read, Glob, Grep tools).',
    multi ? `Available accounts: ${accountListHint}. ${requireAccount ? '`account` is REQUIRED for new sessions (ask the user if not specified; never silently pick "auto").' : ''} Passing a named account runs strictly on that account without auto-switching.` : '',
    'Write the task as a complete brief (or point to a brief file inside `cwd`); specify exact output paths when writing files.',
    'Runs non-interactively with MCP servers and hooks disabled (`--strict-mcp-config`, `disableAllHooks`). Returns Claude\'s final message, changed files/commands, usage, and a `sessionId` for follow-ups (`--resume` pinned to its owning account).',
  ].filter(Boolean).join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'The full instruction for Claude Code.' },
      ...(multi ? {
        account: {
          type: 'string',
          description: `Which isolated Claude account to use (${requireAccount ? 'REQUIRED for new sessions; ask the user if unspecified' : 'optional'}). Options: ${accountListHint} (aliases like 1/2/3, a/b/c, pro-a/pro-b/pro-c, or local username also work); pass "auto" only if the user explicitly wants automatic reset_7d_first selection. Optional when resuming via sessionId.`,
        },
      } : {}),
      cwd: { type: 'string', description: 'Absolute working directory. Defaults to the project root.' },
      images: { type: 'array', items: { type: 'string' }, description: 'Reference image paths (absolute or relative to cwd) for Claude to open via Read.' },
      sessionId: { type: 'string', description: 'Continue an earlier Claude Code conversation (from a previous result; pinned to its owning account).' },
      model: { type: 'string', description: 'Model alias or full id (e.g. "claude-opus-5-5", "sonnet", "haiku", or "default" to omit --model). Defaults to "claude-opus-5-5".' },
      sandbox: { type: 'string', enum: ['workspace-write', 'read-only'], description: 'Default "workspace-write". Use "read-only" for audits/reviews (tools restricted to Read,Glob,Grep).' },
      effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max', 'default'], description: 'Reasoning effort level. Defaults to "high"; pass "default" to omit --effort.' },
      maxTurns: { type: 'integer', minimum: 2, maximum: 200, description: 'Optional agent turn cap (--max-turns).' },
      timeoutMs: { type: 'integer', minimum: 10000, maximum: MAX_TIMEOUT_MS, description: 'Hard stop for a hung CLI. Defaults to 3600000 (60 min).' },
    },
    required: ['task'],
  },
  prepare,
  execute,
  describe,
})
