/**
 * Multi-account scheduling for the Claude Code bridge (`claude-mcp`), modeled after
 * `../codex-mcp/accounts.mjs`, but ordered `reset_7d_first` (see `compareAccounts`).
 *
 * Accounts default to CASE's isolated official CLI scopes under
 * `~/Library/Application Support/CASE/usage-monitor/<sha256(id)>/cli`, aliased cleanly as
 * `acc1`, `acc2`, `acc3` (raw account names/emails from CASE `accounts.json` are NEVER used
 * or logged). Keychain and OAuth credentials are NEVER read.
 *
 * Usage snapshots come from three sources (each with its own scale; all normalized here to
 * `{ used5h, reset5h, used7d, reset7d, reached, updatedAt, source }` where `used*` is 0..100
 * percent, `reset*` is Unix epoch seconds or null, and `updatedAt` is epoch ms):
 *   1. Live `stream-json` `rate_limit_event` (`source: 'stream'`): `utilization` is 0..1 fraction,
 *      `resetsAt` is Unix seconds.
 *   2. `<configDir>/.claude.json` `cachedUsageUtilization` (`source: 'cache'`): `utilization` is
 *      already 0..100 percent, `resets_at` is an ISO 8601 string, `fetchedAtMs` is epoch ms.
 *   3. CASE's `claude_usage_probe.py` (`source: 'probe'`): `fh`/`sd` are 0..100 ints,
 *      `fhResetAt`/`sdResetAt` are Unix ms (and running it refreshes `.claude.json` cache too).
 *
 * State: `<jobsRoot>/_claude_accounts.json`, updated atomically under its file lock.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { readJson, writeJsonAtomic, withFileLock } from '../mcp-jobs/jobs.mjs'

export const STALE_MS = 30 * 60_000
export const AUTH_COOLDOWN_MS = 6 * 3600_000
export const DEFAULT_QUOTA_COOLDOWN_MS = 60 * 60_000
export const DEFAULT_MODEL_COOLDOWN_MS = 10 * 60_000
export const PROBE_RETRY_MS = 5 * 60_000
// Optional: CASE's `claude_usage_probe.py`; set `CLAUDE_USAGE_PROBE_SCRIPT` to enable (empty = probe skipped).
export const DEFAULT_PROBE_SCRIPT = ''
const MAX_SESSIONS = 1000
const MAX_CONFIG_BYTES = 1024 * 1024

/** Key for per-model cooldowns: the model asked for, or the account's own default. */
export const modelKey = (model) => (typeof model === 'string' && model.trim() ? model.trim() : 'default')

export const sha256 = (value) => createHash('sha256').update(String(value)).digest('hex')

const num = (v) => (typeof v === 'number' && Number.isFinite(v)
  ? v
  : (typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null))

const pctRound = (v) => {
  const n = num(v)
  return n === null ? null : Math.round(n * 10) / 10
}

/** Unix seconds from seconds, milliseconds (> 1e12) or an ISO string; null if unparseable. */
export const isoToSec = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v > 1e12 ? v / 1000 : v)
  if (typeof v !== 'string' || !v.trim()) return null
  const ms = Date.parse(v)
  return Number.isFinite(ms) ? Math.round(ms / 1000) : null
}

/**
 * Check that `target` (and ancestors up to `stopAt`, if inside it) has no symlink segments.
 * Missing paths return true unless a parent directory itself is a symlink.
 */
export function safePath(target, stopAt = '') {
  try {
    let cur = resolve(target)
    const stop = stopAt ? resolve(stopAt) : ''
    for (;;) {
      const parent = dirname(cur)
      // On macOS, /tmp -> private/tmp, /var -> private/var, /etc -> private/etc are OS root symlinks.
      if (!stop && (cur === '/tmp' || cur === '/var' || cur === '/etc' || cur === '/')) return true
      try {
        if (lstatSync(cur).isSymbolicLink()) return false
      } catch (err) {
        if (err?.code !== 'ENOENT') return false
      }
      if (stop && cur === stop) return true
      if (parent === cur) return true
      cur = parent
    }
  } catch {
    return false
  }
}

