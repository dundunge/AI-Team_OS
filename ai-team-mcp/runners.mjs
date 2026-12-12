/**
 * Unified 5-seat execution & multi-account scheduling engine for ai-team-mcp.
 * Seats:
 *   - claude : Claude Opus 5.5 / Sonnet 5.5 (CASE 3 accounts, auto reset_7d_first + manual pin)
 *   - codex  : Codex gpt-6.2-sol (shadow accounts ~/.codex-t3/acc1..2, auto + manual pin)
 *   - astra  : Codex gpt-6.3-astra (LOCKED read-only, effort high|xhigh)
 *   - grok   : Grok 4.7 (LOCKED read-only, default effort xhigh)
 *   - dsh    : DeepSeek V4.1 Flash Auto (0-quota scout & bounded batch worker, codexFallback=false)
 */

import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  spawnLogged, stopChild, currentJobDir, jobCancelled, setProgressNote,
  tryTakeSlot, releaseSlotLock, countSlots, readJson, writeJsonAtomic,
} from '../mcp-jobs/jobs.mjs'
import {
  parseAccounts as parseClaudeAccounts, accountChoicesText, resolveAccount as resolveClaudeAccount,
  stateStore as claudeStateStore, rankAccounts as rankClaudeAccounts, earliestRecovery as claudeEarliestRecovery,
  effectiveUsage as claudeEffectiveUsage, readCachedUsage, probeAccountUsage, findSessionFile as findClaudeSessionFile,
  snapshotFromRateLimitEvent, mergeSnapshots, recordSnapshot as recordClaudeSnapshot,
  recordSession as recordClaudeSession, markQuota as markClaudeQuota, markAuth as markClaudeAuth,
  markCapacity as markClaudeCapacity, modelKey as claudeModelKey, clearErrorsOnSuccess as clearClaudeErrors,
  classifyError as classifyClaudeError, quotaResetAt as claudeQuotaResetAt, usageLine as claudeUsageLine,
  fmtTime as claudeFmtTime, scrub as claudeScrub, statusLines as claudeStatusLines, shortAccountName,
  blockReason as claudeBlockReason, isoToSec, STALE_MS as CLAUDE_STALE_MS, PROBE_RETRY_MS, DEFAULT_PROBE_SCRIPT,
  extractCompactSessionHandoff,
} from '../claude-mcp/accounts.mjs'
import {
  parseAccounts as parseCodexAccounts, stateStore as codexStateStore, rankAccounts as rankCodexAccounts,
  earliestRecovery as codexEarliestRecovery, effectiveUsage as codexEffectiveUsage, readSessionSnapshot,
  findSessionFile as findCodexSessionFile, fetchWham, recordSnapshot as recordCodexSnapshot,
  recordSession as recordCodexSession, markQuota as markCodexQuota, markAuth as markCodexAuth,
  markCapacity as markCodexCapacity, modelKey as codexModelKey, clearErrorsOnSuccess as clearCodexErrors,
  classifyError as classifyCodexError, quotaResetAt as codexQuotaResetAt, usageLine as codexUsageLine,
  fmtTime as codexFmtTime, scrub as codexScrub, statusLines as codexStatusLines,
  blockReason as codexBlockReason, STALE_MS as CODEX_STALE_MS,
} from '../codex-mcp/accounts.mjs'
import { createExecutor as createDshExecutor } from '../dsh-mcp/dsh-core.mjs'
import {
  SEAT_FAMILY, captureWorkspaceSnapshot, diffWorkspaceSnapshots,
  createIsolatedWorktree, finalizeIsolatedWorktree, removeIsolatedWorktree,
  normalizeAuditTargets, checkCrossAuditGuard, writeJobLineage, resolveGitRepo,
} from './worktree.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const AI_TEAM_ROOT = resolve(HERE, '..')
const DSH_MCP_DIR = join(AI_TEAM_ROOT, 'dsh-mcp')

const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000
const MAX_TIMEOUT_MS = 3 * 60 * 60 * 1000
const MAX_FILE_BYTES = 20 * 1024 * 1024
const OUTPUT_LIMIT = 80_000
const MAX_SWITCHES = 2
const WAIT_POLL_MS = Math.max(200, Number(process.env.AI_TEAM_WAIT_POLL_MS) || 15_000)
/**
 * A claimed (`inUse`) Claude session counts as abandoned after this long, longer than any job may run;
 * a claim whose worker process is gone is abandoned at once.
 */
const IN_USE_STALE_MS = MAX_TIMEOUT_MS + 10 * 60_000

