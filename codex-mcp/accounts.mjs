/**
 * Multi-account scheduling for the Codex bridge.
 *
 * Accounts are separate CODEX_HOME dirs (~/.codex-acc1 ...), each logged in with `codex login`.
 * Pick order follows codex2api's reset_5h_first: manual priority, then the 5-hour window that
 * resets soonest (windows not opened / unknown go last), then lower 7-day usage, then index.
 *
 * Usage data comes from Codex's own session logs (`rate_limits` in sessions/**.jsonl, written on
 * every turn) and, when that is stale, from chatgpt.com/backend-api/wham/usage (free to call).
 * Tokens from auth.json are only read in-process for that call; nothing here logs or returns them.
 *
 * State: <jobsRoot>/_codex_accounts.json, changed only under its lock (withFileLock).
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { readJson, writeJsonAtomic, withFileLock } from '../mcp-jobs/jobs.mjs'

export const STALE_MS = 30 * 60_000
export const AUTH_COOLDOWN_MS = 6 * 3600_000
export const DEFAULT_QUOTA_COOLDOWN_MS = 60 * 60_000
export const DEFAULT_MODEL_COOLDOWN_MS = 10 * 60_000
/** Key for per-model cooldowns: the model asked for, or the account's own default. */
export const modelKey = (model) => (typeof model === 'string' && model.trim() ? model.trim() : 'default')
const WHAM_RETRY_MS = 5 * 60_000
const MAX_SESSIONS = 1000

// ---------- config ----------

/** "acc1,acc2:5,/path/to/home" -> [{ name, home, priority, index }] */
export function parseAccounts(spec, homeDir) {
  const out = []
  for (const raw of String(spec || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const m = /^(.*?)(?::(-?\d+))?$/.exec(raw)
    const id = m[1]
    const home = id.includes('/') ? id : join(homeDir, `.codex-${id}`)
    const name = id.includes('/') ? basename(id).replace(/^\.codex-/, '') : id
    if (out.some((a) => a.name === name)) continue
    out.push({ name, home, priority: Number(m[2] || 0), index: out.length })
  }
  return out
}

// ---------- usage snapshots ----------

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null))

/** `rate_limits` object from a Codex session line -> snapshot, or null if it has no usable window. */
export function snapshotFromRateLimits(rl, now = Date.now()) {
  if (!rl || typeof rl !== 'object') return null
  const p = rl.primary && typeof rl.primary === 'object' ? rl.primary : null
  const s = rl.secondary && typeof rl.secondary === 'object' ? rl.secondary : null
  if (!p && !s) return null
  const snap = {
    used5h: num(p?.used_percent), reset5h: num(p?.resets_at),
    used7d: num(s?.used_percent), reset7d: num(s?.resets_at),
    reached: typeof rl.rate_limit_reached_type === 'string' ? rl.rate_limit_reached_type : (rl.rate_limit_reached_type?.type || null),
    updatedAt: now, source: 'session',
  }
  if (snap.used5h === null && snap.used7d === null) return null
  return snap
}

/** Last usable `rate_limits` in a jsonl text (bad lines are skipped). */
export function lastRateLimits(text, now = Date.now()) {
  const lines = String(text || '').split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"rate_limits"')) continue
    let ev
    try { ev = JSON.parse(lines[i]) } catch { continue }
    const rl = ev?.payload?.rate_limits ?? ev?.rate_limits ?? ev?.msg?.rate_limits
    if (rl && rl.limit_id && rl.limit_id !== 'codex') continue
    const snap = snapshotFromRateLimits(rl, now)
    if (snap) return snap
  }
  return null
}

/** Session log file of `threadId` under <home>/sessions (newest dirs first), or ''. */
export function findSessionFile(home, threadId) {
  if (!threadId || !/^[\w-]+$/.test(threadId)) return ''
  const root = join(home, 'sessions')
  const walk = (dir, depth) => {
    let names
    try { names = readdirSync(dir).sort().reverse() } catch { return '' }
    for (const n of names) {
      const p = join(dir, n)
      if (depth < 3) {
        let st
        try { st = statSync(p) } catch { continue }
        if (st.isDirectory()) { const f = walk(p, depth + 1); if (f) return f }
      } else if (n.endsWith('.jsonl') && n.includes(threadId)) return p
    }
    return ''
  }
  return walk(root, 0)
}

export function readSessionSnapshot(home, threadId, now = Date.now()) {
  const f = findSessionFile(home, threadId)
  if (!f) return null
  try { return lastRateLimits(readFileSync(f, 'utf8'), now) } catch { return null }
}