function readSafeJson(filePath, stopAt = '') {
  if (!safePath(filePath, stopAt)) return null
  try {
    const st = lstatSync(filePath)
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return null
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

/** Locate the active Claude config JSON inside `configDir` (`.config.json` takes precedence over `.claude.json`). */
export function configJsonPath(configDir) {
  const legacy = join(configDir, '.config.json')
  if (existsSync(legacy)) return legacy
  return join(configDir, '.claude.json')
}

/**
 * Verify non-credential `oauthAccount` UUIDs against CASE's `binding.json` hashes.
 * Returns `{ ok: true, accountUuid, accountHash, organizationHash }` or `{ ok: false, reason }`.
 */
export function verifyMetadataIdentity(configDir, binding, stopAt = '') {
  const file = configJsonPath(configDir)
  const data = readSafeJson(file, stopAt)
  if (!data || typeof data !== 'object') return { ok: false, reason: 'config unreadable' }
  const acct = data.oauthAccount
  const accountUuid = typeof acct?.accountUuid === 'string' ? acct.accountUuid : ''
  const orgUuid = typeof acct?.organizationUuid === 'string' ? acct.organizationUuid : ''
  if (!accountUuid || !orgUuid) return { ok: false, reason: 'oauthAccount identity missing' }
  const accountHash = sha256(accountUuid)
  const organizationHash = sha256(orgUuid)
  if (binding) {
    if (binding.accountHash && binding.accountHash !== accountHash) {
      return { ok: false, reason: 'accountHash mismatch' }
    }
    if (binding.organizationHash && binding.organizationHash !== organizationHash) {
      return { ok: false, reason: 'organizationHash mismatch' }
    }
  }
  return { ok: true, accountUuid, accountHash, organizationHash }
}

/**
 * Discover CASE-managed isolated CLI accounts from `<caseDir>/accounts.json`.
 * Accounts are always aliased as `acc1`, `acc2`, ... — CASE `name` (email) is never exposed.
 */
export function discoverCaseAccounts(caseDir) {
  const out = []
  if (!caseDir || !safePath(caseDir)) return out
  const accountsFile = join(caseDir, 'accounts.json')
  const conf = readSafeJson(accountsFile, caseDir)
  const list = Array.isArray(conf?.accounts) ? conf.accounts : []
  for (let i = 0; i < list.length; i++) {
    const entry = list[i]
    if (!entry || typeof entry.id !== 'string' || !entry.id.trim()) continue
    const idHash = sha256(entry.id)
    const base = join(caseDir, 'usage-monitor', idHash)
    const configDir = join(base, 'cli')
    const workspaceDir = join(base, 'workspace')
    if (!safePath(base, caseDir) || !safePath(configDir, caseDir) || !existsSync(configDir)) continue
    const binding = readSafeJson(join(base, 'binding.json'), base)
    if (binding) {
      const idCheck = verifyMetadataIdentity(configDir, binding, base)
      if (!idCheck.ok) continue
    } else if (!existsSync(configJsonPath(configDir))) {
      continue
    }
    const fullName = typeof entry.name === 'string' ? entry.name.trim() : ''
    const localPart = (fullName.includes('@') ? fullName.split('@')[0] : fullName).trim().replace(/[^\w.-]/g, '')
    const dirName = typeof entry.dir === 'string' ? basename(entry.dir) : ''
    const letter = i < 26 ? String.fromCharCode(97 + i) : ''
    const proMatch = /claude-pro-([a-z0-9]+)$/i.exec(dirName)
    const profileTag = proMatch ? `pro-${proMatch[1].toLowerCase()}` : (letter ? `pro-${letter}` : '')
    const label = [profileTag, localPart].filter(Boolean).join(' · ')
    const aliases = [...new Set([
      `acc${i + 1}`, String(i + 1), letter, profileTag,
      dirName.toLowerCase(), localPart.toLowerCase(), fullName.toLowerCase(),
    ].filter(Boolean))]
    out.push({
      name: `acc${i + 1}`,
      label,
      aliases,
      configDir,
      workspaceDir: existsSync(workspaceDir) ? workspaceDir : configDir,
      binding: binding || null,
    })
  }
  return out
}

/**
 * Parse `CLAUDE_ACCOUNTS` spec into account descriptors:
 *   - unset / empty / `case` / `auto`: auto-discover CASE accounts (`acc1`, `acc2`, ...)
 *   - `off` / `none` / `single` / `0` / `false`: disable multi-account mode (`[]`)
 *   - `acc1,acc2:5,/path/to/cli_dir`: explicit names (matching CASE aliases or `~/.claude-<id>` / paths)
 */
export function parseAccounts(spec, { homeDir = '', caseDir = '' } = {}) {
  const rawSpec = String(spec ?? '').trim()
  if (/^(?:off|none|single|0|false)$/i.test(rawSpec)) return []
  const caseList = discoverCaseAccounts(caseDir)
  if (!rawSpec || /^(?:case|auto)$/i.test(rawSpec)) {
    return caseList.map((a, index) => ({ ...a, priority: 0, index }))
  }
  const caseMap = new Map(caseList.map((a) => [a.name, a]))
  const out = []
  for (const raw of rawSpec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^(.*?)(?::(-?\d+))?$/.exec(raw)
    if (!m) continue
    const id = m[1].trim()
    if (!id) continue
    const priority = Number(m[2] || 0)
    if (caseMap.has(id)) {
      if (out.some((a) => a.name === id)) continue
      out.push({ ...caseMap.get(id), priority, index: out.length })
      continue
    }
    const configDir = id.includes('/') ? resolve(id) : join(homeDir, `.claude-${id}`)
    const name = id.includes('/') ? (basename(configDir).replace(/^\.claude-/, '') || `acct${out.length + 1}`) : id
    if (out.some((a) => a.name === name)) continue
    const parent = dirname(configDir)
    const binding = readSafeJson(join(parent, 'binding.json'))
    const ws = join(parent, 'workspace')
    out.push({
      name,
      label: '',
      aliases: [...new Set([name.toLowerCase(), String(out.length + 1)])],
      configDir,
      workspaceDir: existsSync(ws) ? ws : configDir,
      binding: binding || null,
      priority,
      index: out.length,
    })
  }
  return out
}

export function accountChoicesText(accounts) {
  return accounts.map((a) => `${a.name}${a.label ? ` (${a.label})` : ''}`).join(', ')
}

export function resolveAccount(accounts, rawSpec) {
  const q = String(rawSpec ?? '').trim().toLowerCase()
  if (!q) return { empty: true }
  if (q === 'auto') return { auto: true }
  const hits = accounts.filter((a) => a.name.toLowerCase() === q || (Array.isArray(a.aliases) && a.aliases.includes(q)))
  if (hits.length === 1) return { account: hits[0] }
  return { error: `Unknown account "${scrub(rawSpec)}". Available accounts: ${accountChoicesText(accounts)} (or "auto").` }
}

/** Short display name: `'pro-a · example1'` -> `'pro-a'`; otherwise the label's first segment or `fallbackName`. */
export function shortAccountName(accountOrLabel, fallbackName = '') {
  const obj = accountOrLabel && typeof accountOrLabel === 'object' ? accountOrLabel : null
  const label = String((obj ? obj.label : accountOrLabel) ?? '').trim()
  const fallback = fallbackName || (obj ? String(obj.name || '') : '')
  const m = /\b(pro-[a-z0-9]+)\b/i.exec(label)
  if (m) return m[1].toLowerCase()
  return label.split(/\s*[·|]\s*/)[0].trim() || fallback
}

// ---------- usage snapshots ----------

/**
 * Parse a `stream-json` `rate_limit_event.rate_limit_info` object into a normalized snapshot.
 * IMPORTANT: In Claude CLI `rate_limit_event`, `utilization` is a 0..1 fraction (e.g. 0.27 = 27%),
 * whereas `resetsAt` is Unix seconds.
 */
export function snapshotFromRateLimitEvent(rl, now = Date.now()) {
  if (!rl || typeof rl !== 'object') return null
  const uw = rl.unifiedWindows && typeof rl.unifiedWindows === 'object' ? rl.unifiedWindows : null
  const fromFrac = (v) => {
    const n = num(v)
    return n === null ? null : Math.round(n * 1000) / 10
  }
  let used5h = uw?.five_hour ? fromFrac(uw.five_hour.utilization) : null
  let reset5h = uw?.five_hour ? isoToSec(uw.five_hour.resetsAt ?? uw.five_hour.resets_at) : null
  let used7d = uw?.seven_day ? fromFrac(uw.seven_day.utilization) : null
  let reset7d = uw?.seven_day ? isoToSec(uw.seven_day.resetsAt ?? uw.seven_day.resets_at) : null

  if (rl.rateLimitType === 'five_hour') {
    if (used5h === null && num(rl.utilization) !== null) used5h = fromFrac(rl.utilization)
    if (reset5h === null && rl.resetsAt != null) reset5h = isoToSec(rl.resetsAt)
  } else if (rl.rateLimitType === 'seven_day') {
    if (used7d === null && num(rl.utilization) !== null) used7d = fromFrac(rl.utilization)
    if (reset7d === null && rl.resetsAt != null) reset7d = isoToSec(rl.resetsAt)
  }
  if (used5h === null && used7d === null && rl.status !== 'rejected') return null
  return {
    used5h,
    reset5h,
    used7d,
    reset7d,
    reached: rl.status === 'rejected' ? (rl.rateLimitType || 'rejected') : null,
    updatedAt: now,
    source: 'stream',
  }
}

/**
 * Merge a new `rate_limit_event` snapshot onto an earlier snapshot from the same run
 * (some runs emit per-window events or omit a window in one event).
 */
export function mergeSnapshots(prev, next) {
  if (!next) return prev || null
  if (!prev) return next
  return {
    used5h: next.used5h !== null ? next.used5h : (prev.used5h ?? null),
    reset5h: next.reset5h !== null ? next.reset5h : (prev.reset5h ?? null),
    used7d: next.used7d !== null ? next.used7d : (prev.used7d ?? null),
    reset7d: next.reset7d !== null ? next.reset7d : (prev.reset7d ?? null),
    reached: next.reached ?? prev.reached ?? null,
    updatedAt: next.updatedAt || prev.updatedAt,
    source: next.source || prev.source,
  }
}

/**
 * Read `<configDir>/.claude.json` `cachedUsageUtilization` (0ms disk read).
 * IMPORTANT: Here `utilization.five_hour.utilization` and `seven_day.utilization` are ALREADY
 * 0..100 percents (do NOT multiply by 100), and `resets_at` is an ISO string (or null).
 */
export function readCachedUsage(configDir, expectedAccountHash = '') {
  const data = readSafeJson(configJsonPath(configDir))
  if (!data || typeof data !== 'object') return null
  const acctUuid = data.oauthAccount?.accountUuid
  const cached = data.cachedUsageUtilization
  if (!cached || typeof cached !== 'object' || typeof acctUuid !== 'string' || !acctUuid) return null
  if (cached.accountUuid !== acctUuid) return null
  if (expectedAccountHash && sha256(acctUuid) !== expectedAccountHash) return null
  const fetchedAtMs = num(cached.fetchedAtMs)
  if (!fetchedAtMs || fetchedAtMs <= 0) return null
  const u = cached.utilization
  if (!u || typeof u !== 'object') return null
  const fh = u.five_hour && typeof u.five_hour === 'object' ? u.five_hour : null
  const sd = u.seven_day && typeof u.seven_day === 'object' ? u.seven_day : null
  const used5h = fh ? pctRound(fh.utilization) : null
  const used7d = sd ? pctRound(sd.utilization) : null
  if (used5h === null && used7d === null) return null
  return {
    used5h,
    reset5h: fh ? isoToSec(fh.resets_at) : null,
    used7d,
    reset7d: sd ? isoToSec(sd.resets_at) : null,
    reached: (used5h !== null && used5h >= 100) || (used7d !== null && used7d >= 100) ? 'limit_reached' : null,
    updatedAt: fetchedAtMs,
    source: 'cache',
  }
}

/**
 * Run CASE's `claude_usage_probe.py probe <payload>` for an account whose cached usage is stale
 * or past its reset deadline. Returns `{ snap }` or `{ error, auth? }`.
 */
export function probeAccountUsage(account, {
  cliPath,
  probeScript = DEFAULT_PROBE_SCRIPT,
  pythonPath = '/usr/bin/python3',
  timeoutMs = 48_000,
} = {}) {
  return new Promise((resolvePromise) => {
    if (!account?.binding?.accountHash || !account?.binding?.organizationHash) {
      return resolvePromise({ error: 'no CASE binding for probe' })
    }
    if (!cliPath || !existsSync(cliPath)) return resolvePromise({ error: 'claude CLI missing' })
    if (!probeScript || !existsSync(probeScript)) return resolvePromise({ error: 'probe script missing' })
    if (!existsSync(pythonPath)) return resolvePromise({ error: 'python3 missing' })

    let canonicalConfig, canonicalWs
    try {
      canonicalConfig = realpathSync(account.configDir)
      canonicalWs = existsSync(account.workspaceDir) ? realpathSync(account.workspaceDir) : canonicalConfig
    } catch (err) {
      return resolvePromise({ error: `invalid scope path: ${err?.message || err}` })
    }
    const payload = {
      binary: cliPath,
      config: canonicalConfig,
      workspace: canonicalWs,
      accountHash: account.binding.accountHash,
      organizationHash: account.binding.organizationHash,
      label: account.name,
      python: pythonPath,
    }
    let child
    try {
      child = spawn(pythonPath, ['-I', probeScript, 'probe', JSON.stringify(payload)], {
        cwd: canonicalWs,
        env: process.env,
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: true,
      })
    } catch (err) {
      return resolvePromise({ error: `probe spawn failed: ${err?.message || err}` })
    }
    let stdout = ''
    let settled = false
    const finish = (res) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(res)
    }
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch {} }
      finish({ error: 'probe timeout' })
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c) => {
      if (stdout.length < 65_536) stdout += c
    })
    child.on('error', (err) => finish({ error: `probe error: ${err?.message || err}` }))
    child.on('close', () => {
      if (child.pid) { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
      let parsed = null
      for (const line of stdout.trim().split('\n').reverse()) {
        try { parsed = JSON.parse(line); break } catch {}
      }
      if (!parsed || typeof parsed !== 'object') return finish({ error: 'probe output invalid' })
      if (!parsed.ok || parsed.status !== 'success' || !parsed.usage) {
        return finish({
          error: `probe ${parsed.status || 'failed'}: ${parsed.code || 'unknown'}`,
          auth: parsed.status === 'auth_failed',
        })
      }
      // Official `/usage` writes exact ISO `resets_at` to `.claude.json`; prefer it if just updated.
      const freshCache = readCachedUsage(canonicalConfig, account.binding.accountHash)
      if (freshCache && Math.abs(Date.now() - freshCache.updatedAt) < 120_000) {
        return finish({ snap: { ...freshCache, source: 'probe' } })
      }
      const u = parsed.usage
      const at = num(u.at) || Date.now()
      const snap = {
        used5h: pctRound(u.fh),
        reset5h: isoToSec(u.fhResetAt),
        used7d: pctRound(u.sd),
        reset7d: isoToSec(u.sdResetAt),
        reached: null,
        updatedAt: at,
        source: 'probe',
      }
      return finish(snap.used5h !== null || snap.used7d !== null ? { snap } : { error: 'probe returned no percentages' })
    })
  })
}