const SHELL_WRITE_SYNTAX = /[>|;&`$(){}]|\r|\n/
// Viewers only: no sed (`w` / `e` commands write and execute), find (-delete / -exec) or tree (-o).
const READ_ONLY_VIEW = /^(?:\S*\/)?(?:(?:ba|z)?sh\s+-l?c\s+)?['"]?\s*(?:cat|ls|rg|grep|head|tail|wc|pwd|echo|stat|file|which|nl|git\s+(?:status|log|diff|show))\b/
const VIEW_WRITE_FLAGS = /(?:^|\s)(?:--output(?:\b|=)|-o(?:\b|=)|--pre(?:\b|=))/

/**
 * True only for one plain viewing command (`cat a`, `git status`, ...). Redirects, pipes, chains,
 * command substitution and output flags (including quoted forms like `'--output=x'`) all count as writes.
 */
export function isReadOnlyBashCommand(cmd) {
  const c = String(cmd ?? '').trim()
  const unquoted = c.replace(/['"\\]/g, '')
  if (!c || SHELL_WRITE_SYNTAX.test(c) || VIEW_WRITE_FLAGS.test(c) || VIEW_WRITE_FLAGS.test(unquoted)) return false
  return READ_ONLY_VIEW.test(c)
}

const pidAlive = (pid) => {
  try { process.kill(pid, 0); return true } catch (err) { return err?.code !== 'ESRCH' }
}

const jobGroupsAlive = (jobDir) => {
  if (!jobDir || typeof jobDir !== 'string') return false
  let raw = ''
  try { raw = readFileSync(join(jobDir, 'cli-groups'), 'utf8') } catch { return false }
  for (const line of raw.split('\n')) {
    const pgid = parseInt(line.trim(), 10)
    if (Number.isInteger(pgid) && pgid > 0 && pidAlive(-pgid)) return true
  }
  return false
}

/**
 * Another job holds a live claim on this session record; `token` is the caller's own claim. A claim is
 * live while its worker process (`inUsePid`) or detached CLI process group (`inUseJobDir/cli-groups`)
 * exists and it is younger than IN_USE_STALE_MS.
 */
export function sessionHeldByOther(rec, token, now = Date.now()) {
  if (!rec || typeof rec !== 'object' || !rec.inUse) return false
  if (token && rec.inUseBy === token) return false
  if (jobGroupsAlive(rec.inUseJobDir)) return true
  const pid = Number(rec.inUsePid)
  if (Number.isInteger(pid) && pid > 0 && !pidAlive(pid)) return false
  return now - (Number(rec.inUseAt) || 0) < IN_USE_STALE_MS
}

/**
 * Claim session `sid` for `token` from process `pid` (creating a bare record owned by `accountName` if
 * missing); false if held. A claimed session also counts as active now (`at`).
 */
export function claimSessionRecord(state, sid, token, now = Date.now(), accountName = '', pid = process.pid, jobDir = '') {
  if (!sid || !token) return false
  let rec = state.sessions[sid]
  if (!rec || typeof rec !== 'object') {
    if (!accountName) return false
    rec = state.sessions[sid] = { account: accountName, at: now }
  }
  if (sessionHeldByOther(rec, token, now)) return false
  rec.at = now
  rec.inUse = true
  rec.inUseAt = now
  rec.inUseBy = token
  rec.inUsePid = pid
  if (jobDir) rec.inUseJobDir = jobDir
  else delete rec.inUseJobDir
  return true
}

/** Release `sid` only if `token` still holds it, so a late release never frees someone else's claim. */
export function releaseSessionRecord(state, sid, token) {
  const rec = state.sessions[sid]
  if (!token || !rec || typeof rec !== 'object' || rec.inUseBy !== token) return false
  rec.inUse = false
  rec.inUseAt = 0
  rec.inUseBy = ''
  rec.inUsePid = 0
  delete rec.inUseJobDir
  return true
}

export const ASTRA_MODEL = 'gpt-6.3-astra'
export const VALID_SEATS = ['claude', 'codex', 'astra', 'grok', 'dsh']
export const VALID_MODES = ['workspace-write', 'read-only', 'worktree']

export function prefixForSeat(seat) {
  if (seat === 'astra') return 'codex'
  return seat
}

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))
const READ_ONLY_CMD = /^(?:\S*\/)?(?:(?:ba|z)?sh\s+-l?c\s+)?['"]?\s*(?:cat|ls|sed\s+-n|rg|grep|head|tail|find|wc|pwd|echo|stat|file|which|tree|nl|git\s+(?:status|log|diff|show))\b/
const RESULT_HINT = '\n\n（完成后，最后一条回复请列出本次产出或修改的每个文件的路径，一行一个。）'
const GROK_REDTEAM_HEADER = '【只读红队审计·严禁改文件·严禁跑命令】仅允许使用只读工具静态读代码。只报告能给出【精确 文件:行号 + 具体复现/触发输入路径】的破坏性缺陷（鉴权越权、注入、并发竞态、死锁、数值越界、状态损坏、资源泄漏、软锁），禁止报代码风格、命名偏好或无实际调用入口的纯理论假设。'
const DSH_READONLY_HEADER = '【只读探路·严禁改文件】全程只读，严禁新建、修改或删除任何文件，严禁执行任何写盘或构建修改命令；仅输出精确的 文件:行号 结构化清单与结论。'

function cmpVersion(a, b) {
  const pa = a.split(/[.\-]/).map((n) => parseInt(n, 10) || 0)
  const pb = b.split(/[.\-]/).map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0)
  }
  return 0
}

export function findClaudeCli() {
  if (process.env.CLAUDE_CLI_PATH) return process.env.CLAUDE_CLI_PATH
  const home = homedir()
  for (const p of [join(home, '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']) {
    if (existsSync(p)) return p
  }
  const desktopRoot = join(home, 'Library/Application Support/Claude/claude-code')
  try {
    const vers = readdirSync(desktopRoot).filter((v) => /^\d/.test(v)).sort(cmpVersion).reverse()
    for (const v of vers) {
      let hashes = []
      try { hashes = readdirSync(join(desktopRoot, v)) } catch {}
      for (const h of hashes) {
        const p = join(desktopRoot, v, h, 'claude.app/Contents/MacOS/claude')
        if (existsSync(p)) return p
      }
    }
  } catch {}
  return join(home, '.local/bin/claude')
}

export function findCodexCli() {
  if (process.env.CODEX_CLI_PATH) return process.env.CODEX_CLI_PATH
  const home = homedir()
  for (const p of [
    join(home, '.local/bin/codex'),
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
  ]) {
    if (existsSync(p)) return p
  }
  return join(home, '.local/bin/codex')
}

export function findGrokCli() {
  return process.env.GROK_CLI_PATH || join(homedir(), '.grok/bin/grok')
}

export function findDshPaths() {
  // Defaults: DSH source checkout at `~/dsh`, run with the current Node; override via env.
  const dshRoot = process.env.DSH_ROOT || join(homedir(), 'dsh')
  return {
    nodePath: process.env.DSH_NODE_PATH || process.execPath,
    cliPath: process.env.DSH_CLI_PATH || join(dshRoot, 'apps/cli/lib/bin.js'),
    dshRoot,
  }
}

export function defaultCodexAccountSpec(home = homedir()) {
  if (process.env.CODEX_ACCOUNTS) return process.env.CODEX_ACCOUNTS
  const t3a1 = join(home, '.codex-t3/acc1')
  const t3a2 = join(home, '.codex-t3/acc2')
  const found = [t3a1, t3a2].filter((p) => existsSync(p))
  return found.length ? found.join(',') : 'acc1,acc2'
}

/**
 * Claude Code reads this from the process environment. `claude -p` with no entrypoint,
 * or with the literal `cli`, relabels itself `sdk-cli`. A custom name is kept.
 * Defaults to `all` (`CLAUDE_AI_CALL_ACCOUNTS`: `all`, comma-separated account names, or `off`).
 */
export const AI_CALL_CLAUDE_ENTRYPOINT = 'ai-call'
export const AI_CALL_CLAUDE_ACCOUNTS_DEFAULT = 'all'

export function shouldUseAiCallEntrypoint(accountName = '', rawSpec = undefined) {
  const spec = String(rawSpec ?? AI_CALL_CLAUDE_ACCOUNTS_DEFAULT).trim().toLowerCase()
  if (!spec || /^(?:off|none|0|false)$/.test(spec)) return false
  if (spec === 'all' || spec === '*') return true
  const acct = String(accountName || '').trim().toLowerCase()
  if (!acct) return false
  return spec.split(',').map((s) => s.trim()).filter(Boolean).includes(acct)
}

export function buildClaudeEnv(configDir = '', source = process.env, accountName = '') {
  const aiCallAccounts = source?.CLAUDE_AI_CALL_ACCOUNTS
  const keepNodeOpts = source?.CLAUDE_KEEP_NODE_OPTIONS === '1'
  const env = {}
  for (const [k, v] of Object.entries(source || {})) {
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
  if (shouldUseAiCallEntrypoint(accountName, aiCallAccounts)) {
    env.CLAUDE_CODE_ENTRYPOINT = AI_CALL_CLAUDE_ENTRYPOINT
  }
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir
  return env
}

export function resolveCodexAccountChoice(accounts, raw) {
  const s = String(raw ?? '').trim().toLowerCase()
  if (!s) return { account: null, auto: false }
  if (s === 'auto') return { account: null, auto: true }
  const normalized = /^[1-9]$/.test(s) ? `acc${s}` : s
  const hit = accounts.find((a) => a.name.toLowerCase() === normalized)
  if (hit) return { account: hit, auto: false }
  return { error: `unknown Codex account "${raw}". Available: ${accounts.map((a) => a.name).join(', ')}, or "auto".` }
}

const DSH_MODELS = [
  { id: 'deepseek-v4.1-flash-auto', file: 'auto_deepseek-v4.1-flash.yml', attempts: 2 },
  { id: 'deepseek-v4.1-flash', file: 'cn_deepseek-v4.1-flash.yml', attempts: 1 },
  { id: 'deepseek-v4.1-flash-free', file: 'global_deepseek-v4.1-flash.yml', attempts: 1 },
  { id: 'deepseek-v4.1-flash-sg', file: 'global_deepseek-v4.1-flash-sg.yml', attempts: 2 },
  { id: 'deepseek-official-flash', file: 'official_deepseek-flash.yml', attempts: 1, offPeakOnly: true },
]

export function createTeamRuntime({ jobsRoot, defaultCwd }) {
  const home = homedir()
  const caseDir = process.env.CLAUDE_CASE_DIR || join(home, 'Library/Application Support/CASE')
  const claudeCli = findClaudeCli()
  const codexCli = findCodexCli()
  const grokCli = findGrokCli()
  const dshPaths = findDshPaths()

  const claudeAccounts = parseClaudeAccounts(process.env.CLAUDE_ACCOUNTS || 'acc1,acc2,acc3', { homeDir: home, caseDir })
  const codexAccounts = parseCodexAccounts(defaultCodexAccountSpec(home), home)

  const claudePerAccount = Math.max(1, Number(process.env.CLAUDE_ACCOUNT_MAX_CONCURRENT) || 2)
  const claudeHighWater5h = Number(process.env.CLAUDE_HIGH_WATER_5H) > 0 ? Number(process.env.CLAUDE_HIGH_WATER_5H) : 70
  const codexPerAccount = Math.max(1, Number(process.env.CODEX_ACCOUNT_MAX_CONCURRENT) || 4)
  const claudeAutopause5h = Number(process.env.CLAUDE_AUTOPAUSE_5H) > 0 ? Number(process.env.CLAUDE_AUTOPAUSE_5H) : 90
  const codexAutopause5h = Number(process.env.CODEX_AUTOPAUSE_5H) > 0 ? Number(process.env.CODEX_AUTOPAUSE_5H) : 90
  const claudeFallback = process.env.CLAUDE_ACCOUNTS_FALLBACK === 'wait' ? 'wait' : 'fail'
  const codexFallback = ['relay', 'wait', 'fail'].includes(process.env.CODEX_ACCOUNTS_FALLBACK) ? process.env.CODEX_ACCOUNTS_FALLBACK : 'fail'
  const claudeProbeMode = (process.env.CLAUDE_USAGE_PROBE || 'on').trim().toLowerCase()
  const claudeProbeScript = process.env.CLAUDE_USAGE_PROBE_SCRIPT || DEFAULT_PROBE_SCRIPT
  const pythonPath = process.env.CLAUDE_PYTHON_PATH || '/usr/bin/python3'
  const whamUrl = process.env.CODEX_WHAM_URL || 'https://chatgpt.com/backend-api/wham/usage'
  const grokBillingUrl = process.env.GROK_BILLING_URL || 'https://cli-chat-proxy.grok.com/v1/billing?format=credits'
  const modelCooldownMs = Math.max(1, Number(process.env.AI_TEAM_MODEL_COOLDOWN_MIN) || 10) * 60_000
  const claudeDefaultModel = process.env.CLAUDE_DEFAULT_MODEL || 'claude-opus-5-5'
  const claudeDefaultEffort = (process.env.CLAUDE_DEFAULT_EFFORT || 'medium').trim().toLowerCase()
  // Directory-wide auto hot-resume is OFF by default so unrelated tasks do not snowball into 200k+ sessions.
  // When opted in via CLAUDE_AUTO_HOT_RESUME=1, keep a 55m 1h-cache TTL and cap strictly below the 200k 2x cliff.
  const autoHotResumeDefault = process.env.CLAUDE_AUTO_HOT_RESUME === '1'
  const hotCacheTtlMs = Math.max(1, Number(process.env.CLAUDE_HOT_CACHE_TTL_MIN) || 55) * 60_000
  const maxHotContextTokens = Math.min(
    180_000,
    Math.max(20_000, Number(process.env.CLAUDE_HOT_CACHE_MAX_CONTEXT) || 80_000),
  )
  const codexDefaultModel = process.env.CODEX_DEFAULT_MODEL || 'gpt-6.2-sol'
  const codexAuditModel = process.env.CODEX_AUDIT_MODEL || ASTRA_MODEL

  const accountStateRoot = resolve(
    process.env.AI_TEAM_ACCOUNT_STATE_DIR || join(home, '.cache', 'ai-team-accounts'),
  )
  mkdirSync(accountStateRoot, { recursive: true })
  const claudeLedgerPath = join(accountStateRoot, 'claude-usage-ledger.jsonl')
  const grokUsagePath = join(accountStateRoot, '_grok_usage.json')

  const claudeStore = claudeAccounts.length ? claudeStateStore(join(accountStateRoot, '_claude_accounts.json')) : null
  const codexStore = codexAccounts.length ? codexStateStore(join(accountStateRoot, '_codex_accounts.json')) : null
  const claudeAcctSlots = (name) => join(accountStateRoot, '_slots', `claude-acct-${name}`)
  const codexAcctSlots = (name) => join(accountStateRoot, '_slots', `codex-acct-${name}`)
  const claudeBusy = (name) => countSlots(claudeAcctSlots(name), claudePerAccount)
  /** Tighten concurrency to 1 once an account's 5h window reaches high-water (>=70%) to prevent parallel 429 blowups. */
  const claudeMaxConcurrentFor = (state, name, now = Date.now()) => {
    if (claudePerAccount <= 1) return 1
    const u = claudeEffectiveUsage(state?.accounts?.[name], now)
    if (typeof u.used5h === 'number' && u.used5h >= claudeHighWater5h) return 1
    return claudePerAccount
  }
  /** Call inside `claudeStore.update` so live slot count + high-water cap + slot acquisition are race-free. */
  const tryTakeClaudeSlotIn = (state, accountName, now = Date.now(), label = '') => {
    const cap = claudeMaxConcurrentFor(state, accountName, now)
    const dir = claudeAcctSlots(accountName)
    if (countSlots(dir, claudePerAccount) >= cap) return null
    return tryTakeSlot(dir, claudePerAccount, label)
  }

  let heldSlot = null
  let claimSeq = 0
  process.on('exit', () => releaseSlotLock(heldSlot))
  const releaseHeld = () => { releaseSlotLock(heldSlot); heldSlot = null }
  const jobLabel = () => currentJobDir().split('/').pop() || `pid-${process.pid}`

  /** Record the account in lineage.json the moment it is picked, so the board shows it while the job runs. */
  function recordLiveAccount(account, accountLabel) {
    const dir = currentJobDir()
    if (!dir || !existsSync(join(dir, 'lineage.json'))) return
    try { writeJobLineage(dir, { account: account.name, accountLabel }) } catch {}
  }
  const claudeRunningNote = (account) => `running Claude on ${shortAccountName(account.label, account.name)} (${account.name})`

  // ---------- Input Validation & Hard Guards ----------

  function prepareTask(raw = {}) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { error: 'task specification must be an object.' }
    }
    let seat = typeof raw.seat === 'string' ? raw.seat.trim().toLowerCase() : ''
    if (seat === 'opus') seat = 'claude'
    if (seat === 'sol') seat = 'codex'
    if (!VALID_SEATS.includes(seat)) {
      return { error: `\`seat\` is required and must be one of: ${VALID_SEATS.join(', ')}.` }
    }
    if (typeof raw.task !== 'string' || !raw.task.trim()) {
      return { error: '`task` must be a non-empty string.' }
    }
    if (raw.task.length > 200_000) {
      return { error: '`task` exceeds 200,000 characters.' }
    }

    const rawModel = typeof raw.model === 'string' ? raw.model.trim() : ''
    const requestedMode = typeof raw.mode === 'string'
      ? raw.mode.trim().toLowerCase()
      : (typeof raw.sandbox === 'string' ? raw.sandbox.trim().toLowerCase() : '')

    // Prevent sneaking an astra model through seat: "codex" in writable modes; keep seat: "codex"
    // when explicitly read-only so routine audits may use effort "medium".
    if (seat === 'codex' && /astra/i.test(rawModel) && requestedMode !== 'read-only') {
      seat = 'astra'
    }

    const rawEffort = typeof raw.effort === 'string'
      ? raw.effort.trim().toLowerCase()
      : (typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort.trim().toLowerCase() : '')

    if (rawEffort === 'ultra') {
      return { error: 'effort "ultra" is strictly forbidden across all seats by routing policy.' }
    }

    // Mode resolution & hard read-only locks
    let mode
    if (seat === 'astra' || seat === 'grok') {
      if (requestedMode && requestedMode !== 'read-only') {
        return { error: `seat "${seat}" is strictly read-only: mode "${requestedMode}" is forbidden (must be "read-only").` }
      }
      mode = 'read-only'
    } else {
      mode = requestedMode || 'workspace-write'
      if (!VALID_MODES.includes(mode)) {
        return { error: `\`mode\` must be one of: ${VALID_MODES.join(', ')} (got "${requestedMode}").` }
      }
    }

    if (rawEffort === 'max' && !(seat === 'astra' || (seat === 'codex' && mode === 'read-only'))) {
      return { error: 'effort "max" is only permitted for read-only "codex" or "astra" audits.' }
    }

    const cwd = resolve(raw.cwd || defaultCwd)
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      return { error: `cwd does not exist or is not a directory: ${cwd}` }
    }
    if (mode === 'worktree' && !resolveGitRepo(cwd)) {
      return { error: `mode "worktree" requires \`cwd\` to be inside a git repository with at least one commit: ${cwd}` }
    }

    // Cross-audit lineage guard
    const auditTargets = normalizeAuditTargets(raw)
    const guardErr = checkCrossAuditGuard({ seat, mode, auditTargets, jobsRoot })
    if (guardErr) return { error: guardErr }

    const images = Array.isArray(raw.images) ? raw.images.map((p) => resolve(cwd, String(p))) : []
    if (images.length && (seat === 'grok' || seat === 'dsh')) {
      return { error: `seat "${seat}" does not accept image attachments; use Carbon, Claude, or Codex.` }
    }
    const badImages = images.filter((p) => !existsSync(p) || !statSync(p).isFile() || statSync(p).size > MAX_FILE_BYTES)
    if (badImages.length) {
      return { error: `unreadable image file (or >20 MB): ${badImages.join(', ')}` }
    }

    const timeoutMs = Number.isInteger(raw.timeoutMs)
      ? Math.min(Math.max(raw.timeoutMs, 10_000), MAX_TIMEOUT_MS)
      : (seat === 'dsh' ? 40 * 60 * 1000 : DEFAULT_TIMEOUT_MS)
    const maxTurns = Number.isInteger(raw.maxTurns) ? Math.min(Math.max(raw.maxTurns, 2), 200) : undefined
    const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim() : undefined
    if (sessionId && mode === 'worktree') {
      return { error: 'cannot combine `sessionId` resume with `mode: "worktree"`; use `mode: "workspace-write"` or `"read-only"`.' }
    }
    const freshSession = raw.freshSession === true
    const forceResume = raw.forceResume === true
    if (sessionId && freshSession) {
      return { error: 'conflicting parameters: `freshSession: true` starts a new session, so it cannot be combined with `sessionId`.' }
    }

    // Per-seat model, effort, binary & account checks
    let model = ''
    let effort = ''
    let account = 'auto'

    if (seat === 'claude') {
      if (!existsSync(claudeCli)) return { error: `Claude CLI not found at ${claudeCli}.` }
      model = rawModel || claudeDefaultModel
      effort = rawEffort || claudeDefaultEffort
      if (!['low', 'medium', 'high', 'xhigh'].includes(effort)) {
        return { error: `Claude effort must be one of low, medium, high, xhigh (got "${effort}").` }
      }
      if (claudeAccounts.length) {
        const accRes = resolveClaudeAccount(claudeAccounts, raw.account === undefined ? '' : String(raw.account))
        if (accRes.error) return { error: accRes.error }
        account = accRes.account ? accRes.account.name : (sessionId && !accRes.auto ? undefined : 'auto')
      } else {
        account = undefined
      }
    } else if (seat === 'codex' || seat === 'astra') {
      if (!existsSync(codexCli)) return { error: `Codex CLI not found at ${codexCli}.` }
      if (seat === 'astra') {
        if (rawModel && rawModel !== ASTRA_MODEL) {
          return { error: `seat "astra" only runs model "${ASTRA_MODEL}" (got "${rawModel}").` }
        }
        model = ASTRA_MODEL
        effort = rawEffort || 'xhigh'
        if (!['high', 'xhigh', 'max'].includes(effort)) {
          return { error: `seat "astra" only permits effort "high", "xhigh", or "max" (got "${effort}").` }
        }
      } else {
        model = rawModel || (mode === 'read-only' ? codexAuditModel : codexDefaultModel)
        if (/astra/i.test(model) && model !== ASTRA_MODEL) {
          return { error: `only "${ASTRA_MODEL}" is supported for Astra audits (got "${model}").` }
        }
        if (mode !== 'read-only' && /astra/i.test(model)) {
          return { error: `model "${model}" is strictly read-only: mode "${mode}" is forbidden (must be "read-only").` }
        }
        effort = rawEffort || 'high'
        const allowedCodexEfforts = mode === 'read-only'
          ? ['low', 'medium', 'high', 'xhigh', 'max']
          : ['low', 'medium', 'high', 'xhigh']
        if (!allowedCodexEfforts.includes(effort)) {
          return { error: `Codex (${mode}) effort must be one of ${allowedCodexEfforts.join(', ')} (got "${effort}").` }
        }
      }
      if (codexAccounts.length) {
        const accRes = resolveCodexAccountChoice(codexAccounts, raw.account)
        if (accRes.error) return { error: accRes.error }
        account = accRes.account ? accRes.account.name : (sessionId && !accRes.auto ? undefined : 'auto')
      } else {
        account = undefined
      }
    } else if (seat === 'grok') {
      if (!existsSync(grokCli)) return { error: `Grok CLI not found at ${grokCli}.` }
      model = rawModel || 'grok-4.7'
      effort = rawEffort || 'xhigh'
      if (!['low', 'medium', 'high', 'xhigh'].includes(effort)) {
        return { error: `Grok effort must be one of low, medium, high, xhigh (got "${effort}").` }
      }
      account = undefined
    } else if (seat === 'dsh') {
      if (!existsSync(dshPaths.nodePath)) return { error: `DSH node runtime not found at ${dshPaths.nodePath}.` }
      if (!existsSync(dshPaths.cliPath)) return { error: `DSH CLI not found at ${dshPaths.cliPath}.` }
      model = rawModel || 'deepseek-v4.1-flash-auto'
      if (!DSH_MODELS.some((m) => m.id === model)) {
        return { error: `DSH model must be one of: ${DSH_MODELS.map((m) => m.id).join(', ')} (got "${model}").` }
      }
      effort = rawEffort || 'high'
      if (!['low', 'high'].includes(effort)) {
        return { error: `DSH effort must be "low" or "high" (got "${effort}").` }
      }
      account = undefined
    }

    return {
      prefix: prefixForSeat(seat),
      args: {
        seat,
        mode,
        sandbox: mode === 'read-only' ? 'read-only' : 'workspace-write',
        task: raw.task,
        cwd,
        images,
        model,
        effort,
        timeoutMs,
        ...(maxTurns ? { maxTurns } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(freshSession ? { freshSession } : {}),
        ...(forceResume ? { forceResume } : {}),
        ...(account !== undefined ? { account } : {}),
        ...(auditTargets.length ? { auditOfJobIds: auditTargets } : {}),
      },
    }
  }

  // ---------- Claude Execution ----------

  function runClaudeOnce(opts, timeoutMs) {
    return new Promise((resolvePromise) => {
      const settingsJson = JSON.stringify({
        remoteControlAtStartup: false,
        disableAllHooks: true,
        disableDeepLinkRegistration: 'disable',
      })
      const args = [
        '-p',
        '--output-format', 'stream-json',
        '--verbose',
        '--strict-mcp-config',
        '--disable-slash-commands',
        '--no-chrome',
        '--settings', settingsJson,
      ]
      if (opts.sandbox === 'read-only') args.push('--tools', 'Read,Glob,Grep')
      args.push(
        '--dangerously-skip-permissions',
        '--permission-mode', 'bypassPermissions',
        '--permission-prompts', 'none',
      )
      if (opts.model) args.push('--model', opts.model)
      if (opts.effort) args.push('--effort', opts.effort)
      if (opts.maxTurns) args.push('--max-turns', String(opts.maxTurns))
      const prefix = opts.cwd.endsWith('/') ? opts.cwd : `${opts.cwd}/`
      const extraDirs = new Set()
      for (const img of opts.images || []) {
        if (!img.startsWith(prefix) && img !== opts.cwd) extraDirs.add(dirname(img))
      }
      for (const d of extraDirs) args.push('--add-dir', d)
      if (opts.sessionId) args.push('--resume', opts.sessionId)

      const promptParts = [opts.task]
      if (opts.images?.length) {
        promptParts.push(['Attached reference images (inspect via Read):', ...opts.images.map((p, i) => `${i + 1}. ${p}`)].join('\n'))
      }
      if (opts.sandbox !== 'read-only') promptParts.push(RESULT_HINT.trim())

      const spawnedEnv = buildClaudeEnv(opts.configDir, process.env, opts.accountName)
      const entrypoint = spawnedEnv.CLAUDE_CODE_ENTRYPOINT || 'sdk-cli'
      const child = spawnLogged(claudeCli, args, {
        cwd: opts.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: spawnedEnv,
      })

      let sessionId = opts.sessionId || ''
      let wireModel = ''
      let buffer = ''
      let stderr = ''
      let lastAssistantText = ''
      let resultEv = null
      let firstRateSnap = null
      let rateSnap = null
      let rateRejected = false
      let rateRejectedAtSec = null
      let apiErrorStatus = null
      let lastContextTokens = 0
      let ranNonReadOnlyBash = false
      const commands = []
      const changed = []
      const tools = []
      const errors = []
      let timedOut = false
      let settled = false
      const done = (r) => { if (settled) return; settled = true; clearTimeout(timer); resolvePromise(r) }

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
          if (ev.type === 'system' && ev.subtype === 'init' && typeof ev.model === 'string' && ev.model) wireModel = ev.model
          if (ev.type === 'assistant') {
            if (typeof ev.message?.model === 'string' && ev.message.model && ev.message.model !== '<synthetic>') wireModel = ev.message.model
            if (typeof ev.api_error_status === 'number') apiErrorStatus = ev.api_error_status
            const u = ev.message?.usage
            if (u && ev.message?.model !== '<synthetic>') {
              const ctx = (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0)
              if (ctx > 0) lastContextTokens = ctx
            }
            const blocks = Array.isArray(ev.message?.content) ? ev.message.content : []
            const texts = []
            for (const b of blocks) {
              if (!b || typeof b !== 'object') continue
              if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
              if (b.type === 'tool_use' && b.name) {
                tools.push({ name: b.name, input: b.input || {} })
                if (b.name === 'Bash') {
                  // Judge the full command: `commands` keeps only 300 characters for display.
                  const fullCmd = String(b.input?.command || '')
                  if (!isReadOnlyBashCommand(fullCmd)) ranNonReadOnlyBash = true
                  if (fullCmd) commands.push(fullCmd.slice(0, 300))
                }
                else if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(b.name)) {
                  changed.push(String(b.input?.file_path || b.input?.notebook_path || '(file write)'))
                }
              }
            }
            const joined = texts.join('\n').trim()
            if (ev.is_api_error_message || ev.error) {
              if (joined) errors.push(joined.slice(0, 500))
              if (typeof ev.error === 'string') errors.push(ev.error.slice(0, 500))
              else if (ev.error?.message) errors.push(String(ev.error.message).slice(0, 500))
            } else if (joined) lastAssistantText = joined
          }
          if (ev.type === 'rate_limit_event' && ev.rate_limit_info) {
            const info = ev.rate_limit_info
            const snap = snapshotFromRateLimitEvent(info)
            if (!firstRateSnap && snap && snap.used5h !== null) firstRateSnap = snap
            rateSnap = mergeSnapshots(rateSnap, snap)
            if (info.status === 'rejected') {
              rateRejected = true
              const reset = info.resetsAt ?? info.unifiedWindows?.five_hour?.resetsAt ?? info.unifiedWindows?.seven_day?.resetsAt ?? null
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
            if (ev.is_error && typeof ev.result === 'string' && ev.result.trim()) errors.push(ev.result.trim().slice(0, 500))
            if (!wireModel && ev.modelUsage && typeof ev.modelUsage === 'object') wireModel = Object.keys(ev.modelUsage)[0] || ''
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
          code: null, timedOut, entrypoint, sessionId, wireModel, lastAssistantText, resultEv, lastContextTokens, ranNonReadOnlyBash,
          firstRateSnap, rateSnap, rateRejected, rateRejectedAtSec, apiErrorStatus, commands, changed, tools, errors,
          stderr: `${stderr}\n(claude did not exit after SIGKILL; stopped waiting)`,
        }))
      }, timeoutMs)
      child.on('close', (code) => done({
        code, timedOut, entrypoint, sessionId, wireModel, lastAssistantText, resultEv, lastContextTokens, ranNonReadOnlyBash,
        firstRateSnap, rateSnap, rateRejected, rateRejectedAtSec, apiErrorStatus, commands, changed, tools, errors, stderr,
      }))
      child.on('error', (err) => done({
        code: -1, timedOut, entrypoint, sessionId, wireModel, lastAssistantText: '', resultEv: null, lastContextTokens, ranNonReadOnlyBash,
        firstRateSnap, rateSnap, rateRejected, rateRejectedAtSec, apiErrorStatus, commands, changed, tools, errors: [String(err)], stderr: String(err),
      }))
      child.stdin.on('error', () => {})
      child.stdin.end(promptParts.join('\n\n'))
    })
  }

  function formatClaudeRun(r, a, wallSec) {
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
    if (r.commands.length) {
      parts.push(`## Commands run (${r.commands.length})\n${r.commands.slice(-15).map((c) => `- ${c.replace(/\s+/g, ' ')}`).join('\n')}`)
    }
    const errLines = r.stderr.split('\n').filter((l) => l.trim())
    if (failed && errLines.length) parts.push(`## stderr (tail)\n${errLines.slice(-20).join('\n')}`)
    const cost = typeof rev?.total_cost_usd === 'number' ? `; cost $${rev.total_cost_usd.toFixed(4)}` : ''
    const turns = rev?.num_turns !== undefined ? `${rev.num_turns} turns; ` : ''
    parts.push([
      `sessionId: ${r.sessionId || '(unknown)'}`,
      `model: ${r.wireModel || a.model || 'default'}${a.effort ? `, effort ${a.effort}` : ''}; ${turns}${wallSec} s wall${cost}`,
      rev?.usage ? `usage: ${JSON.stringify(rev.usage)}` : '',
    ].filter(Boolean).join('\n'))
    return { text: parts.join('\n\n'), isError: failed, final }
  }

  async function syncClaudeUsage() {
    if (!claudeStore) return
    const now = Date.now()
    const due = claudeStore.update((s) => {
      const list = []
      for (const a of claudeAccounts) {
        const st = (s.accounts[a.name] ||= {})
        const cached = readCachedUsage(a.configDir, a.binding?.accountHash)
        if (cached) recordClaudeSnapshot(s, a.name, cached)
        if (claudeProbeMode === 'off' || !a.binding) continue
        const u = st.usage
        const stale = !u || now - (u.updatedAt || 0) > CLAUDE_STALE_MS || (u.reset5h && u.reset5h * 1000 <= now)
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
      r: await probeAccountUsage(a, { cliPath: claudeCli, probeScript: claudeProbeScript, pythonPath }),
    })))
    claudeStore.update((s) => {
      for (const { a, r } of got) {
        const st = (s.accounts[a.name] ||= {})
        if (r.snap) { recordClaudeSnapshot(s, a.name, r.snap); delete st.probeError }
        else if (r.error) st.probeError = r.error
      }
    })
  }

  async function executeClaude(a) {
    if (!claudeAccounts.length) {
      const started = Date.now()
      const r = await runClaudeOnce({ ...a, configDir: process.env.CLAUDE_HOME || '' }, a.timeoutMs)
      const fmt = formatClaudeRun(r, a, ((Date.now() - started) / 1000).toFixed(1))
      return {
        text: claudeScrub(fmt.text),
        isError: fmt.isError,
        final: claudeScrub(fmt.final),
        sessionId: r.sessionId || null,
        toolChanged: r.changed,
        meta: { seat: 'claude', wireModel: r.wireModel || a.model, account: 'default' },
      }
    }

    const busy = (n) => countSlots(claudeAcctSlots(n), claudePerAccount)
    const findOwner = (sid) => {
      const rec = claudeStore.read().sessions[sid]
      if (rec && claudeAccounts.some((x) => x.name === rec.account)) return rec.account
      return claudeAccounts.find((x) => findClaudeSessionFile(x.configDir, sid))?.name || null
    }

    let pinned = a.sessionId ? findOwner(a.sessionId) : null
    if (a.sessionId && !pinned) {
      return {
        text: `sessionId ${a.sessionId} was not found in any configured Claude account (${claudeAccounts.map((x) => x.name).join(', ')}).`,
        isError: true,
        final: '',
        toolChanged: [],
        meta: { seat: 'claude', account: null, wireModel: a.model },
      }
    }
    if (a.sessionId && a.account && a.account !== 'auto' && a.account !== pinned) {
      return {
        text: `sessionId ${a.sessionId} belongs to ${pinned}, not ${a.account}. Omit account or pass "${pinned}".`,
        isError: true,
        final: '',
        toolChanged: [],
        meta: { seat: 'claude', account: null, wireModel: a.model },
      }
    }

    let canonicalCwd = a.cwd
    try { canonicalCwd = realpathSync(a.cwd) } catch {}
    const manual = Boolean(a.account && a.account !== 'auto')
    const notes = []
    // The session actually resumed (`''` = new session) and the prompt actually sent.
    let effectiveSessionId = a.sessionId || ''
    let runTask = a.task

    // An explicit sessionId whose 1h cache has expired: resuming would re-write its whole history into the
    // cache, so start a fresh session that carries a short handoff instead (unless forceResume / raw mode).
    if (a.sessionId) {
      const owner = claudeAccounts.find((x) => x.name === pinned)
      const sessionFile = owner ? findClaudeSessionFile(owner.configDir, a.sessionId) : ''
      let lastActiveMs = Number(claudeStore.read().sessions[a.sessionId]?.at) || 0
      if (sessionFile) {
        try { lastActiveMs = Math.max(lastActiveMs, statSync(sessionFile).mtimeMs) } catch {}
      }
      const age = Date.now() - lastActiveMs
      if (!a.forceResume && process.env.CLAUDE_EXPIRED_RESUME !== 'raw' && lastActiveMs > 0 && age > hotCacheTtlMs) {
        const ageMin = Math.round(age / 60_000)
        const ttlMin = Math.round(hotCacheTtlMs / 60_000)
        const handoff = sessionFile ? extractCompactSessionHandoff(sessionFile, { stopAt: owner.configDir }) : ''
        if (handoff) {
          runTask = `[Prior Session Compact Handoff — session ${a.sessionId} expired (${ageMin}m > ${ttlMin}m 1h cache TTL); started fresh session to avoid full history re-cache]\n${handoff}\n\n---\n\n${a.task}`
        }
        effectiveSessionId = ''
        // Without a hand-picked account the new session may go to any healthy account.
        if (!manual) pinned = null
        notes.push(`(session ${a.sessionId} cache expired after ${ageMin}m; started fresh session ${handoff ? 'with compact handoff' : 'without handoff (session file unreadable)'})`)
      }
    }

    // No sessionId: directory-wide auto hot-resume is off by default (opt in with CLAUDE_AUTO_HOT_RESUME=1).
    let hotEnabled = !a.sessionId && !a.freshSession && a.mode !== 'worktree' && autoHotResumeDefault

    /** Warm sessions for this cwd/model/mode, newest first; `accountOf(name)` returns the account if it may run now. */
    const hotCandidates = (s, now, accountOf) => {
      const list = []
      for (const [sid, rec] of Object.entries(s.sessions)) {
        if (!rec || typeof rec !== 'object') continue
        if (rec.cwd !== canonicalCwd || rec.model !== a.model || rec.mode !== a.mode || rec.isError) continue
        if (sessionHeldByOther(rec, '', now)) continue
        if (!rec.at || now - rec.at > hotCacheTtlMs) continue
        if ((Number(rec.contextTokens) || 0) > maxHotContextTokens) continue
        const account = accountOf(rec.account)
        if (account) list.push({ sid, rec, account })
      }
      list.sort((x, y) => y.rec.at - x.rec.at)
      // Checked last: only sessions whose .jsonl is still on disk can be resumed.
      return list.filter((c) => findClaudeSessionFile(c.account.configDir, c.sid))
    }
    /** Claim `sid` for this attempt; `null` if another live job holds it. Call inside `claudeStore.update`. */
    const claimIn = (s, sid, now, accountName) => {
      const token = `${jobLabel()}-${process.pid}-${++claimSeq}`
      return claimSessionRecord(s, sid, token, now, accountName, process.pid, currentJobDir()) ? { sid, token } : null
    }
    /** Drop a claim that `settle` did not get to release (only if it is still ours). */
    const releaseClaim = (claim) => {
      if (!claim) return
      try { claudeStore.update((s) => { releaseSessionRecord(s, claim.sid, claim.token) }) } catch {}
    }
    const markUnusable = (sid) => {
      try {
        claudeStore.update((s) => {
          const rec = s.sessions[sid]
          if (rec && typeof rec === 'object') rec.isError = true
        })
      } catch {}
    }
    const sessionWaitNote = () => `waiting for session ${effectiveSessionId} (in use by another job)`
    const hotTail = (hot, account) => (hot
      ? `[ai-team] hot-cache auto-resumed session ${hot.sid} (${hot.ageMin}m old) on ${account.name}`
      : '')
    const runAttempt = async (account, hot) => {
      const sid = hot?.sid || effectiveSessionId
      const startedAt = Date.now()
      const run = await runClaudeOnce({
        ...a,
        task: runTask,
        sessionId: sid || undefined,
        configDir: account.configDir,
        accountName: account.name,
      }, a.timeoutMs)
      const wallSec = ((Date.now() - startedAt) / 1000).toFixed(1)
      return { ...formatClaudeRun(run, a, wallSec), run, startedAt, wallSec: Number(wallSec), resumedSid: sid || '' }
    }

    /** Record usage, errors, session cost delta & reconciliation ledger, and release `claim` in one locked write. */
    const settle = (account, before, out, claim, busyAtStart = 1) => {
      const r = out.run
      const endedAt = Date.now()
      const startedAt = out.startedAt || endedAt
      const resumedSid = out.resumedSid || ''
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
      const errText = [...r.errors, r.stderr, out.isError ? out.final : ''].join('\n')
      const kind = out.isError ? classifyClaudeError(errText, r.apiErrorStatus, r.rateRejected) : ''
      const resetAt = kind === 'quota'
        ? claudeQuotaResetAt(after, errText, endedAt, r.rateRejectedAtSec)
        : kind === 'capacity' ? endedAt + modelCooldownMs : null
      const sessionTotalCostUsd = typeof r.resultEv?.total_cost_usd === 'number' && Number.isFinite(r.resultEv.total_cost_usd)
        ? r.resultEv.total_cost_usd
        : null
      let prevSessionCostUsd = null
      let concurrentOverlap = busyAtStart > 1

      claudeStore.update((s) => {
        const acctSt = (s.accounts[account.name] ||= {})
        const busyAtEnd = claudeBusy(account.name)
        const otherSettledDuringRun = (Number(acctSt.lastSettledAt) || 0) >= startedAt
        concurrentOverlap = busyAtStart > 1 || busyAtEnd > 1 || otherSettledDuringRun
        acctSt.lastSettledAt = endedAt
        recordClaudeSnapshot(s, account.name, after)
        if (r.sessionId) {
          const prevRec = s.sessions[r.sessionId]
          if (typeof prevRec?.totalCostUsd === 'number' && Number.isFinite(prevRec.totalCostUsd)) {
            prevSessionCostUsd = prevRec.totalCostUsd
          }
          // Never touch the claim fields of a known session here: they may belong to another job by now.
          const isNew = !prevRec
          recordClaudeSession(s, r.sessionId, account.name, endedAt, {
            cwd: canonicalCwd,
            model: a.model,
            mode: a.mode,
            contextTokens: r.lastContextTokens || 0,
            ...(sessionTotalCostUsd !== null ? { totalCostUsd: sessionTotalCostUsd } : {}),
            isError: Boolean(out.isError || kind),
            ...(isNew ? { inUse: false, inUseAt: 0, inUseBy: '' } : {}),
          })
        }
        if (claim) releaseSessionRecord(s, claim.sid, claim.token)
        if (kind === 'capacity') markClaudeCapacity(s, account.name, a.model, resetAt, r.errors[0] || 'overloaded')
        else if (kind === 'quota') markClaudeQuota(s, account.name, resetAt, r.errors[0] || 'usage limit')
        else if (kind === 'auth') markClaudeAuth(s, account.name, r.errors[0] || 'unauthorized')
        else if (!out.isError) clearClaudeErrors(s, account.name)
      })

      let turnCostUsd = null
      if (sessionTotalCostUsd !== null) {
        if (!resumedSid) {
          turnCostUsd = Math.round(sessionTotalCostUsd * 1e6) / 1e6
        } else if (prevSessionCostUsd !== null && sessionTotalCostUsd >= prevSessionCostUsd) {
          turnCostUsd = Math.round((sessionTotalCostUsd - prevSessionCostUsd) * 1e6) / 1e6
        }
      }
      const sameWindow = (!before?.reset5h || !after?.reset5h || Math.abs(before.reset5h - after.reset5h) < 600)
        && !(typeof before?.used5h === 'number' && typeof r.rateSnap?.used5h === 'number' && r.rateSnap.used5h + 1 < before.used5h)
      const pre5h = (typeof before?.used5h === 'number' && sameWindow) ? before.used5h : (r.firstRateSnap?.used5h ?? null)
      const firstStream5h = r.firstRateSnap?.used5h ?? null
      const post5h = r.rateSnap?.used5h ?? (typeof after?.used5h === 'number' ? after.used5h : null)
      const delta5h = (typeof pre5h === 'number' && typeof post5h === 'number')
        ? Math.round((post5h - pre5h) * 10) / 10
        : null
      const inStreamDelta5h = (typeof firstStream5h === 'number' && typeof post5h === 'number')
        ? Math.round((post5h - firstStream5h) * 10) / 10
        : null
      const pct5hPerUsd = (!concurrentOverlap && turnCostUsd !== null && turnCostUsd >= 0.05 && delta5h !== null && delta5h >= 0)
        ? Math.round((delta5h / turnCostUsd) * 100) / 100
        : null

      const u = r.resultEv?.usage || {}
      const meter = {
        at: new Date(endedAt).toISOString(),
        jobId: jobLabel(),
        account: account.name,
        entrypoint: r.entrypoint || 'sdk-cli',
        model: r.wireModel || a.model,
        effort: a.effort,
        mode: a.mode,
        resumed: Boolean(resumedSid),
        sessionId: r.sessionId || null,
        turns: r.resultEv?.num_turns ?? null,
        wallSec: out.wallSec ?? null,
        turnCostUsd,
        sessionTotalCostUsd,
        pre5h,
        firstStream5h,
        post5h,
        delta5h,
        inStreamDelta5h,
        pct5hPerUsd,
        concurrentOverlap,
        usage: {
          input: u.input_tokens ?? null,
          cacheCreate1h: u.cache_creation?.ephemeral_1h_input_tokens ?? u.cache_creation_input_tokens ?? null,
          cacheCreate5m: u.cache_creation?.ephemeral_5m_input_tokens ?? 0,
          cacheRead: u.cache_read_input_tokens ?? null,
          output: u.output_tokens ?? null,
          thinking: u.output_tokens_details?.thinking_tokens ?? null,
        },
        isError: Boolean(out.isError || kind),
      }
      try { appendFileSync(claudeLedgerPath, `${claudeScrub(JSON.stringify(meter))}\n`) } catch {}

      const fmt1 = (v) => (typeof v === 'number' ? `${v.toFixed(1)}%` : '?')
      const costPart = turnCostUsd !== null
        ? `$${turnCostUsd.toFixed(4)}`
        : (sessionTotalCostUsd !== null ? `unknown(cum=$${sessionTotalCostUsd.toFixed(4)})` : '?')
      const deltaPart = delta5h !== null
        ? ` (Δ${delta5h >= 0 ? '+' : ''}${delta5h.toFixed(1)}%${pct5hPerUsd !== null ? `, ${pct5hPerUsd.toFixed(2)}%/$1` : ''})`
        : ''
      const meterLine = `[claude-mcp] meter: entrypoint=${meter.entrypoint}; account=${account.name}; turn_cost=${costPart}; 5h_exact=${fmt1(pre5h)}→${fmt1(post5h)}${deltaPart}; overlap=${concurrentOverlap ? 'concurrent' : 'clean'}`

      return { r, after, kind, resetAt, line: `${claudeUsageLine(account.name, before, after)}\n${meterLine}`, meter }
    }

    const mayWrote = (r) => {
      if (a.sandbox === 'read-only') return false
      if (r.changed.length) return true
      if (r.tools.some((t) => ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Agent', 'Task'].includes(t.name))) return true
      return Boolean(r.ranNonReadOnlyBash) || r.commands.some((c) => !isReadOnlyBashCommand(c))
    }
    /** An auto-resumed session that failed before touching anything is dropped and the job rerun fresh. */
    const hotFailedCleanly = (hot, out, kind) => Boolean(hot) && (out.isError || Boolean(kind))
      && !mayWrote(out.run) && !out.run.timedOut && !jobCancelled()

    // Manual pinned account
    if (manual) {
      const account = claudeAccounts.find((x) => x.name === a.account)
      if (!account) {
        return { text: `Unknown Claude account ${a.account} (${accountChoicesText(claudeAccounts)}).`, isError: true, final: '', toolChanged: [], meta: { seat: 'claude' } }
      }
      const deadline = Date.now() + a.timeoutMs
      for (;;) {
        let claim = null
        let attempt = null
        let lateStart = false
        let waitReason = ''
        let waitNote = ''
        try {
          const got = claudeStore.update((s) => {
            const now = Date.now()
            const cached = readCachedUsage(account.configDir, account.binding?.accountHash)
            if (cached) recordClaudeSnapshot(s, account.name, cached)
            if (effectiveSessionId && sessionHeldByOther(s.sessions[effectiveSessionId], '', now)) {
              return { ret: { sessionBusy: true } }
            }
            const before = claudeEffectiveUsage(s.accounts[account.name], now)
            const slot = tryTakeClaudeSlotIn(s, account.name, now, jobLabel())
            if (!slot) {
              const cap = claudeMaxConcurrentFor(s, account.name, now)
              return { ret: { slotBusy: true, cap, used5h: before.used5h } }
            }
            heldSlot = slot
            const busyAtStart = claudeBusy(account.name)
            if (effectiveSessionId) {
              const c = claimIn(s, effectiveSessionId, now, account.name)
              if (!c) {
                releaseHeld()
                return { ret: { sessionBusy: true } }
              }
              return { ret: { before, claim: c, hot: null, busyAtStart } }
            }
            const pick = hotEnabled ? hotCandidates(s, now, (n) => (n === account.name ? account : null))[0] : null
            const ageMin = pick ? Math.round((now - pick.rec.at) / 60_000) : 0
            const c = pick ? claimIn(s, pick.sid, now, account.name) : null
            return { ret: { before, claim: c, hot: c ? { sid: pick.sid, ageMin } : null, busyAtStart } }
          })
          if (got.sessionBusy) {
            waitReason = 'session'
            waitNote = sessionWaitNote()
          } else if (got.slotBusy) {
            waitReason = 'slot'
            const hw = got.cap === 1 && claudePerAccount > 1 && typeof got.used5h === 'number'
              ? ` (5h ${Math.round(got.used5h)}% >= ${claudeHighWater5h}%, concurrency capped at 1)`
              : ''
            waitNote = `waiting for slot on ${account.name}${hw}`
          } else if (Date.now() > deadline) {
            claim = got.claim
            lateStart = true
          } else {
            claim = got.claim
            recordLiveAccount(account, account.label || account.name)
            setProgressNote(claudeRunningNote(account))
            const out = await runAttempt(account, got.hot)
            const settled = settle(account, got.before, out, claim, got.busyAtStart)
            claim = null
            attempt = { out, hot: got.hot, ...settled }
          }
        } finally {
          releaseHeld()
          releaseClaim(claim)
        }
        if (lateStart) {
          return { text: claudeScrub([...notes, `Timed out after ${a.timeoutMs} ms before Claude could start on ${account.name}.`].join('\n\n')), isError: true, final: '', toolChanged: [] }
        }
        if (!attempt) {
          if (jobCancelled()) {
            return { text: `cancelled while waiting for ${waitReason || 'slot'}`, isError: true, final: '', toolChanged: [] }
          }
          if (Date.now() > deadline) {
            const msg = waitReason === 'session'
              ? `Timed out ${sessionWaitNote()}`
              : `Timed out waiting for slot on ${account.name}`
            return { text: msg, isError: true, final: '', toolChanged: [] }
          }
          setProgressNote(waitNote || `waiting for slot on ${account.name}`)
          await sleep(2_000)
          continue
        }
        const { out, hot, r, kind, resetAt, line, meter } = attempt
        if (hotFailedCleanly(hot, out, kind)) {
          hotEnabled = false
          markUnusable(hot.sid)
          // A pinned account at its limit fails a fresh session too; only a resume failure is worth a rerun.
          if (!kind) {
            notes.push(`(hot-cache auto-resume of session ${hot.sid} failed before writing; retried as a fresh session)`)
            continue
          }
        }
        const head = kind ? `Account ${account.name} hit ${kind}${resetAt ? ` (until ${claudeFmtTime(resetAt)})` : ''}.` : ''
        return {
          text: claudeScrub([...notes, head, out.text, line, hotTail(hot, account)].filter(Boolean).join('\n\n')),
          isError: out.isError || Boolean(kind),
          final: claudeScrub(out.final),
          sessionId: r.sessionId || null,
          toolChanged: r.changed,
          meta: { seat: 'claude', account: account.name, wireModel: r.wireModel || a.model, entrypoint: meter?.entrypoint, meter },
        }
      }
    }

    // Automatic account selection (reset_7d_first, then reset_5h_first)
    const tried = []
    const switchedFrom = []
    let switches = 0
    let exhausted = false
    let waitedSince = 0
    let sessionWaitSince = 0

    for (;;) {
      if (jobCancelled()) return { text: 'cancelled', isError: true, final: '', toolChanged: [] }
      await syncClaudeUsage().catch(() => {})
      let got
      try {
        got = claudeStore.update((s) => {
          const now = Date.now()
          // An explicit session another live job is running waits, just like a full account.
          if (effectiveSessionId && sessionHeldByOther(s.sessions[effectiveSessionId], '', now)) return { ret: { sessionBusy: true } }
          const pool = pinned ? claudeAccounts.filter((x) => x.name === pinned) : claudeAccounts
          const { usable, blocked } = rankClaudeAccounts(pool, s, {
            now, threshold: claudeAutopause5h, exclude: exhausted ? pool.map((x) => x.name) : tried, model: a.model,
            full: (n) => busy(n) >= claudeMaxConcurrentFor(s, n, now),
          })
          // A warm session wins over the usual ranking, as long as its account may run now (only when CLAUDE_AUTO_HOT_RESUME=1).
          if (hotEnabled) {
            const byName = new Map(usable.map((x) => [x.name, x]))
            for (const c of hotCandidates(s, now, (n) => byName.get(n))) {
              const slot = tryTakeClaudeSlotIn(s, c.account.name, now, jobLabel())
              if (!slot) continue
              heldSlot = slot
              const hot = { sid: c.sid, ageMin: Math.round((now - c.rec.at) / 60_000) }
              return {
                ret: {
                  account: c.account,
                  before: claudeEffectiveUsage(s.accounts[c.account.name], now),
                  claim: claimIn(s, c.sid, now, c.account.name),
                  hot,
                  busyAtStart: claudeBusy(c.account.name),
                },
              }
            }
          }
          for (const account of usable) {
            const slot = tryTakeClaudeSlotIn(s, account.name, now, jobLabel())
            if (!slot) continue
            heldSlot = slot
            return {
              ret: {
                account,
                before: claudeEffectiveUsage(s.accounts[account.name], now),
                claim: effectiveSessionId ? claimIn(s, effectiveSessionId, now, account.name) : null,
                hot: null,
                busyAtStart: claudeBusy(account.name),
              },
            }
          }
          return { ret: { none: true, blocked, until: claudeEarliestRecovery(blocked) } }
        })
      } catch (err) {
        releaseHeld()
        throw err
      }

      if (got.sessionBusy) {
        sessionWaitSince ||= Date.now()
        if (Date.now() - sessionWaitSince > a.timeoutMs) {
          return { text: claudeScrub([...notes, `Timed out ${sessionWaitNote()}.`].join('\n\n')), isError: true, final: '', toolChanged: [] }
        }
        setProgressNote(sessionWaitNote())
        await sleep(2_000)
        continue
      }
      const overdue = (since) => since && Date.now() - since > a.timeoutMs
      if (!got.none && (overdue(waitedSince) || overdue(sessionWaitSince))) {
        releaseHeld()
        releaseClaim(got.claim)
        return { text: claudeScrub([...notes, `Timed out after ${a.timeoutMs} ms before Claude could start on ${got.account.name}.`].join('\n\n')), isError: true, final: '', toolChanged: [] }
      }
      sessionWaitSince = 0

      if (got.none) {
        if (claudeFallback === 'wait' && tried.length) {
          // Failed accounts keep their cooldown/auth marks in claudeStore, so blockReason holds them back
          // (with the real `until`) and lets the first one to recover in again; switches stay capped.
          tried.length = 0
          continue
        }
        const when = got.until ? claudeFmtTime(got.until) : 'unknown'
        const why = got.blocked.map((b) => `${b.account.name}: ${b.reason}${b.until ? ` until ${claudeFmtTime(b.until)}` : ''}`).join('; ') || 'no accounts'
        const onlyBusy = got.blocked.some((b) => b.reason === 'busy') && got.blocked.every((b) => b.reason === 'busy' || b.reason === 'tried')
        if (claudeFallback === 'fail' && !onlyBusy) {
          return {
            text: claudeScrub([...notes, `No Claude account available (${why}). Earliest recovery: ${when}.`].join('\n\n')),
            isError: true,
            final: '',
            toolChanged: [],
            meta: { seat: 'claude', account: null, switchedFrom, earliestRecovery: got.until },
          }
        }
        waitedSince ||= Date.now()
        if (Date.now() - waitedSince > a.timeoutMs) {
          return { text: claudeScrub([...notes, `Timed out waiting for Claude account (${why}).`].join('\n\n')), isError: true, final: '', toolChanged: [] }
        }
        setProgressNote(`waiting for Claude account: ${why}`)
        await sleep(WAIT_POLL_MS)
        continue
      }

      waitedSince = 0
      const { account, before, hot, busyAtStart } = got
      let claim = got.claim
      let out
      let settled
      try {
        recordLiveAccount(account, account.label || account.name)
        setProgressNote(claudeRunningNote(account))
        out = await runAttempt(account, hot)
        settled = settle(account, before, out, claim, busyAtStart)
        claim = null
      } finally {
        releaseHeld()
        releaseClaim(claim)
      }
      const { r, kind, resetAt, line, meter } = settled
      if (hotFailedCleanly(hot, out, kind)) {
        // Rerun as a plain new session; this extra attempt does not count against MAX_SWITCHES.
        hotEnabled = false
        markUnusable(hot.sid)
        if (kind) {
          switchedFrom.push(account.name)
          tried.push(account.name)
        }
        notes.push(`(hot-cache auto-resume of session ${hot.sid} on ${account.name} failed${kind ? ` (${kind})` : ''} before writing; retried as a fresh session)`)
        continue
      }
      if (kind) {
        const wrote = mayWrote(r)
        if (!wrote && !pinned && switches < MAX_SWITCHES) {
          notes.push(`(account ${account.name} hit ${kind} before writing; switched to next account)`)
          switchedFrom.push(account.name)
          tried.push(account.name)
          switches++
          continue
        }
        const head = `Account ${account.name} hit ${kind}${resetAt ? ` (until ${claudeFmtTime(resetAt)})` : ''}.`
        return {
          text: claudeScrub([...notes, head, out.text, line, hotTail(hot, account)].filter(Boolean).join('\n\n')),
          isError: true,
          final: claudeScrub(out.final),
          sessionId: r.sessionId || null,
          toolChanged: r.changed,
          meta: { seat: 'claude', account: account.name, switchedFrom, wireModel: r.wireModel || a.model, entrypoint: meter?.entrypoint, meter },
        }
      }
      return {
        text: claudeScrub([...notes, out.text, line, hotTail(hot, account)].filter(Boolean).join('\n\n')),
        isError: out.isError,
        final: claudeScrub(out.final),
        sessionId: r.sessionId || null,
        toolChanged: r.changed,
        meta: { seat: 'claude', account: account.name, switchedFrom, wireModel: r.wireModel || a.model, entrypoint: meter?.entrypoint, meter },
      }
    }
  }

  // ---------- Codex / Astra Execution ----------

  const DISABLED_CODEX_MCP = (process.env.CODEX_DISABLED_MCP || 'cocos_creator_3x,dsh,claude,ai-team,ai_team,ai-team_team').split(',').filter(Boolean)

  function disabledCodexMcpFor(codexHomeDir) {
    let conf = ''
    try { conf = readFileSync(join(codexHomeDir, 'config.toml'), 'utf8') } catch {}
    return DISABLED_CODEX_MCP.filter((name) => conf.includes(`[mcp_servers.${name}]`) || conf.includes(`[mcp_servers."${name}"]`) || conf.includes(`mcp_servers.${name}.`))
  }

  function listGeneratedImages(sinceMs, threadId, ...roots) {
    const found = new Set()
    for (const root of roots) {
      if (!root || !existsSync(root)) continue
      for (const dir of readdirSync(root)) {
        if (threadId && dir !== threadId) continue
        const full = join(root, dir)
        let st
        try { st = statSync(full) } catch { continue }
        if (!st.isDirectory() || st.mtimeMs < sinceMs) continue
        for (const f of readdirSync(full)) {
          const p = join(full, f)
          try { if (statSync(p).mtimeMs >= sinceMs) found.add(p) } catch {}
        }
      }
    }
    return [...found].sort()
  }

  function runCodexOnce(opts, timeoutMs) {
    return new Promise((resolvePromise) => {
      const lastFile = join(currentJobDir(), 'last.txt')
      const prompt = opts.task + (opts.sandbox === 'read-only' ? '' : RESULT_HINT)
      const common = [
        '--skip-git-repo-check',
        '--json',
        '-o', lastFile,
        '-c', 'approval_policy="never"',
        '-c', `sandbox_mode="${opts.sandbox}"`,
        ...disabledCodexMcpFor(opts.home).flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`]),
        ...(opts.model ? ['-m', opts.model] : []),
        ...(opts.effort ? ['-c', `model_reasoning_effort="${opts.effort}"`] : []),
        ...(opts.images || []).flatMap((img) => ['-i', img]),
      ]
      const args = opts.sessionId
        ? ['exec', 'resume', ...common, opts.sessionId, prompt]
        : ['exec', ...common, '-C', opts.cwd, prompt]
      const env = opts.home ? { ...process.env, CODEX_HOME: opts.home } : process.env
      const child = spawnLogged(codexCli, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], env })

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
      const timer = setTimeout(() => {
        timedOut = true
        stopChild(child, () => done({
          code: null, timedOut, threadId, last: lastText(), commands, changed, usage, errors,
          stderr: `${stderr}\n(codex did not exit after SIGKILL; stopped waiting)`,
        }))
      }, timeoutMs)
      child.on('close', (code) => done({ code, timedOut, threadId, last: lastText(), commands, stderr, usage, errors, changed }))
      child.on('error', (err) => done({ code: -1, timedOut, threadId, last: '', commands, stderr: String(err), usage, errors, changed }))
    })
  }

  function formatCodexRun(r, generated, a, wallSec) {
    const label = a.seat === 'astra' ? 'Codex Astra' : 'Codex'
    const parts = []
    if (r.timedOut) parts.push(`${label} timed out after ${a.timeoutMs} ms.`)
    else if (r.code !== 0) parts.push(`${label} exited with code ${r.code}.`)
    parts.push(`## ${label} final message\n${r.last.trim() || '(empty)'}`)
    if (generated.length) parts.push(`## Generated images (${generated.length})\n${generated.join('\n')}`)
    if (r.commands.length) parts.push(`## Commands run (${r.commands.length})\n${r.commands.slice(-15).map((c) => `- ${c.replace(/\s+/g, ' ')}`).join('\n')}`)
    const errLines = r.stderr.split('\n').filter((l) => l.trim() && !/rmcp::transport|127\.0\.0\.1:3000/.test(l))
    if ((r.code !== 0 || r.timedOut) && errLines.length) parts.push(`## stderr (tail)\n${errLines.slice(-30).join('\n')}`)
    parts.push([
      `sessionId: ${r.threadId || '(unknown)'}`,
      `model: ${a.model}, effort ${a.effort}; ${wallSec} s wall`,
      r.usage ? `usage: ${JSON.stringify(r.usage)}` : '',
    ].filter(Boolean).join('\n'))
    return { text: parts.join('\n\n'), isError: r.code !== 0 || r.timedOut, final: r.last.trim() }
  }

  async function refreshCodexWham() {
    if (!codexStore || whamUrl === 'off') return
    const now = Date.now()
    const due = codexStore.update((s) => {
      const list = []
      for (const a of codexAccounts) {
        const st = (s.accounts[a.name] ||= {})
        const u = st.usage
        const stale = !u || now - (u.updatedAt || 0) > CODEX_STALE_MS || (u.reset5h && u.reset5h * 1000 <= now)
        if (stale && now - (st.whamTriedAt || 0) > 5 * 60_000) { st.whamTriedAt = now; list.push(a) }
      }
      return { ret: list }
    })
    if (!due.length) return
    const got = await Promise.all(due.map(async (a) => ({ a, r: await fetchWham(a.home, whamUrl) })))
    codexStore.update((s) => {
      for (const { a, r } of got) {
        const st = (s.accounts[a.name] ||= {})
        if (r.snap) { recordCodexSnapshot(s, a.name, r.snap); delete st.whamError }
        else st.whamError = r.error
      }
    })
  }

  // ---------- Grok subscription credits (billing endpoint, same one the Grok CLI uses) ----------

  /** The Grok CLI login token, or '' (API-key mode, no login, symlinked/oversized auth.json). Never logged or stored. */
  function grokSubscriptionToken() {
    if (process.env.XAI_API_KEY?.trim()) return ''
    const authPath = join(process.env.GROK_HOME?.trim() || join(home, '.grok'), 'auth.json')
    try {
      const st = lstatSync(authPath)
      if (st.isSymbolicLink() || !st.isFile() || st.size > 1024 * 1024) return ''
      const creds = JSON.parse(readFileSync(authPath, 'utf8'))
      const entry = creds?.['https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828'] ?? creds?.['https://accounts.x.ai/sign-in']
      if (!entry || entry.auth_mode === 'api_key' || typeof entry.key !== 'string' || !entry.key.trim()) return ''
      return entry.key.trim()
    } catch { return '' }
  }

  /** Billing response -> { periodLabel, usedPercent, resetsAt } (usedPercent null when unknown). */
  function parseGrokBilling(body) {
    const config = body?.config
    const period = config?.currentPeriod
    const rawType = String(period?.type || '').replace(/^USAGE_PERIOD_TYPE_/, '')
    const periodLabel = rawType === 'WEEKLY' ? '7d' : rawType === 'MONTHLY' ? '30d' : 'period'
    const endMs = Date.parse(period?.end || config?.billingPeriodEnd || '')
    const startMs = Date.parse(period?.start || config?.billingPeriodStart || '')
    let usedPercent = null
    if (typeof config?.creditUsagePercent === 'number' && Number.isFinite(config.creditUsagePercent)) {
      usedPercent = Math.max(0, Math.min(100, Math.round(config.creditUsagePercent * 10) / 10))
    } else if (config?.creditUsagePercent === undefined && (periodLabel === '7d' || periodLabel === '30d')
      && Number.isFinite(startMs) && Number.isFinite(endMs) && startMs < endMs) {
      // The endpoint leaves the field out while nothing has been used this period.
      usedPercent = 0
    }
    return { periodLabel, usedPercent, resetsAt: Number.isFinite(endMs) ? new Date(endMs).toISOString() : null }
  }

  async function refreshGrokUsage({ force = false } = {}) {
    if (grokBillingUrl === 'off') return
    const now = Date.now()
    const cached = readJson(grokUsagePath) || {}
    const resetPassed = cached.resetsAt && Date.parse(cached.resetsAt) <= now
    const fresh = cached.updatedAt && now - cached.updatedAt <= 5 * 60_000
    if (!force && fresh && !resetPassed) return
    if (!force && cached.triedAt && now - cached.triedAt <= 2 * 60_000) return
    const token = grokSubscriptionToken()
    if (!token) return
    writeJsonAtomic(grokUsagePath, { ...cached, triedAt: now })
    let next
    try {
      const res = await fetch(grokBillingUrl, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(6000) })
      if (res.status === 401) next = { authError: true, updatedAt: now, triedAt: now }
      else if (res.ok) next = { ...parseGrokBilling(await res.json()), updatedAt: now, triedAt: now }
      else next = { ...cached, triedAt: now, error: `HTTP ${res.status}` }
    } catch (err) {
      next = { ...cached, triedAt: now, error: String(err?.name || 'fetch failed') }
    }
    writeJsonAtomic(grokUsagePath, next)
  }

  async function executeCodex(a) {
    const fallbackHome = process.env.CODEX_HOME || join(home, '.codex')
    if (!codexAccounts.length) {
      const started = Date.now()
      const r = await runCodexOnce({ ...a, home: fallbackHome }, a.timeoutMs)
      const gen = listGeneratedImages(started - 1000, r.threadId, join(fallbackHome, 'generated_images'))
      const fmt = formatCodexRun(r, gen, a, ((Date.now() - started) / 1000).toFixed(1))
      return {
        text: codexScrub(fmt.text),
        isError: fmt.isError,
        final: codexScrub(fmt.final),
        sessionId: r.threadId || null,
        toolChanged: [...r.changed, ...gen],
        meta: { seat: a.seat, model: a.model, account: 'default' },
      }
    }

    const busy = (n) => countSlots(codexAcctSlots(n), codexPerAccount)
    const findOwner = (sid) => {
      const rec = codexStore.read().sessions[sid]
      if (rec && codexAccounts.some((x) => x.name === rec.account)) return rec.account
      return codexAccounts.find((x) => findCodexSessionFile(x.home, sid))?.name || null
    }
    const pinned = a.sessionId ? findOwner(a.sessionId) : null
    if (a.sessionId && !pinned) {
      return {
        text: `sessionId ${a.sessionId} was not found in configured Codex accounts (${codexAccounts.map((x) => x.name).join(', ')}).`,
        isError: true,
        final: '',
        toolChanged: [],
        meta: { seat: a.seat, account: null, model: a.model },
      }
    }
    if (a.sessionId && a.account && a.account !== 'auto' && a.account !== pinned) {
      return {
        text: `sessionId ${a.sessionId} belongs to Codex ${pinned}, not ${a.account}.`,
        isError: true,
        final: '',
        toolChanged: [],
        meta: { seat: a.seat, account: null, model: a.model },
      }
    }

    const settle = (account, before, r) => {
      const after = readSessionSnapshot(account.home, r.threadId)
      const failed = r.code !== 0 || r.timedOut
      const errText = [...r.errors, r.stderr].join('\n')
      const kind = failed ? classifyCodexError(errText) : ''
      const resetAt = kind === 'quota' ? codexQuotaResetAt(after, errText) : kind === 'capacity' ? Date.now() + modelCooldownMs : null
      codexStore.update((s) => {
        recordCodexSnapshot(s, account.name, after)
        if (r.threadId) recordCodexSession(s, r.threadId, account.name)
        if (kind === 'capacity') markCodexCapacity(s, account.name, a.model, resetAt, r.errors[0] || 'at capacity')
        else if (kind === 'quota') markCodexQuota(s, account.name, resetAt, r.errors[0] || 'usage limit')
        else if (kind === 'auth') markCodexAuth(s, account.name, r.errors[0] || 'unauthorized')
        else if (!failed) clearCodexErrors(s, account.name)
      })
      return { after, kind, resetAt, line: codexUsageLine(account.name, before, after) }
    }

    // Manual pinned Codex account
    if (a.account && a.account !== 'auto') {
      const account = codexAccounts.find((x) => x.name === a.account)
      if (!account) {
        return { text: `Unknown Codex account ${a.account}.`, isError: true, final: '', toolChanged: [], meta: { seat: a.seat } }
      }
      const deadline = Date.now() + a.timeoutMs
      while (!(heldSlot = tryTakeSlot(codexAcctSlots(account.name), codexPerAccount, jobLabel()))) {
        if (jobCancelled()) return { text: 'cancelled while waiting for slot', isError: true, final: '', toolChanged: [] }
        if (Date.now() > deadline) return { text: `Timed out waiting for slot on Codex ${account.name}`, isError: true, final: '', toolChanged: [] }
        setProgressNote(`waiting for Codex ${account.name}`)
        await sleep(2_000)
      }
      recordLiveAccount(account, `Codex ${account.name}`)
      const before = codexEffectiveUsage(codexStore.read().accounts[account.name], Date.now())
      setProgressNote(`running ${a.model} on Codex ${account.name}`)
      let r, gen, wallSec
      try {
        const started = Date.now()
        r = await runCodexOnce({ ...a, home: account.home }, a.timeoutMs)
        wallSec = ((Date.now() - started) / 1000).toFixed(1)
        gen = listGeneratedImages(started - 1000, r.threadId, join(account.home, 'generated_images'), join(home, '.codex/generated_images'))
      } finally { releaseHeld() }
      const fmt = formatCodexRun(r, gen, a, wallSec)
      const { kind, resetAt, line } = settle(account, before, r)
      const head = kind ? `Codex ${account.name} hit ${kind}${resetAt ? ` (until ${codexFmtTime(resetAt)})` : ''}.` : ''
      return {
        text: codexScrub([head, fmt.text, line].filter(Boolean).join('\n\n')),
        isError: fmt.isError || Boolean(kind),
        final: codexScrub(fmt.final),
        sessionId: r.threadId || null,
        toolChanged: [...r.changed, ...gen],
        meta: { seat: a.seat, model: a.model, account: account.name },
      }
    }

    // Automatic Codex account selection
    const notes = []
    const tried = []
    const switchedFrom = []
    let switches = 0
    let exhausted = false
    let waitedSince = 0

    for (;;) {
      if (jobCancelled()) return { text: 'cancelled', isError: true, final: '', toolChanged: [] }
      await refreshCodexWham().catch(() => {})
      const got = codexStore.update((s) => {
        const now = Date.now()
        const pool = pinned ? codexAccounts.filter((x) => x.name === pinned) : codexAccounts
        const { usable, blocked } = rankCodexAccounts(pool, s, {
          now, threshold: codexAutopause5h, exclude: exhausted ? pool.map((x) => x.name) : tried, model: a.model,
          full: (n) => busy(n) >= codexPerAccount,
        })
        for (const account of usable) {
          const slot = tryTakeSlot(codexAcctSlots(account.name), codexPerAccount, jobLabel())
          if (slot) return { ret: { account, slot, before: codexEffectiveUsage(s.accounts[account.name], now) } }
        }
        return { ret: { none: true, blocked, until: codexEarliestRecovery(blocked) } }
      })

      if (got.none) {
        if (codexFallback === 'wait' && tried.length) {
          tried.length = 0 // same as Claude: codexStore's own marks gate the failed accounts from here on
          continue
        }
        const when = got.until ? codexFmtTime(got.until) : 'unknown'
        const why = got.blocked.map((b) => `${b.account.name}: ${b.reason}${b.until ? ` until ${codexFmtTime(b.until)}` : ''}`).join('; ') || 'no accounts'
        const onlyBusy = got.blocked.some((b) => b.reason === 'busy') && got.blocked.every((b) => b.reason === 'busy' || b.reason === 'tried')
        if (codexFallback !== 'wait' && !onlyBusy) {
          return {
            text: codexScrub([...notes, `No Codex account available (${why}). Earliest recovery: ${when}.`].join('\n\n')),
            isError: true,
            final: '',
            toolChanged: [],
            meta: { seat: a.seat, model: a.model, account: null, switchedFrom, earliestRecovery: got.until },
          }
        }
        waitedSince ||= Date.now()
        if (Date.now() - waitedSince > a.timeoutMs) {
          return { text: codexScrub([...notes, `Timed out waiting for Codex account (${why}).`].join('\n\n')), isError: true, final: '', toolChanged: [] }
        }
        setProgressNote(`waiting for Codex account: ${why}`)
        await sleep(WAIT_POLL_MS)
        continue
      }

      waitedSince = 0
      heldSlot = got.slot
      const { account, before } = got
      recordLiveAccount(account, `Codex ${account.name}`)
      setProgressNote(`running ${a.model} on Codex ${account.name}`)
      let r, gen, wallSec
      try {
        const started = Date.now()
        r = await runCodexOnce({ ...a, home: account.home }, a.timeoutMs)
        wallSec = ((Date.now() - started) / 1000).toFixed(1)
        gen = listGeneratedImages(started - 1000, r.threadId, join(account.home, 'generated_images'), join(home, '.codex/generated_images'))
      } finally { releaseHeld() }
      const fmt = formatCodexRun(r, gen, a, wallSec)
      const { kind, resetAt, line } = settle(account, before, r)
      const wrote = r.changed.length > 0 || gen.length > 0 || (a.sandbox !== 'read-only' && r.commands.some((c) => !READ_ONLY_CMD.test(c.trim())))
      if (kind) {
        if (!wrote && !pinned && switches < MAX_SWITCHES) {
          notes.push(`(Codex ${account.name} hit ${kind} before writing; switched to next account)`)
          switchedFrom.push(account.name)
          tried.push(account.name)
          switches++
          continue
        }
        const head = `Codex ${account.name} hit ${kind}${resetAt ? ` (until ${codexFmtTime(resetAt)})` : ''}.`
        return {
          text: codexScrub([...notes, head, fmt.text, line].join('\n\n')),
          isError: true,
          final: codexScrub(fmt.final),
          sessionId: r.threadId || null,
          toolChanged: [...r.changed, ...gen],
          meta: { seat: a.seat, model: a.model, account: account.name, switchedFrom },
        }
      }
      return {
        text: codexScrub([...notes, fmt.text, line].join('\n\n')),
        isError: fmt.isError,
        final: codexScrub(fmt.final),
        sessionId: r.threadId || null,
        toolChanged: [...r.changed, ...gen],
        meta: { seat: a.seat, model: a.model, account: account.name, switchedFrom },
      }
    }
  }

  // ---------- Grok Execution (Strictly Read-Only Red Team) ----------

  function findNearestAgentsMd(start) {
    for (let dir = start; ; dir = dirname(dir)) {
      const p = join(dir, 'AGENTS.md')
      if (existsSync(p)) return p
      if (dir === home || dir === dirname(dir)) return ''
    }
  }

  async function executeGrok(a) {
    const denyRead = (process.env.GROK_DENY_READ || '').split(',').map((s) => s.trim()).filter(Boolean)
    const agentsMd = findNearestAgentsMd(a.cwd)
    const rules = [
      agentsMd ? `项目规则（${agentsMd}）：\n${readFileSync(agentsMd, 'utf8').trim()}` : '',
      GROK_REDTEAM_HEADER,
    ].filter(Boolean).join('\n\n')

    const promptFile = join(currentJobDir(), 'prompt.txt')
    const taskBody = a.task.includes('只读红队审计') ? a.task : `${GROK_REDTEAM_HEADER}\n\n${a.task}`
    writeFileSync(promptFile, taskBody)

    const args = [
      '--prompt-file', promptFile,
      '--output-format', 'json',
      '--tools', 'read_file,grep,list_dir',
      '--disallowed-tools', 'search_tool,use_tool,Agent',
      '--disable-web-search',
      '--no-subagents',
      '--no-plan',
      '--no-auto-update',
      '--max-turns', String(a.maxTurns || 80),
      '--cwd', a.cwd,
      '-m', a.model,
      '--reasoning-effort', a.effort,
      '--rules', rules,
      ...denyRead.flatMap((d) => ['--deny', `Read(${existsSync(d) ? realpathSync(d) : resolve(d)}/**)`]),
      ...(a.sessionId ? ['-r', a.sessionId] : []),
    ]
    const grokEnv = {
      ...process.env,
      GROK_MEMORY: '0',
      GROK_WORKFLOWS: '0',
      GROK_CLAUDE_HOOKS_ENABLED: 'false',
      GROK_CLAUDE_MCPS_ENABLED: 'false',
      GROK_CLAUDE_SKILLS_ENABLED: 'false',
    }
    setProgressNote(`running Grok ${a.model} (${a.effort})`)
    const started = Date.now()
    const r = await new Promise((resolvePromise) => {
      const child = spawnLogged(grokCli, args, { cwd: a.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: grokEnv })
      let stdout = ''
      let stderr = ''
      let timedOut = false
      let settled = false
      const done = (res) => { if (settled) return; settled = true; clearTimeout(timer); resolvePromise(res) }
      child.stdout.on('data', (c) => { stdout += c.toString(); if (stdout.length > 200_000) stdout = stdout.slice(-200_000) })
      child.stderr.on('data', (c) => { stderr += c.toString(); if (stderr.length > 200_000) stderr = stderr.slice(-200_000) })
      const timer = setTimeout(() => {
        timedOut = true
        stopChild(child, () => done({ code: null, timedOut, stdout, stderr: `${stderr}\n(grok did not exit after SIGKILL)` }))
      }, a.timeoutMs)
      child.on('close', (code) => done({ code, timedOut, stdout, stderr }))
      child.on('error', (err) => done({ code: -1, timedOut, stdout, stderr: String(err) }))
    })
    const wallSec = ((Date.now() - started) / 1000).toFixed(1)
    const objs = []
    try { objs.push(JSON.parse(r.stdout.trim())) } catch {
      for (const l of r.stdout.split('\n')) { try { objs.push(JSON.parse(l)) } catch {} }
    }
    const error = objs.find((o) => o?.type === 'error' || o?.is_error || o?.error)
    const finalObj = [...objs].reverse().find((o) => typeof o?.text === 'string')
    const text = (finalObj?.text || '').trim()
    const failed = r.timedOut || r.code !== 0 || Boolean(error) || !text
    const parts = []
    if (r.timedOut) parts.push(`Grok timed out after ${a.timeoutMs} ms.`)
    else if (r.code !== 0) parts.push(`Grok exited with code ${r.code}.`)
    if (error) parts.push(`Grok error: ${String(error.message || error.error?.message || JSON.stringify(error)).slice(0, 600)}`)
    if (failed && /not signed in|not logged in|grok login|unauthenticated|unauthorized/i.test(`${r.stdout}\n${r.stderr}`)) {
      parts.push('Grok is not signed in: run `~/.grok/bin/grok login` in a terminal.')
    }
    parts.push(`## Grok final message\n${text || '(empty)'}`)
    const sid = finalObj?.sessionId || error?.sessionId || ''
    await refreshGrokUsage({ force: true }).catch(() => {})
    parts.push([
      `sessionId: ${sid || '(unknown)'}`,
      `model: ${a.model}, effort ${a.effort}; ${finalObj?.num_turns ?? '?'} turns; ${wallSec} s wall`,
    ].join('\n'))
    return {
      text: parts.join('\n\n'),
      isError: failed,
      final: text,
      sessionId: sid || null,
      toolChanged: [],
      meta: { seat: 'grok', model: a.model, effort: a.effort },
    }
  }

  // ---------- DSH Execution (0-Quota Peripheral Worker) ----------

  let dshExec = null
  function getDshExec() {
    if (!dshExec) {
      dshExec = createDshExecutor({
        nodePath: dshPaths.nodePath,
        cliPath: dshPaths.cliPath,
        modelsDir: join(DSH_MCP_DIR, 'models'),
        models: DSH_MODELS,
        holidaysFile: join(DSH_MCP_DIR, 'holidays_cn.json'),
        jobsRoot,
        deepseekPatch: join(DSH_MCP_DIR, 'profile', 'deepseek.yml'),
        log: (msg) => process.stderr.write(`[ai-team/dsh] ${msg}\n`),
      })
    }
    return dshExec
  }

  async function executeDsh(a) {
    const task = a.mode === 'read-only' && !a.task.includes('只读')
      ? `${DSH_READONLY_HEADER}\n\n${a.task}`
      : a.task
    setProgressNote(`running DSH ${a.model} (${a.effort})`)
    const res = await getDshExec()({
      task,
      cwd: a.cwd,
      timeoutMs: a.timeoutMs,
      outputLimit: OUTPUT_LIMIT,
      model: a.model,
      codexFallback: false,
      reasoningEffort: a.effort,
    })
    return {
      text: res.text,
      isError: !!res.isError,
      final: res.final || res.text,
      sessionId: null,
      toolChanged: [],
      meta: { seat: 'dsh', model: a.model, effort: a.effort },
    }
  }

  // ---------- Unified Top-Level Executor (Worktree + ChangedFiles + Lineage) ----------

  async function executeTask(a) {
    const jobDir = currentJobDir()
    const jobId = jobDir.split('/').pop() || ''
    const authorFamily = SEAT_FAMILY[a.seat]
    writeJobLineage(jobDir, {
      jobId,
      seat: a.seat,
      mode: a.mode,
      authorFamily,
      families: [authorFamily],
      authors: [a.model],
      auditOfJobIds: a.auditOfJobIds || [],
      outcome: 'running',
    })

    let wt = null
    let beforeSnap = null
    let effectiveCwd = a.cwd
    try {
      if (a.mode === 'worktree') {
        wt = createIsolatedWorktree({ cwd: a.cwd, jobId, jobsRoot })
        effectiveCwd = wt.effectiveCwd
      } else if (a.mode === 'workspace-write') {
        beforeSnap = captureWorkspaceSnapshot(a.cwd, jobsRoot)
      }

      const execArgs = { ...a, cwd: effectiveCwd }
      let res
      if (a.seat === 'claude') res = await executeClaude(execArgs)
      else if (a.seat === 'codex' || a.seat === 'astra') res = await executeCodex(execArgs)
      else if (a.seat === 'grok') res = await executeGrok(execArgs)
      else if (a.seat === 'dsh') res = await executeDsh(execArgs)
      else throw new Error(`unsupported seat: ${a.seat}`)

      let changedFiles = []
      let worktreeInfo = null
      if (wt) {
        worktreeInfo = finalizeIsolatedWorktree(wt, jobDir, res.toolChanged || [])
        changedFiles = worktreeInfo.changedFiles
        wt = null // finalized
      } else if (a.mode === 'workspace-write') {
        const afterSnap = captureWorkspaceSnapshot(a.cwd, jobsRoot)
        changedFiles = diffWorkspaceSnapshots(beforeSnap, afterSnap, res.toolChanged || [], a.cwd)
      }

      // Preserve dsh-core's richer lineage if written, while ensuring seat/mode/changedFiles are recorded
      const existingLin = readJson(join(jobDir, 'lineage.json')) || {}
      const finalFamilies = Array.isArray(existingLin.families) && existingLin.families.length
        ? existingLin.families
        : [authorFamily]
      // The model's result is already in hand: a lineage write error must never swallow it.
      try {
        writeJobLineage(jobDir, {
          jobId,
          seat: a.seat,
          mode: a.mode,
          authorFamily,
          families: finalFamilies,
          authors: existingLin.authors?.length ? existingLin.authors : [res.meta?.wireModel || a.model],
          account: res.meta?.account || existingLin.account || null,
          ...(res.meta?.entrypoint ? { entrypoint: res.meta.entrypoint } : {}),
          ...(res.meta?.meter ? {
            claudeMeter: {
              entrypoint: res.meta.meter.entrypoint,
              turnCostUsd: res.meta.meter.turnCostUsd,
              pre5h: res.meta.meter.pre5h,
              post5h: res.meta.meter.post5h,
              delta5h: res.meta.meter.delta5h,
              pct5hPerUsd: res.meta.meter.pct5hPerUsd,
              concurrentOverlap: res.meta.meter.concurrentOverlap,
            },
          } : {}),
          sessionId: res.sessionId || null,
          auditOfJobIds: a.auditOfJobIds || [],
          changedFiles,
          ...(worktreeInfo?.worktreeKept ? {
            worktreeRoot: worktreeInfo.worktreeRoot,
            worktreeCwd: worktreeInfo.effectiveCwd,
            patchPath: worktreeInfo.patchPath,
          } : {}),
          outcome: res.isError ? 'failed' : 'done',
        })
      } catch {}

      const extraSections = []
      if (changedFiles.length) {
        extraSections.push(
          `## Changed files (${changedFiles.length})\n` +
          changedFiles.slice(0, 50).map((f) => `- [${f.status}] ${f.path}`).join('\n') +
          (changedFiles.length > 50 ? `\n- ... (${changedFiles.length - 50} more)` : ''),
        )
      }
      if (worktreeInfo?.worktreeKept) {
        extraSections.push(
          `## Isolated Worktree\n- worktreePath: ${worktreeInfo.effectiveCwd}\n` +
          (worktreeInfo.patchPath ? `- patchPath: ${worktreeInfo.patchPath}\n(Apply with \`git -C "${a.cwd}" apply "${worktreeInfo.patchPath}"\` after review)` : ''),
        )
      }

      const fullText = [res.text, ...extraSections].filter(Boolean).join('\n\n')
      return {
        text: fullText,
        isError: !!res.isError,
        final: res.final || res.text,
        meta: {
          ...res.meta,
          seat: a.seat,
          mode: a.mode,
          authorFamily,
          families: finalFamilies,
          sessionId: res.sessionId || null,
          changedFiles,
          ...(worktreeInfo?.worktreeKept ? {
            worktreePath: worktreeInfo.effectiveCwd,
            patchPath: worktreeInfo.patchPath,
          } : {}),
        },
      }
    } finally {
      if (wt) removeIsolatedWorktree(wt.repoRoot, wt.worktreeRoot)
    }
  }

  // ---------- Progress Line Parser ----------

  function describeStdoutLine(line) {
    let ev
    try { ev = JSON.parse(line) } catch { return '' }
    // Claude stream-json
    if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
      const tools = ev.message.content.filter((b) => b?.type === 'tool_use')
      const last = tools[tools.length - 1]
      if (last) {
        const inp = last.input || {}
        const detail = inp.command || inp.file_path || inp.pattern || inp.path || ''
        return `tool: ${last.name}${detail ? ` ${String(detail).replace(/\s+/g, ' ').slice(0, 100)}` : ''}`
      }
    }
    // Codex exec --json
    if (ev.type === 'item.completed' && ev.item?.type === 'command_execution' && ev.item.command) {
      return `cmd: ${ev.item.command.replace(/\s+/g, ' ').slice(0, 120)}`
    }
    if (ev.type === 'item.completed' && ev.item?.type) return `item: ${ev.item.type}`
    if (ev.type === 'result') return `finished (${ev.subtype || 'done'})`
    return ''
  }

  // ---------- Multi-Account Status Snapshot (for task_status & AGY Side Pane UI) ----------

  async function statusSnapshot() {
    await refreshCodexWham().catch(() => {})
    await refreshGrokUsage().catch(() => {})
    const now = Date.now()
    const claudeList = []
    let claudeText = 'Claude: single-account'
    // Auto-pick order as of now: rank 1 = the account `account: "auto"` would take next; null = blocked/full.
    // Ranked with the seat's default model, so a capacity cooldown on that model also drops the star.
    const pickRanks = (rank, accounts, state, threshold, slotsOf, maxSlots, model, capOf = () => maxSlots) => {
      const { usable } = rank(accounts, state, { now, threshold, model, full: (n) => countSlots(slotsOf(n), maxSlots) >= capOf(n) })
      return new Map(usable.map((acct, i) => [acct.name, i + 1]))
    }
    // Same predicate the ranking uses, so a card never shows "cooldown" next to "★ 首选".
    const statusOf = (block, st, threshold) => {
      const b = block(st, now, threshold)
      return b.reason === 'auth' ? 'auth_expired' : (b.reason ? 'cooldown' : 'ready')
    }
    const iso = (sec) => (sec ? new Date(sec * 1000).toISOString() : null)

    if (claudeAccounts.length && claudeStore) {
      const state = claudeStore.read()
      for (const a of claudeAccounts) {
        const cached = readCachedUsage(a.configDir, a.binding?.accountHash)
        if (cached) recordClaudeSnapshot(state, a.name, cached)
      }
      const capOf = (n) => claudeMaxConcurrentFor(state, n, now)
      const ranks = pickRanks(rankClaudeAccounts, claudeAccounts, state, claudeAutopause5h, claudeAcctSlots, claudePerAccount, claudeDefaultModel, capOf)
      for (const a of claudeAccounts) {
        const u = claudeEffectiveUsage(state.accounts[a.name], now)
        const st = state.accounts[a.name] || {}
        claudeList.push({
          name: a.name,
          label: a.label || a.name,
          shortLabel: shortAccountName(a.label, a.name),
          used5h: u.used5h,
          reset5h: iso(u.reset5h),
          used7d: u.used7d,
          reset7d: iso(u.reset7d),
          running: countSlots(claudeAcctSlots(a.name), claudePerAccount),
          maxConcurrent: capOf(a.name),
          status: statusOf(claudeBlockReason, st, claudeAutopause5h),
          pickRank: ranks.get(a.name) ?? null,
        })
      }
      claudeText = claudeStatusLines(claudeAccounts, state, {
        now,
        threshold: claudeAutopause5h,
        busy: (n) => countSlots(claudeAcctSlots(n), claudePerAccount),
        maxPer: capOf,
      })
    }

    const codexList = []
    let codexText = 'Codex: single-account'
    if (codexAccounts.length && codexStore) {
      const state = codexStore.read()
      const ranks = pickRanks(rankCodexAccounts, codexAccounts, state, codexAutopause5h, codexAcctSlots, codexPerAccount, codexDefaultModel)
      for (const a of codexAccounts) {
        const u = codexEffectiveUsage(state.accounts[a.name], now)
        const st = state.accounts[a.name] || {}
        const num = /^acc(\d+)$/i.exec(a.name)?.[1]
        codexList.push({
          name: a.name,
          label: `Codex ${a.name}`,
          shortLabel: `Codex ${num || a.name}`,
          used5h: u.used5h,
          reset5h: iso(u.reset5h),
          used7d: u.used7d,
          reset7d: iso(u.reset7d),
          running: countSlots(codexAcctSlots(a.name), codexPerAccount),
          maxConcurrent: codexPerAccount,
          status: statusOf(codexBlockReason, st, codexAutopause5h),
          pickRank: ranks.get(a.name) ?? null,
        })
      }
      codexText = codexStatusLines(codexAccounts, state, {
        now,
        threshold: codexAutopause5h,
        busy: (n) => countSlots(codexAcctSlots(n), codexPerAccount),
        maxPer: codexPerAccount,
      })
    }

    const grokInstalled = existsSync(grokCli)
    const grokSnap = readJson(grokUsagePath)
    let grokUsage = null
    if (grokSnap && !grokSnap.authError && (typeof grokSnap.usedPercent === 'number' || grokSnap.resetsAt)) {
      const expired = grokSnap.resetsAt && Date.parse(grokSnap.resetsAt) <= now
      grokUsage = {
        periodLabel: grokSnap.periodLabel || '7d',
        usedPercent: expired ? 0 : (typeof grokSnap.usedPercent === 'number' ? grokSnap.usedPercent : null),
        resetsAt: expired ? null : grokSnap.resetsAt || null,
      }
    }
    const grokMaxConcurrent = Math.max(1, Number(process.env.GROK_MAX_CONCURRENT) || 2)
    const grokRunning = countSlots(join(jobsRoot, '_slots', 'grok'), grokMaxConcurrent)
    const grokStatus = !grokInstalled ? 'off'
      : grokSnap?.authError ? 'auth_expired'
        : (typeof grokUsage?.usedPercent === 'number' && grokUsage.usedPercent >= 100 ? 'cooldown' : 'ready')
    const grokRemaining = typeof grokUsage?.usedPercent === 'number' ? Math.max(0, Math.round((100 - grokUsage.usedPercent) * 10) / 10) : null
    const grokCliLine = `CLI: ${grokInstalled ? 'installed' : 'missing'} (${grokCli})`
    let grokLine = `- ${grokCliLine}`
    if (grokSnap?.authError) grokLine = `- Grok 4.7: login expired (run \`grok login\`); running ${grokRunning}/${grokMaxConcurrent}; ${grokCliLine}`
    else if (grokRemaining !== null) {
      const resets = grokUsage.resetsAt ? `, resets ${grokUsage.resetsAt}` : ''
      grokLine = `- Grok 4.7: ${grokUsage.periodLabel} ${grokUsage.usedPercent}% (remaining ${grokRemaining}%${resets}); running ${grokRunning}/${grokMaxConcurrent}; ${grokCliLine}`
    }
    const dshInstalled = existsSync(dshPaths.nodePath) && existsSync(dshPaths.cliPath)

    const text = [
      '## Seat & Account Status',
      `### Claude (default: ${claudeDefaultModel} · ${claudeDefaultEffort} · auto-pick)\n${claudeText}`,
      `### Codex / Astra (default: ${codexDefaultModel} / ${codexAuditModel} · auto-pick)\n${codexText}`,
      `### Grok Red-Team (grok-4.7 · xhigh · read-only)\n${grokLine}`,
      `### DSH Peripheral (deepseek-v4.1-flash-auto · 0-quota)\n- CLI: ${dshInstalled ? 'installed' : 'missing'}`,
    ].join('\n\n')

    return {
      text,
      structured: {
        updatedAt: new Date(now).toISOString(),
        seats: {
          claude: { defaultModel: claudeDefaultModel, defaultEffort: claudeDefaultEffort, accounts: claudeList },
          codex: { defaultModel: codexDefaultModel, auditModel: codexAuditModel, astraModel: ASTRA_MODEL, accounts: codexList },
          grok: {
            defaultModel: 'grok-4.7',
            defaultEffort: 'xhigh',
            mode: 'read-only',
            installed: grokInstalled,
            status: grokStatus,
            running: grokRunning,
            maxConcurrent: grokMaxConcurrent,
            periodLabel: grokUsage?.periodLabel || '7d',
            usedPercent: grokUsage?.usedPercent ?? null,
            remainingPercent: grokRemaining,
            resetsAt: grokUsage?.resetsAt || null,
          },
          dsh: { defaultModel: 'deepseek-v4.1-flash-auto', defaultEffort: 'high', installed: dshInstalled },
        },
      },
    }
  }

  return {
    prepareTask,
    executeTask,
    describeStdoutLine,
    statusSnapshot,
  }
}