/** wham/usage response -> snapshot. */
export function snapshotFromWham(body, now = Date.now()) {
  const rl = body?.rate_limit
  if (!rl || typeof rl !== 'object') return null
  const win = (w) => {
    if (!w || typeof w !== 'object') return { used: null, reset: null }
    const reset = num(w.reset_at) ?? (num(w.reset_after_seconds) !== null ? Math.round(now / 1000 + num(w.reset_after_seconds)) : null)
    return { used: num(w.used_percent), reset }
  }
  const p = win(rl.primary_window)
  const s = win(rl.secondary_window)
  if (p.used === null && s.used === null) return null
  return { used5h: p.used, reset5h: p.reset, used7d: s.used, reset7d: s.reset, reached: rl.limit_reached ? 'limit_reached' : null, updatedAt: now, source: 'wham' }
}

/**
 * Ask wham/usage for one account. The access token is read here and goes only into the request
 * header; errors are reported by status code, never with the token or response body.
 */
export async function fetchWham(home, url, timeoutMs = 8_000) {
  let auth
  try { auth = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8')) } catch { return { error: 'auth.json unreadable' } }
  const token = auth?.tokens?.access_token
  if (typeof token !== 'string' || !token) return { error: 'no access token in auth.json' }
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' }
  if (typeof auth.tokens.account_id === 'string' && auth.tokens.account_id) headers['chatgpt-account-id'] = auth.tokens.account_id
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { headers, signal: ctl.signal })
    if (res.status === 401 || res.status === 403) return { error: `wham/usage HTTP ${res.status}`, auth: true }
    if (!res.ok) return { error: `wham/usage HTTP ${res.status}` }
    const snap = snapshotFromWham(await res.json())
    return snap ? { snap } : { error: 'wham/usage: no rate_limit in response' }
  } catch (err) {
    return { error: `wham/usage ${err?.name === 'AbortError' ? 'timeout' : 'request failed'}` }
  } finally { clearTimeout(timer) }
}

// ---------- state file ----------

export function stateStore(path) {
  const lock = `${path}.lock`
  const empty = () => ({ accounts: {}, sessions: {} })
  const norm = (s) => ({ accounts: s?.accounts && typeof s.accounts === 'object' ? s.accounts : {}, sessions: s?.sessions && typeof s.sessions === 'object' ? s.sessions : {} })
  return {
    path,
    read: () => norm(readJson(path, empty())),
    /** fn(state) mutates or returns a new state; written atomically under the lock. Returns fn's `ret`. */
    update(fn) {
      return withFileLock(lock, () => {
        const s = norm(readJson(path, empty()))
        const out = fn(s)
        const next = out?.state || s
        const names = Object.keys(next.sessions)
        if (names.length > MAX_SESSIONS) {
          names.sort((a, b) => (next.sessions[a].at || 0) - (next.sessions[b].at || 0))
          for (const n of names.slice(0, names.length - MAX_SESSIONS)) delete next.sessions[n]
        }
        writeJsonAtomic(path, next)
        return out?.ret
      })
    },
  }
}

const acctOf = (state, name) => (state.accounts[name] ||= {})

export function recordSnapshot(state, name, snap) {
  if (!snap) return
  const a = acctOf(state, name)
  a.usage = snap
}