// ---------- session lookup ----------

/**
 * Locate `<configDir>/projects/<projectDir>/<sessionId>.jsonl`, or `''`. Symlinked directories and files are
 * skipped and the hit must pass `safePath(hit, configDir)`, the same check the handoff reader applies.
 */
export function findSessionFile(configDir, sessionId) {
  if (!sessionId || !/^[\w-]+$/.test(sessionId)) return ''
  const root = join(configDir, 'projects')
  const target = `${sessionId}.jsonl`
  const walk = (dir, depth) => {
    let names
    try { names = readdirSync(dir).sort().reverse() } catch { return '' }
    for (const n of names) {
      const p = join(dir, n)
      let st
      try { st = lstatSync(p) } catch { continue }
      if (st.isSymbolicLink()) continue
      if (n === target) {
        if (st.isFile() && safePath(p, configDir)) return p
      } else if (depth < 2 && st.isDirectory()) {
        const hit = walk(p, depth + 1)
        if (hit) return hit
      }
    }
    return ''
  }
  return walk(root, 0)
}

const HANDOFF_FULL_READ_MAX = 64 * 1024 * 1024
const HANDOFF_HEAD_BYTES = 512 * 1024
const HANDOFF_TAIL_BYTES = 512 * 1024
const HANDOFF_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