export function recordSession(state, threadId, name, now = Date.now()) {
  if (threadId) state.sessions[threadId] = { account: name, at: now }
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

/** "Selected model is at capacity": only this model on this account cools down. */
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

/** Usage as of `now`: a window whose reset time has passed counts as reset (0 %, not opened). */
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

/** Why an account cannot take a job right now ('' = usable) and until when (ms, if known). */
export function blockReason(acctState, now, threshold) {
  const s = acctState || {}
  if (s.authInvalidUntil && s.authInvalidUntil > now) return { reason: 'auth', until: s.authInvalidUntil }
  if (s.cooldownUntil && s.cooldownUntil > now) return { reason: 'cooldown', until: s.cooldownUntil }
  const u = effectiveUsage(s, now)
  if (u.used5h >= threshold) return { reason: 'threshold', until: u.reset5h ? u.reset5h * 1000 : null }
  return { reason: '', until: null }
}

/** codex2api compareReset5hDeadlines + 7d tie-break; a, b = { account, state }. */
export function compareAccounts(a, b, now = Date.now()) {
  if ((b.account.priority || 0) !== (a.account.priority || 0)) return (b.account.priority || 0) - (a.account.priority || 0)
  const ua = effectiveUsage(a.state, now)
  const ub = effectiveUsage(b.state, now)
  if (ua.reset5h && ub.reset5h && ua.reset5h !== ub.reset5h) return ua.reset5h - ub.reset5h
  if (!!ua.reset5h !== !!ub.reset5h) return ua.reset5h ? -1 : 1
  if (ua.used7d !== ub.used7d) return ua.used7d - ub.used7d
  return a.account.index - b.account.index
}

/**
 * Candidates in pick order plus the blocked ones. `full(name)` says whether the account's
 * concurrency is used up; `exclude` lists accounts already tried for this job.
 */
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

/** 'capacity' (model at capacity), 'quota' (429 / usage limit), 'auth' (401 / expired login) or ''. */
export function classifyError(text) {
  const t = String(text || '')
  if (/at capacity|try a different model|model_capacity|server_is_overloaded/i.test(t)) return 'capacity'
  if (/\b401\b|unauthori[sz]ed|invalid[_ ]grant|refresh[_ ]token|token (?:has )?expired|(?:log|sign) ?in again|not logged in|authentication (?:failed|required)/i.test(t)) return 'auth'
  if (/\b429\b|usage[_ ]limit|rate[_ -]?limit(?:ed| reached| exceeded)|too many requests|quota|insufficient_quota/i.test(t)) return 'quota'
  return ''
}

/** When a quota error clears (ms): the exhausted window's resets_at, "resets_at"/"try again in" in the text, else a default. */
export function quotaResetAt(snap, text, now = Date.now()) {
  const nowSec = now / 1000
  const t = String(text || '')
  const m = /resets?_?at["':\s]+(\d{10})/i.exec(t)
  if (m && Number(m[1]) > nowSec) return Number(m[1]) * 1000
  const inM = /try again in\s+(?:(\d+)\s*h(?:ours?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?\s*(?:(\d+)\s*s(?:ec(?:onds?)?)?)?/i.exec(t)
  if (inM && (inM[1] || inM[2] || inM[3])) return now + ((Number(inM[1] || 0) * 60 + Number(inM[2] || 0)) * 60 + Number(inM[3] || 0)) * 1000
  if (snap) {
    if ((snap.used7d ?? 0) >= 100 && snap.reset7d > nowSec) return snap.reset7d * 1000
    if (snap.reset5h > nowSec && ((snap.used5h ?? 0) >= 100 || snap.reached || !(snap.used7d >= 100))) return snap.reset5h * 1000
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

/** `[codex-mcp] account: acc2; 5h: 31%→38% (resets 14:00); 7d: 18%→19%` */
export function usageLine(name, before, after) {
  const b = before || {}
  const a = after || before || {}
  return `[codex-mcp] account: ${name}; 5h: ${pct(b.used5h)}→${pct(a.used5h)} (resets ${hhmm(a.reset5h || b.reset5h)}); 7d: ${pct(b.used7d)}→${pct(a.used7d)}`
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
    .replace(/\b(?:sk|rt|sess)-[A-Za-z0-9_-]{16,}/g, '[token]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, '$1[token]')
}

/** One line per account for codex_result without job_id. */
export function statusLines(accounts, state, { now = Date.now(), threshold = 90, busy = () => 0, maxPer = 4 } = {}) {
  const lines = ['## Codex accounts']
  for (const account of accounts) {
    const s = state.accounts[account.name] || {}
    const u = effectiveUsage(s, now)
    const b = blockReason(s, now, threshold)
    const age = u.updatedAt ? `${Math.round((now - u.updatedAt) / 60_000)} min ago` : 'no data yet'
    const why = b.reason === 'auth' ? `login invalid until ${fmtTime(b.until)}`
      : b.reason === 'cooldown' ? `cooling down until ${fmtTime(b.until)}`
        : b.reason === 'threshold' ? `paused (5h ≥ ${threshold}%) until ${fmtTime(b.until)}` : 'ok'
    const models = Object.entries(s.modelCooldown || {}).filter(([, t]) => t > now).map(([m, t]) => `${m} at capacity until ${fmtTime(t)}`)
    lines.push(`- ${account.name}${account.priority ? ` (priority ${account.priority})` : ''}: 5h ${pct(u.used5h)} (resets ${u.reset5h ? hhmm(u.reset5h) : 'window not open'}); 7d ${pct(u.used7d)}; running ${busy(account.name)}/${maxPer}; ${why}${models.length ? `; model cooldown: ${models.join(', ')}` : ''}; data ${age}`)
  }
  return lines.join('\n')
}

export function homeExists(home) {
  return existsSync(join(home, 'auth.json'))
}