/** First `max` UTF-16 units, never ending on the high half of a surrogate pair. */
export function safeTruncate(text, max) {
  const s = String(text ?? '')
  const n = Math.max(0, Math.floor(Number(max) || 0))
  if (s.length <= n) return s
  const cut = s.slice(0, n)
  const last = cut.charCodeAt(cut.length - 1)
  return last >= 0xD800 && last <= 0xDBFF ? cut.slice(0, -1) : cut
}

/**
 * `{ chunked, head, tail }` text of a session file: the whole file as `head` (`chunked: false`), or for files
 * over 64 MB the first and last 512 KB cut back to whole lines (`chunked: true`). Opened with O_NOFOLLOW and
 * sized via fstat, so the file read is the one `safePath` checked. `null` on any error or unsafe path.
 */
function readSessionChunks(path, stopAt) {
  let fd
  try {
    if (!safePath(path, stopAt)) return null
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0))
    const st = fstatSync(fd)
    if (!st.isFile()) return null
    if (st.size <= HANDOFF_FULL_READ_MAX) return { chunked: false, head: readFileSync(fd, 'utf8'), tail: '' }
    // One extra byte on each side tells whether the window edge already sits on a line boundary.
    const head = Buffer.alloc(HANDOFF_HEAD_BYTES + 1)
    const h = readSync(fd, head, 0, head.length, 0)
    const headEnd = head.subarray(0, h).lastIndexOf(0x0a)
    const tail = Buffer.alloc(HANDOFF_TAIL_BYTES + 1)
    const t = readSync(fd, tail, 0, tail.length, st.size - tail.length)
    const tailStart = tail[0] === 0x0a ? 1 : tail.subarray(0, t).indexOf(0x0a, 1) + 1
    return {
      chunked: true,
      head: headEnd >= 0 ? head.subarray(0, headEnd).toString('utf8') : '',
      tail: tailStart > 0 ? tail.subarray(tailStart, t).toString('utf8') : '',
    }
  } catch {
    return null
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }
}

const textBlocks = (content) => {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()
}

/**
 * Short handoff from a local Claude `.jsonl` session: the first user prompt, files the assistant wrote,
 * and its last non-error reply. Each part is scrubbed before it is cut (a cut token could slip past `scrub`),
 * and cuts never split a surrogate pair. For files over 64 MB the first prompt comes only from the head and
 * the last reply only from the tail. `stopAt` limits the symlink check like `safePath`. `''` if nothing usable.
 */
export function extractCompactSessionHandoff(sessionFilePath, { maxChars = 6000, stopAt = '' } = {}) {
  try {
    const chunks = readSessionChunks(sessionFilePath, stopAt)
    if (!chunks) return ''
    const big = chunks.chunked === true
    let firstTask = ''
    let lastReply = ''
    const files = new Set()
    const scan = (text, { user, reply }) => {
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        let ev
        try { ev = JSON.parse(line) } catch { continue }
        if (!ev || typeof ev !== 'object' || ev.isSidechain) continue
        if (ev.type === 'user' && user && !firstTask && !ev.isMeta) {
          const t = textBlocks(ev.message?.content)
          if (t) firstTask = safeTruncate(scrub(t), 1200)
        } else if (ev.type === 'assistant') {
          const content = Array.isArray(ev.message?.content) ? ev.message.content : []
          for (const b of content) {
            if (b?.type !== 'tool_use' || !HANDOFF_WRITE_TOOLS.has(b.name) || files.size >= 40) continue
            const f = b.input?.file_path || b.input?.notebook_path
            if (typeof f === 'string' && f.trim()) files.add(safeTruncate(scrub(f.trim()), 500))
          }
          if (!reply) continue
          const failed = ev.isApiErrorMessage || ev.is_api_error_message || ev.error || ev.message?.model === '<synthetic>'
          const text = failed ? '' : textBlocks(content)
          if (text) lastReply = safeTruncate(scrub(text), 3500)
        }
      }
    }
    scan(chunks.head, { user: true, reply: !big })
    if (big) scan(chunks.tail, { user: false, reply: true })
    const parts = []
    if (firstTask) parts.push(`## Initial task\n${firstTask}`)
    if (files.size) parts.push(`## Files changed (${files.size})\n${[...files].map((f) => `- ${f}`).join('\n')}`)
    if (lastReply) parts.push(`## Last conclusion\n${lastReply}`)
    if (!parts.length) return ''
    return safeTruncate(parts.join('\n\n'), maxChars)
  } catch { return '' }
}

// ---------- state file ----------

export function stateStore(path) {
  const lock = `${path}.lock`
  const empty = () => ({ accounts: {}, sessions: {} })
  const norm = (s) => ({
    accounts: s?.accounts && typeof s.accounts === 'object' ? s.accounts : {},
    sessions: s?.sessions && typeof s.sessions === 'object' ? s.sessions : {},
  })
  return {
    path,
    read: () => norm(readJson(path, empty())),
    /** `fn(state)` mutates or returns a new state; written atomically under lock. Returns `fn`'s `.ret`. */
    update(fn) {
      return withFileLock(lock, () => {
        const s = norm(readJson(path, empty()))
        const out = fn(s)
        const next = out?.state || s
        const names = Object.keys(next.sessions)
        if (names.length > MAX_SESSIONS) {
          // Oldest idle records go first; a session a running job has claimed (`inUse`) is never evicted.
          const idle = names.filter((n) => !next.sessions[n]?.inUse)
          idle.sort((a, b) => (next.sessions[a]?.at || 0) - (next.sessions[b]?.at || 0))
          for (const n of idle.slice(0, names.length - MAX_SESSIONS)) delete next.sessions[n]
        }
        writeJsonAtomic(path, next)
        return out?.ret
      })
    },
  }
}

const acctOf = (state, name) => (state.accounts[name] ||= {})

export function recordSnapshot(state, name, snap, force = false) {
  if (!snap) return
  const a = acctOf(state, name)
  if (!force && a.usage?.updatedAt && snap.updatedAt && snap.updatedAt < a.usage.updatedAt) return
  a.usage = snap
}

/**
 * Remember which account owns `sessionId`. Existing fields of the same session are kept; optional `meta`
 * adds `cwd`, `model`, `mode`, `contextTokens` (last turn's full input context), `isError`, and the
 * `inUse` / `inUseAt` / `inUseBy` claim a running job holds on the session (callers treat a stale claim as free).
 */
export function recordSession(state, sessionId, name, now = Date.now(), meta = {}) {
  if (!sessionId) return
  const prev = state.sessions[sessionId]
  const rec = { ...(prev && typeof prev === 'object' ? prev : {}), account: name, at: now }
  const m = meta && typeof meta === 'object' ? meta : {}
  if (typeof m.cwd === 'string' && m.cwd.trim()) rec.cwd = resolve(m.cwd)
  if (typeof m.model === 'string' && m.model.trim()) rec.model = m.model.trim()
  if (m.mode === 'read-only' || m.mode === 'workspace-write') rec.mode = m.mode
  const tokens = num(m.contextTokens)
  if (tokens !== null && tokens >= 0) rec.contextTokens = Math.floor(tokens)
  const cost = num(m.totalCostUsd)
  if (cost !== null && cost >= 0) rec.totalCostUsd = Math.round(cost * 1e6) / 1e6
  if (typeof m.isError === 'boolean') rec.isError = m.isError
  if (typeof m.inUse === 'boolean') rec.inUse = m.inUse
  if (typeof m.inUseBy === 'string') rec.inUseBy = m.inUseBy
  const inUseAt = num(m.inUseAt)
  if (inUseAt !== null && inUseAt >= 0) rec.inUseAt = inUseAt
  state.sessions[sessionId] = rec
}

export function markQuota(state, name, untilMs, message, now = Date.now()) {
  const a = acctOf(state, name)
  a.cooldownUntil = Math.max(untilMs, now + 60_000)
  a.lastError = { kind: 'quota', at: now, message: String(message || '').slice(0, 200) }
}

export function markAuth(state, name, message, now = Date.now()) {
  const a = acctOf(state, name)
  a.authInvalidUntil = now + AUTH_COOLDOWN_MS
  a.lastError = { kind: 'auth', at: now, message: String(message || '').slice(0, 200) }
}

/** Only this model on this account rests; other models remain usable. */
export function markCapacity(state, name, model, untilMs, message, now = Date.now()) {
  const a = acctOf(state, name)
  a.modelCooldown = { ...(a.modelCooldown || {}), [modelKey(model)]: untilMs }
  for (const [m, t] of Object.entries(a.modelCooldown)) if (t <= now) delete a.modelCooldown[m]
  a.lastError = { kind: 'capacity', model: modelKey(model), at: now, message: String(message || '').slice(0, 200) }
}

export function clearErrorsOnSuccess(state, name) {
  const a = acctOf(state, name)
  delete a.authInvalidUntil
  if (a.lastError?.kind === 'auth') delete a.lastError
}

// ---------- ordering ----------

/** Usage as of `now`: a window whose reset time has passed counts as reset (0%, not opened). */
export function effectiveUsage(acctState, now = Date.now()) {
  const u = acctState?.usage || {}
  const nowSec = now / 1000
  const open5 = u.reset5h && u.reset5h > nowSec
  const open7 = u.reset7d && u.reset7d > nowSec
  return {
    used5h: open5 ? (u.used5h ?? 0) : (u.reset5h ? 0 : (u.used5h ?? 0)),
    reset5h: open5 ? u.reset5h : null,
    used7d: open7 ? (u.used7d ?? 0) : (u.reset7d ? 0 : (u.used7d ?? 0)),
    reset7d: open7 ? u.reset7d : null,
    updatedAt: u.updatedAt || 0,
  }
}

/**
 * Why an account cannot take a job right now (`''` = usable) and until when (ms, if known).
 * `reason` is the first active limit (auth > cooldown > threshold); `until` is the LATEST known end
 * among all active limits, since the account is only usable once every one of them has cleared.
 */
export function blockReason(acctState, now, threshold) {
  const s = acctState || {}
  const u = effectiveUsage(s, now)
  const hits = []
  if (s.authInvalidUntil && s.authInvalidUntil > now) hits.push(['auth', s.authInvalidUntil])
  if (s.cooldownUntil && s.cooldownUntil > now) hits.push(['cooldown', s.cooldownUntil])
  if (u.used7d >= 100) hits.push(['threshold', u.reset7d ? u.reset7d * 1000 : null])
  if (u.used5h >= threshold) hits.push(['threshold', u.reset5h ? u.reset5h * 1000 : null])
  if (!hits.length) return { reason: '', until: null }
  const known = hits.map(([, t]) => t).filter((t) => typeof t === 'number')
  return { reason: hits[0][0], until: known.length ? Math.max(...known) : null }
}

/**
 * `reset_7d_first`: manual priority -> earliest open 7d reset (an open 7d window beats an unopened one)
 * -> earliest open 5h reset (open beats unopened) -> lowest 7d usage -> lowest 5h usage -> index.
 * Burns the weekly quota that is about to be wiped anyway before touching accounts with days left.
 */
export function compareAccounts(a, b, now = Date.now()) {
  if ((b.account.priority || 0) !== (a.account.priority || 0)) return (b.account.priority || 0) - (a.account.priority || 0)
  const ua = effectiveUsage(a.state, now)
  const ub = effectiveUsage(b.state, now)
  if (ua.reset7d && ub.reset7d && ua.reset7d !== ub.reset7d) return ua.reset7d - ub.reset7d
  if (!!ua.reset7d !== !!ub.reset7d) return ua.reset7d ? -1 : 1
  if (ua.reset5h && ub.reset5h && ua.reset5h !== ub.reset5h) return ua.reset5h - ub.reset5h
  if (!!ua.reset5h !== !!ub.reset5h) return ua.reset5h ? -1 : 1
  if (ua.used7d !== ub.used7d) return ua.used7d - ub.used7d
  if (ua.used5h !== ub.used5h) return ua.used5h - ub.used5h
  return a.account.index - b.account.index
}

/** Candidates in pick order plus blocked accounts. */
export function rankAccounts(accounts, state, { now = Date.now(), threshold = 90, full = () => false, exclude = [], model } = {}) {
  const mk = modelKey(model)
  const usable = []
  const blocked = []
  for (const account of accounts) {
    const s = state.accounts[account.name] || {}
    const b = blockReason(s, now, threshold)
    if (exclude.includes(account.name)) blocked.push({ account, reason: 'tried', until: null })
    else if (b.reason) blocked.push({ account, ...b })
    else if (s.modelCooldown?.[mk] > now) blocked.push({ account, reason: `model ${mk} at capacity`, until: s.modelCooldown[mk] })
    else if (full(account.name)) blocked.push({ account, reason: 'busy', until: null })
    else usable.push({ account, state: s })
  }
  usable.sort((x, y) => compareAccounts(x, y, now))
  return { usable: usable.map((u) => u.account), blocked }
}

/** Earliest time (ms) any blocked account comes back, or null if unknown. */
export function earliestRecovery(blocked) {
  const t = blocked.map((b) => b.until).filter((v) => typeof v === 'number')
  return t.length ? Math.min(...t) : null
}

// ---------- CLI errors ----------

/** `'capacity'` | `'quota'` | `'auth'` | `''` */
export function classifyError(text, apiErrorStatus = null, rateRejected = false) {
  const t = String(text || '')
  if (apiErrorStatus === 529 || /\b529\b|overloaded_error|at capacity|server_is_overloaded|try a different model/i.test(t)) return 'capacity'
  if (apiErrorStatus === 401 || /\b401\b|unauthori[sz]ed|authentication_error|oauth(?: access)? token has expired|invalid api key|not logged in|please run \/login|re-?authenticate|invalid[_ ]grant/i.test(t)) return 'auth'
  if (rateRejected || apiErrorStatus === 429 || /\b429\b|rate_limit_error|usage_limit_reached|hit your limit|spending cap reached|rate[_ -]?limit(?:ed| reached| exceeded)|too many requests|out of (?:extra )?usage|quota/i.test(t)) return 'quota'
  return ''
}

/** When a quota error clears (ms): rejected event `resetsAt`, `resets_at`/`try again in`/`resets <clock>`, snapshot reset, or default 1 h. */
export function quotaResetAt(snap, text, now = Date.now(), rateRejectedAtSec = null) {
  const nowSec = now / 1000
  const rejectedSec = isoToSec(rateRejectedAtSec)
  if (rejectedSec && rejectedSec > nowSec) return rejectedSec * 1000
  const t = String(text || '')
  const m = /resets?_?at["':\s]+(\d{10})/i.exec(t)
  if (m && Number(m[1]) > nowSec) return Number(m[1]) * 1000
  const inM = /try again in\s+(?:(\d+)\s*h(?:ours?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?\s*(?:(\d+)\s*s(?:ec(?:onds?)?)?)?/i.exec(t)
  if (inM && (inM[1] || inM[2] || inM[3])) {
    return now + ((Number(inM[1] || 0) * 60 + Number(inM[2] || 0)) * 60 + Number(inM[3] || 0)) * 1000
  }
  if (snap) {
    if ((snap.used7d ?? 0) >= 100 && snap.reset7d > nowSec) return snap.reset7d * 1000
    if (snap.reset5h > nowSec && ((snap.used5h ?? 0) >= 100 || snap.reached === 'five_hour' || !(snap.used7d >= 100))) return snap.reset5h * 1000
    if (snap.reset7d > nowSec && snap.reached === 'seven_day') return snap.reset7d * 1000
  }
  return now + DEFAULT_QUOTA_COOLDOWN_MS
}

// ---------- text ----------

const hhmm = (sec) => {
  if (!sec) return '?'
  const d = new Date(sec * 1000)
  const p = (n) => String(n).padStart(2, '0')
  const sameDay = new Date().toDateString() === d.toDateString()
  return `${sameDay ? '' : `${d.getMonth() + 1}-${d.getDate()} `}${p(d.getHours())}:${p(d.getMinutes())}`
}
const pct = (v) => (typeof v === 'number' ? `${Math.round(v)}%` : '?')

/** `[claude-mcp] account: acc2; 5h: 31%→38% (resets 14:00); 7d: 18%→19%` */
export function usageLine(name, before, after) {
  const b = before || {}
  const a = after || before || {}
  return `[claude-mcp] account: ${name}; 5h: ${pct(b.used5h)}→${pct(a.used5h)} (resets ${hhmm(a.reset5h || b.reset5h)}); 7d: ${pct(b.used7d)}→${pct(a.used7d)}`
}

export function fmtTime(ms) {
  if (!ms) return 'unknown'
  return hhmm(Math.round(ms / 1000))
}

/** Remove e-mail addresses and anything token-shaped from text that leaves the bridge. */
export function scrub(text) {
  return String(text ?? '')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[token]')
    .replace(/\b(?:sk-ant-[A-Za-z0-9_-]+|(?:sk|rt|sess)-[A-Za-z0-9_-]{16,})/g, '[token]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, '$1[token]')
}

/** One line per account for `claude_result` without `job_id`. */
export function statusLines(accounts, state, { now = Date.now(), threshold = 90, busy = () => 0, maxPer = 2 } = {}) {
  const lines = ['## Claude accounts']
  for (const account of accounts) {
    const s = state.accounts[account.name] || {}
    const u = effectiveUsage(s, now)
    const b = blockReason(s, now, threshold)
    const age = u.updatedAt ? `${Math.round((now - u.updatedAt) / 60_000)} min ago` : 'no data yet'
    const why = b.reason === 'auth' ? `login invalid until ${fmtTime(b.until)}`
      : b.reason === 'cooldown' ? `cooling down until ${fmtTime(b.until)}`
        : b.reason === 'threshold' ? `paused (${u.used7d >= 100 ? '7d at 100%' : `5h ≥ ${threshold}%`}) until ${fmtTime(b.until)}` : 'ok'
    const cap = typeof maxPer === 'function' ? maxPer(account.name) : maxPer
    const models = Object.entries(s.modelCooldown || {}).filter(([, t]) => t > now).map(([m, t]) => `${m} at capacity until ${fmtTime(t)}`)
    lines.push(`- ${account.name}${account.label ? ` (${account.label})` : ''}${account.priority ? ` (priority ${account.priority})` : ''}: 5h ${pct(u.used5h)} (resets ${u.reset5h ? hhmm(u.reset5h) : 'window not open'}); 7d ${pct(u.used7d)} (resets ${u.reset7d ? hhmm(u.reset7d) : '?'}); running ${busy(account.name)}/${cap}; ${why}${models.length ? `; model cooldown: ${models.join(', ')}` : ''}; data ${age}`)
  }
  return lines.join('\n')
}
