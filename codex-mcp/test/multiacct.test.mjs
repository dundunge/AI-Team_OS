// Tests for the Codex bridge's multi-account scheduling.
// Fake codex only (fake-codex.mjs), fake account homes under /tmp; never touches ~/.codex*.
// Run: node --test codex-mcp/test/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  parseAccounts, rankAccounts, compareAccounts, lastRateLimits, readSessionSnapshot, classifyError, quotaResetAt,
  stateStore, scrub, usageLine, snapshotFromWham, markQuota, markAuth, markCapacity, statusLines,
} from '../accounts.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const SERVER = resolve(here, '../server.mjs')
const FAKE = join(here, 'fake-codex.sh')
const BASE = '/tmp/codex-multiacct-test'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const nowSec = () => Math.round(Date.now() / 1000)
const encodeFixture = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url')
const FAKE_TOKEN = [encodeFixture({ alg: 'HS256' }), encodeFixture({ fake: true }), 'fakesignature123'].join('.')
const FAKE_EMAIL = 'tester.account@example.org'

// ---------- fixtures ----------

let caseNo = 0
function setup(names = ['a1', 'a2', 'a3'], extraEnv = {}) {
  const dir = join(BASE, `case-${process.pid}-${++caseNo}`)
  rmSync(dir, { recursive: true, force: true })
  const homes = {}
  for (const n of [...names, 'relay']) {
    const h = join(dir, `.codex-${n}`)
    mkdirSync(h, { recursive: true })
    writeFileSync(join(h, 'auth.json'), JSON.stringify({ tokens: { access_token: FAKE_TOKEN, account_id: `acct-${n}`, id_token: FAKE_TOKEN }, email: FAKE_EMAIL }))
    writeFileSync(join(h, 'config.toml'), '# fake\n')
    homes[n] = h
  }
  const jobs = join(dir, 'jobs')
  const work = join(dir, 'work')
  mkdirSync(jobs, { recursive: true })
  mkdirSync(work, { recursive: true })
  const log = join(dir, 'fake.log')
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, FAKE_NODE: process.execPath, FAKE_LOG: log, FAKE_ARGS: join(dir, 'fake.args'), FAKE_SPAN: join(dir, 'fake.span'),
    CODEX_CLI_PATH: FAKE, CODEX_HOME: homes.relay, AI_JOBS_DIR: jobs, CODEX_DEFAULT_CWD: work,
    CODEX_ACCOUNTS: names.map((n) => homes[n]).join(','), CODEX_WHAM_URL: 'off', CODEX_ACCOUNT_WAIT_POLL_MS: '300',
    ...extraEnv,
  }
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k]
  return { dir, homes, jobs, work, log, env, statePath: join(jobs, '_codex_accounts.json') }
}
const fake = (home, cfg) => writeFileSync(join(home, 'fake.json'), JSON.stringify(cfg))
const runs = (log) => { try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => { const [acct, thread, kind] = l.split(' '); return { acct, thread, kind } }) } catch { return [] } }
const models = (log) => readFileSync(log, 'utf8').trim().split('\n').map((l) => `${l.split(' ')[0]} ${l.split(' ')[4]}`)
const readState = (p) => JSON.parse(readFileSync(p, 'utf8'))
const seed = (p, accounts, sessions = {}) => writeFileSync(p, JSON.stringify({ accounts, sessions }))

// Minimal MCP stdio client.
function server(env) {
  const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  let buf = ''
  let next = 1
  const waiting = new Map()
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (c) => {
    buf += c
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1)
      let m; try { m = JSON.parse(line) } catch { continue }
      if (m.id !== undefined && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id) }
    }
  })
  const rpc = (method, params) => new Promise((ok) => { const id = next++; waiting.set(id, ok); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`) })
  return {
    rpc,
    async call(name, args) { const m = await rpc('tools/call', { name, arguments: args }); return m.result?.content?.[0]?.text || JSON.stringify(m) },
    close() { child.stdin.end(); child.kill() },
  }
}
const idOf = (t) => t.match(/codex-\d{8}-\d{6}-[0-9a-f]{6}/)?.[0]
async function finish(s, id, ms = 60_000) {
  const end = Date.now() + ms
  for (;;) {
    const t = await s.call('codex_wait', { job_id: id, timeoutSec: 5 })
    if (!/Not finished after waiting/.test(t)) return t
    if (Date.now() > end) throw new Error(`job ${id} did not finish:\n${t}`)
  }
}
async function job(s, args) {
  const id = idOf(await s.call('codex_start', { task: 'test task', ...args }))
  assert.ok(id, 'start returned a job id')
  return id
}
const status = (jobs, id) => JSON.parse(readFileSync(join(jobs, id, 'status.json'), 'utf8'))

// ---------- 1. ordering ----------

test('1 排序：窗口已开、重置早的先用；没开窗的排最后；重置时间相同比 7 天用量', () => {
  const now = Date.now()
  const t = Math.round(now / 1000)
  const accts = parseAccounts('a1,a2,a3,a4', '/h')
  const state = { accounts: {
    a1: { usage: { used5h: 20, reset5h: t + 7200, used7d: 10, reset7d: t + 86400 } },
    a2: { usage: { used5h: 50, reset5h: t + 1800, used7d: 40, reset7d: t + 86400 } },
    a3: { usage: { used5h: 0, reset5h: null, used7d: 0 } }, // window not opened
    a4: { usage: { used5h: 30, reset5h: t + 1800, used7d: 20, reset7d: t + 86400 } }, // same reset as a2, less 7d
  }, sessions: {} }
  assert.deepEqual(rankAccounts(accts, state, { now }).usable.map((a) => a.name), ['a4', 'a2', 'a1', 'a3'])
  // A window whose reset time has passed counts as not opened (goes last, with 0 %).
  state.accounts.a4.usage.reset5h = t - 10
  const order = rankAccounts(accts, state, { now }).usable.map((a) => a.name)
  assert.deepEqual(order.slice(0, 2), ['a2', 'a1'])
  assert.deepEqual(order.slice(2).sort(), ['a3', 'a4'])
  // Manual priority wins over everything.
  const pri = parseAccounts('a1,a2,a3:5,a4', '/h')
  assert.equal(rankAccounts(pri, state, { now }).usable[0].name, 'a3')
  // Index breaks a full tie.
  assert.ok(compareAccounts({ account: accts[0], state: {} }, { account: accts[1], state: {} }, now) < 0)
})

test('1b 实际派单按排序走：窗口最早重置的账号接单，回复带账号行', async () => {
  const c = setup()
  const t = nowSec()
  seed(c.statePath, {
    a1: { usage: { used5h: 20, reset5h: t + 7200, used7d: 10, reset7d: t + 86400, updatedAt: Date.now() } },
    a2: { usage: { used5h: 40, reset5h: t + 1200, used7d: 30, reset7d: t + 86400, updatedAt: Date.now() } },
    a3: {},
  })
  fake(c.homes.a2, { used5h: 47, reset5h: t + 1200, used7d: 31 })
  const s = server(c.env)
  try {
    const text = await finish(s, await job(s, {}))
    assert.deepEqual(runs(c.log).map((r) => r.acct), ['a2'])
    assert.doesNotMatch(readFileSync(c.env.FAKE_ARGS, 'utf8'), /mcp_servers\.dsh/, 'account homes without that MCP get no disable flag')
    assert.match(text, /\[codex-mcp\] account: a2; 5h: 40%→47% \(resets [\d:]+\); 7d: 30%→31%/)
    const st = readState(c.statePath)
    assert.equal(st.accounts.a2.usage.used5h, 47)
    const thread = runs(c.log)[0].thread
    assert.equal(st.sessions[thread].account, 'a2')
    const res = JSON.parse(readFileSync(join(c.jobs, idOf(text) || readdirSync(c.jobs).find((n) => n.startsWith('codex-')), 'result.json'), 'utf8'))
    assert.equal(res.meta.account, 'a2')
  } finally { s.close() }
})

// ---------- 2. filtering ----------

test('2 过滤：冷却中、凭据失效、过阈值、并发已满的都不选', () => {
  const now = Date.now()
  const t = Math.round(now / 1000)
  const accts = parseAccounts('a1,a2,a3,a4,a5', '/h')
  const state = { accounts: {
    a1: { cooldownUntil: now + 60_000 },
    a2: { authInvalidUntil: now + 60_000 },
    a3: { usage: { used5h: 90, reset5h: t + 600 } },
    a4: {},
    a5: { usage: { used5h: 89.9, reset5h: t + 600 } },
  }, sessions: {} }
  const r = rankAccounts(accts, state, { now, threshold: 90, full: (n) => n === 'a4' })
  assert.deepEqual(r.usable.map((a) => a.name), ['a5'])
  assert.deepEqual(Object.fromEntries(r.blocked.map((b) => [b.account.name, b.reason])), { a1: 'cooldown', a2: 'auth', a3: 'threshold', a4: 'busy' })
  // Over the threshold but the window has reset: usable again.
  state.accounts.a3.usage.reset5h = t - 1
  assert.ok(rankAccounts(accts, state, { now, threshold: 90 }).usable.some((a) => a.name === 'a3'))
  // 7-day usage has no pause line.
  state.accounts.a5.usage.used7d = 99
  assert.ok(rankAccounts(accts, state, { now, threshold: 90 }).usable.some((a) => a.name === 'a5'))
})

test('2b 并发：每账号上限 4，同时派 6 单 → 排第一的账号先满 4 单，剩下 2 单给下一个', async () => {
  const c = setup()
  const t = nowSec()
  seed(c.statePath, {
    a1: { usage: { used5h: 10, reset5h: t + 9000, used7d: 10, updatedAt: Date.now() } },
    a2: { usage: { used5h: 10, reset5h: t + 1000, used7d: 10, updatedAt: Date.now() } },
    a3: { usage: { used5h: 10, reset5h: t + 5000, used7d: 10, updatedAt: Date.now() } },
  })
  for (const n of ['a1', 'a2', 'a3']) fake(c.homes[n], { sleep: 15, used5h: 11, reset5h: { a1: t + 9000, a2: t + 1000, a3: t + 5000 }[n] })
  const s = server(c.env)
  try {
    const ids = []
    for (let i = 0; i < 6; i++) ids.push(await job(s, { task: `job ${i}` }))
    for (const id of ids) await finish(s, id)
    const count = {}
    for (const r of runs(c.log)) count[r.acct] = (count[r.acct] || 0) + 1
    assert.deepEqual(count, { a2: 4, a3: 2 })
    // Never more than 4 at once on one account.
    const live = {}
    let peak = 0
    const ev = readFileSync(c.env.FAKE_SPAN, 'utf8').trim().split('\n').map((l) => l.split(' ')).sort((x, y) => Number(x[2]) - Number(y[2]) || (x[1] === 'end' ? -1 : 1))
    for (const [acct, what] of ev) { live[acct] = (live[acct] || 0) + (what === 'start' ? 1 : -1); peak = Math.max(peak, live[acct]) }
    assert.equal(peak, 4)
    const list = await s.call('codex_result', {})
    assert.match(list, /## Codex accounts/)
    assert.match(list, /- a2: 5h 11% .*running 0\/4; ok/)
  } finally { s.close() }
})

// ---------- 3. 429 ----------

test('3a 429：按 resets_at 冷却；还没写文件 → 换下一个账号重跑', async () => {
  const c = setup()
  const t = nowSec()
  seed(c.statePath, {
    a1: { usage: { used5h: 10, reset5h: t + 9000, updatedAt: Date.now() } },
    a2: { usage: { used5h: 60, reset5h: t + 1000, updatedAt: Date.now() } },
    a3: { usage: { used5h: 10, reset5h: t + 5000, updatedAt: Date.now() } },
  })
  fake(c.homes.a2, { mode: '429', used5h: 100, reset5h: t + 1000 })
  fake(c.homes.a3, { used5h: 12, reset5h: t + 5000 })
  const s = server(c.env)
  try {
    const text = await finish(s, await job(s, {}))
    assert.deepEqual(runs(c.log).map((r) => r.acct), ['a2', 'a3'])
    assert.match(text, /account a2 hit its usage limit .*retried on the next account/)
    assert.match(text, /\[codex-mcp\] account: a3/)
    assert.doesNotMatch(text, /^Codex exited/m)
    const st = readState(c.statePath)
    assert.equal(st.accounts.a2.cooldownUntil, (t + 1000) * 1000)
    assert.equal(st.accounts.a2.lastError.kind, 'quota')
  } finally { s.close() }
})

test('3b 429：已经写了文件 → 判失败、不换号，回复写明账号、文件、恢复时间', async () => {
  const c = setup()
  const t = nowSec()
  seed(c.statePath, {
    a1: { usage: { used5h: 10, reset5h: t + 9000, updatedAt: Date.now() } },
    a2: { usage: { used5h: 60, reset5h: t + 1000, updatedAt: Date.now() } },
    a3: {},
  })
  fake(c.homes.a2, { mode: 'write429', used5h: 100, reset5h: t + 1000 })
  const s = server(c.env)
  try {
    const id = await job(s, {})
    const text = await finish(s, id)
    assert.deepEqual(runs(c.log).map((r) => r.acct), ['a2'])
    assert.equal(status(c.jobs, id).state, 'failed')
    assert.match(text, /Account a2 hit its usage limit/)
    assert.match(text, /written-by-a2\.txt/)
    assert.match(text, /Earliest recovery of a2: /)
    assert.ok(readState(c.statePath).accounts.a2.cooldownUntil > Date.now())
  } finally { s.close() }
})

test('3c 429 解析：resets_at、try again in、快照的 5h 重置时间、默认 1 小时', () => {
  const now = Date.now()
  const t = Math.round(now / 1000)
  assert.equal(quotaResetAt(null, `{"resets_at": ${t + 500}}`, now), (t + 500) * 1000)
  assert.equal(quotaResetAt(null, 'Please try again in 2h 5m', now), now + 125 * 60_000)
  assert.equal(quotaResetAt({ used5h: 100, reset5h: t + 900, used7d: 20, reset7d: t + 9e5 }, 'usage limit', now), (t + 900) * 1000)
  assert.equal(quotaResetAt({ used5h: 30, reset5h: t + 900, used7d: 100, reset7d: t + 9e5 }, 'usage limit', now), (t + 9e5) * 1000)
  assert.equal(quotaResetAt(null, 'usage limit', now), now + 3600_000)
  assert.equal(classifyError("You've hit your usage limit"), 'quota')
  assert.equal(classifyError('HTTP 429 Too Many Requests'), 'quota')
  assert.equal(classifyError('401 Unauthorized'), 'auth')
  assert.equal(classifyError('refresh token expired; please log in again'), 'auth')
  assert.equal(classifyError('sandbox denied write'), '')
})

// ---------- 4. 401 ----------

test('4 401：标成凭据失效（6 小时），回复点名是哪个账号，没写文件就换号', async () => {
  const c = setup()
  const t = nowSec()
  seed(c.statePath, {
    a1: { usage: { used5h: 10, reset5h: t + 9000, updatedAt: Date.now() } },
    a2: { usage: { used5h: 10, reset5h: t + 1000, updatedAt: Date.now() } },
    a3: { usage: { used5h: 10, reset5h: t + 5000, updatedAt: Date.now() } },
  })
  fake(c.homes.a2, { mode: '401' })
  const s = server(c.env)
  try {
    const text = await finish(s, await job(s, {}))
    assert.match(text, /account a2 login is no longer valid \(401; paused 6 h, run `codex login` for a2\)/)
    assert.deepEqual(runs(c.log).map((r) => r.acct), ['a2', 'a3'])
    const a2 = readState(c.statePath).accounts.a2
    assert.ok(Math.abs(a2.authInvalidUntil - (Date.now() + 6 * 3600_000)) < 60_000)
    assert.equal(a2.lastError.kind, 'auth')
    // Next job skips a2.
    await finish(s, await job(s, {}))
    assert.equal(runs(c.log).at(-1).acct, 'a3')
  } finally { s.close() }
})

// ---------- 5. rework ----------

test('5a 返工带 sessionId：回到原账号续接；原账号冷却时（wait）等它恢复，不换号', async () => {
  const c = setup(['a1', 'a2', 'a3'], { CODEX_ACCOUNTS_FALLBACK: 'wait' })
  const t = nowSec()
  seed(c.statePath, {
    a1: { usage: { used5h: 10, reset5h: t + 1000, updatedAt: Date.now() } },
    a2: { usage: { used5h: 10, reset5h: t + 5000, updatedAt: Date.now() } },
    a3: { usage: { used5h: 10, reset5h: t + 9000, updatedAt: Date.now() } },
  })
  for (const n of ['a1', 'a2', 'a3']) fake(c.homes[n], { used5h: 11, reset5h: { a1: t + 1000, a2: t + 5000, a3: t + 9000 }[n] })
  const s = server(c.env)
  try {
    const first = await finish(s, await job(s, {}))
    const sid = first.match(/sessionId: (\S+)/)[1]
    assert.equal(runs(c.log)[0].acct, 'a1')
    // a1 cools down; a rework for its session waits instead of moving.
    const st = readState(c.statePath)
    st.accounts.a1.cooldownUntil = Date.now() + 3_000
    writeFileSync(c.statePath, JSON.stringify(st))
    const id = await job(s, { sessionId: sid })
    await sleep(1_500)
    assert.equal(runs(c.log).length, 1, 'nothing ran while a1 cools down')
    assert.match(status(c.jobs, id).progress?.note || '', /waiting for a1/)
    const text = await finish(s, id)
    const r = runs(c.log)
    assert.equal(r.length, 2)
    assert.deepEqual([r[1].acct, r[1].thread, r[1].kind], ['a1', sid, 'resume'])
    assert.match(text, /account: a1/)
  } finally { s.close() }
})

test('5b 返工：原账号用不了且回退方式是 fail → 直接报错写明恢复时间，不换号', async () => {
  const c = setup(['a1', 'a2'], { CODEX_ACCOUNTS_FALLBACK: 'fail' })
  const until = Date.now() + 40 * 60_000
  seed(c.statePath, { a1: { cooldownUntil: until }, a2: {} }, { 'thread-old-1': { account: 'a1', at: Date.now() } })
  const s = server(c.env)
  try {
    const id = await job(s, { sessionId: 'thread-old-1' })
    const text = await finish(s, id)
    assert.equal(status(c.jobs, id).state, 'failed')
    assert.equal(runs(c.log).length, 0)
    assert.match(text, /a1: cooldown until/)
    assert.match(text, /This sessionId belongs to a1; to go on elsewhere, start again without sessionId/)
  } finally { s.close() }
})

test('5c 返工：relay 回退方式在返工时也只当 wait；不认识的 sessionId 照旧走中转', async () => {
  const c = setup(['a1'])
  seed(c.statePath, { a1: { cooldownUntil: Date.now() + 2_000 } }, { 'thread-a1': { account: 'a1', at: Date.now() } })
  const s = server(c.env)
  try {
    const t1 = await finish(s, await job(s, { sessionId: 'thread-a1' }))
    assert.deepEqual(runs(c.log).map((r) => `${r.acct} ${r.kind}`), ['a1 resume'])
    assert.match(t1, /account: a1/)
    const t2 = await finish(s, await job(s, { sessionId: 'thread-from-relay' }))
    assert.deepEqual(runs(c.log).at(-1), { acct: 'relay', thread: 'thread-from-relay', kind: 'resume' })
    assert.match(t2, /account: relay/)
  } finally { s.close() }
})

// ---------- 6. fallbacks ----------

const allBlocked = (p) => seed(p, {
  a1: { cooldownUntil: Date.now() + 2_500 },
  a2: { authInvalidUntil: Date.now() + 3600_000 },
  a3: { usage: { used5h: 95, reset5h: nowSec() + 3600, updatedAt: Date.now() } },
})

test('6a 回退 relay（默认）：三个都用不了 → 走原来的 CODEX_HOME', async () => {
  const c = setup()
  allBlocked(c.statePath)
  const s = server(c.env)
  try {
    const text = await finish(s, await job(s, {}))
    assert.deepEqual(runs(c.log).map((r) => r.acct), ['relay'])
    assert.match(text, /no Codex account free: a1: cooldown until .*a2: auth until .*a3: threshold until .*fell back to the relay/)
    assert.match(text, /\[codex-mcp\] account: relay/)
  } finally { s.close() }
})

test('6b 回退 wait：排队，等最早恢复的账号', async () => {
  const c = setup(['a1', 'a2', 'a3'], { CODEX_ACCOUNTS_FALLBACK: 'wait' })
  allBlocked(c.statePath)
  const s = server(c.env)
  try {
    const id = await job(s, {})
    await sleep(1_200)
    assert.equal(runs(c.log).length, 0)
    assert.match(status(c.jobs, id).progress?.note || '', /waiting for an account/)
    const text = await finish(s, id)
    assert.deepEqual(runs(c.log).map((r) => r.acct), ['a1'])
    assert.match(text, /account: a1/)
  } finally { s.close() }
})

test('6c 回退 fail：直接失败并说明最早什么时候恢复', async () => {
  const c = setup(['a1', 'a2', 'a3'], { CODEX_ACCOUNTS_FALLBACK: 'fail' })
  allBlocked(c.statePath)
  const s = server(c.env)
  try {
    const id = await job(s, {})
    const text = await finish(s, id)
    assert.equal(status(c.jobs, id).state, 'failed')
    assert.equal(runs(c.log).length, 0)
    assert.match(text, /No Codex account can take this job now .*Earliest recovery: \d/)
  } finally { s.close() }
})

// ---------- 7. reading rate_limits ----------

test('7 从会话 jsonl 读 rate_limits；读不到或格式不对不出错', () => {
  const dir = join(BASE, `rl-${process.pid}`)
  rmSync(dir, { recursive: true, force: true })
  const d = join(dir, 'sessions', '2026', '10', '27')
  mkdirSync(d, { recursive: true })
  const good = { type: 'event_msg', payload: { type: 'token_count', rate_limits: { limit_id: 'codex', primary: { used_percent: 14.0, window_minutes: 300, resets_at: 1793068802 }, secondary: { used_percent: 24.0, window_minutes: 10080, resets_at: 1793604950 }, credits: null } } }
  const other = { type: 'event_msg', payload: { rate_limits: { limit_id: 'something_else', primary: { used_percent: 99 } } } }
  writeFileSync(join(d, 'rollout-2026-10-27T01-00-00-abc-123.jsonl'), [JSON.stringify(good), '{broken json "rate_limits"', JSON.stringify(other), JSON.stringify({ payload: { rate_limits: null } })].join('\n'))
  const snap = readSessionSnapshot(dir, 'abc-123')
  assert.equal(snap.used5h, 14)
  assert.equal(snap.reset5h, 1793068802)
  assert.equal(snap.used7d, 24)
  assert.equal(snap.reset7d, 1793604950)
  assert.equal(readSessionSnapshot(dir, 'no-such-thread'), null)
  assert.equal(readSessionSnapshot('/nonexistent/home', 'abc-123'), null)
  assert.equal(readSessionSnapshot(dir, '../../etc'), null)
  assert.equal(lastRateLimits('garbage\n{"rate_limits": 5}\n{"payload":{"rate_limits":{"primary":"x"}}}'), null)
  assert.equal(lastRateLimits(''), null)
  // wham/usage shape (codex2api proxy/usage_wham.go)
  const w = snapshotFromWham({ rate_limit: { primary_window: { used_percent: 31, reset_at: 1793068802 }, secondary_window: { used_percent: '18', reset_after_seconds: 100 } } }, 1793000000_000)
  assert.deepEqual([w.used5h, w.reset5h, w.used7d, w.reset7d], [31, 1793068802, 18, 1793000100])
  assert.equal(snapshotFromWham({ nope: 1 }), null)
})

// ---------- 8. concurrent state writes ----------

test('8 两个进程同时更新状态文件：数据不会写乱', () => {
  const dir = join(BASE, `lock-${process.pid}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'state.json')
  const script = `
    import { stateStore } from ${JSON.stringify(resolve(here, '../accounts.mjs'))}
    const s = stateStore(${JSON.stringify(path)})
    const me = process.argv[1]
    for (let i = 0; i < 150; i++) s.update((st) => {
      const a = (st.accounts.counter ||= { n: 0 }); a.n += 1
      st.accounts[me + '-' + i] = { at: i }
    })`
  const kids = [0, 1].map((k) => spawn(process.execPath, ['--input-type=module', '-e', script, `w${k}`], { stdio: 'inherit' }))
  return Promise.all(kids.map((k) => new Promise((ok) => k.on('exit', ok)))).then((codes) => {
    assert.deepEqual(codes, [0, 0])
    const st = stateStore(path).read()
    assert.equal(st.accounts.counter.n, 300)
    assert.equal(Object.keys(st.accounts).length, 301)
    assert.ok(!existsSync(`${path}.lock`))
  })
})

// ---------- 9. no tokens / e-mails ----------

test('9 回复、状态文件、result.json 里搜不到令牌和邮箱（含 wham/usage 查询）', async () => {
  let seenAuth = ''
  const wham = createServer((req, res) => {
    seenAuth = req.headers.authorization || ''
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ email: FAKE_EMAIL, rate_limit: { primary_window: { used_percent: 33, reset_at: nowSec() + 3000 }, secondary_window: { used_percent: 7, reset_at: nowSec() + 90000 } } }))
  })
  await new Promise((ok) => wham.listen(0, '127.0.0.1', ok))
  const c = setup(['a1'], { CODEX_WHAM_URL: `http://127.0.0.1:${wham.address().port}/wham/usage` })
  fake(c.homes.a1, { leak: true })
  const s = server(c.env)
  try {
    const id = await job(s, {})
    const text = await finish(s, id)
    assert.equal(seenAuth, `Bearer ${FAKE_TOKEN}`, 'wham/usage was asked with the account token')
    const files = [text, readFileSync(c.statePath, 'utf8'), readFileSync(join(c.jobs, id, 'result.json'), 'utf8'), readFileSync(join(c.jobs, id, 'final.md'), 'utf8'), await s.call('codex_result', {})]
    for (const f of files) {
      assert.ok(!f.includes(FAKE_TOKEN) && !f.includes('fakesignature123'), 'no account token')
      assert.ok(!f.includes(FAKE_EMAIL), 'no account e-mail')
      assert.doesNotMatch(f, /someone@example\.com|eyJhbGciOiJIUzI1NiJ9\.|abcdefghijklmnopqrstuvwxyz0123/)
    }
    assert.match(text, /\[email\]/)
    assert.match(text, /\[token\]/)
    assert.equal(readState(c.statePath).accounts.a1.usage.source, 'session') // wham first, then the run's own log
  } finally { s.close(); wham.close() }
})

test('9b 工具函数：scrub 去掉邮箱和令牌形状的串；账号行只写编号', () => {
  assert.equal(scrub('mail a.b@c.io key sk-abcdefghijklmnopqrstu Bearer abcdefghijklmnopqr0'), 'mail [email] key [token] Bearer [token]')
  assert.match(usageLine('acc2', { used5h: 31, used7d: 18 }, { used5h: 38, reset5h: nowSec() + 60, used7d: 19 }), /^\[codex-mcp\] account: acc2; 5h: 31%→38% \(resets \d\d:\d\d\); 7d: 18%→19%$/)
  const st = { accounts: {}, sessions: {} }
  markQuota(st, 'x', Date.now() + 5000, 'm')
  markAuth(st, 'y', 'm')
  assert.equal(st.accounts.x.lastError.kind, 'quota')
  assert.equal(st.accounts.y.lastError.kind, 'auth')
})

// ---------- off switch ----------

test('关闭：不设 CODEX_ACCOUNTS → 和原来一样（不建状态文件、不加账号行、并发仍是 CODEX_MAX_CONCURRENT）', async () => {
  const c = setup(['a1'], { CODEX_ACCOUNTS: undefined })
  const s = server(c.env)
  try {
    const tools = await s.rpc('tools/list', {})
    assert.match(tools.result.tools[0].description, /At most 2 run at once/)
    const text = await finish(s, await job(s, {}))
    assert.deepEqual(runs(c.log).map((r) => r.acct), ['relay'])
    assert.doesNotMatch(text, /\[codex-mcp\] account:/)
    assert.ok(!existsSync(c.statePath))
    assert.doesNotMatch(await s.call('codex_result', {}), /Codex accounts/)
    // Same args as before: the relay still gets the MCP disable flags.
    const args = readFileSync(c.env.FAKE_ARGS, 'utf8')
    assert.match(args, /mcp_servers\.dsh\.enabled=false/)
  } finally { s.close() }
})

test('开启后总并发 = 每账号并发 × 账号数 + 中转并发', async () => {
  const c = setup(['a1', 'a2', 'a3'], { CODEX_ACCOUNT_MAX_CONCURRENT: '4', CODEX_MAX_CONCURRENT: '2' })
  const s = server(c.env)
  try {
    const tools = await s.rpc('tools/list', {})
    assert.match(tools.result.tools[0].description, /At most 14 run at once/)
  } finally { s.close() }
})

// ---------- 10. model at capacity ----------

const threeOpen = (p) => {
  const t = nowSec()
  seed(p, {
    a1: { usage: { used5h: 10, reset5h: t + 1000, updatedAt: Date.now() } },
    a2: { usage: { used5h: 10, reset5h: t + 5000, updatedAt: Date.now() } },
    a3: { usage: { used5h: 10, reset5h: t + 9000, updatedAt: Date.now() } },
  })
}

test('10a 满载分类：Selected model is at capacity 单独算一类，不当 429/401', () => {
  assert.equal(classifyError('Selected model is at capacity. Please try a different model.'), 'capacity')
  assert.equal(classifyError('{"error":{"type":"server_is_overloaded"}}'), 'capacity')
  assert.equal(classifyError('HTTP 429 usage limit'), 'quota')
})

test('10b 只冷却这个账号上的这个模型：同账号其他模型照常可选，状态和 codex_result 看得到', () => {
  const now = Date.now()
  const accts = parseAccounts('a1,a2', '/h')
  const st = { accounts: {}, sessions: {} }
  markCapacity(st, 'a1', 'gpt-6.1-sol', now + 600_000, 'Selected model is at capacity', now)
  assert.deepEqual(st.accounts.a1.modelCooldown, { 'gpt-6.1-sol': now + 600_000 })
  assert.equal(st.accounts.a1.lastError.kind, 'capacity')
  assert.deepEqual(rankAccounts(accts, st, { now, model: 'gpt-6.1-sol' }).usable.map((a) => a.name), ['a2'])
  const blocked = rankAccounts(accts, st, { now, model: 'gpt-6.1-sol' }).blocked[0]
  assert.equal(blocked.reason, 'model gpt-6.1-sol at capacity')
  assert.deepEqual(rankAccounts(accts, st, { now, model: 'gpt-6.1-terra' }).usable.map((a) => a.name), ['a1', 'a2'])
  assert.deepEqual(rankAccounts(accts, st, { now }).usable.map((a) => a.name), ['a1', 'a2'])
  assert.match(statusLines(accts, st, { now }), /a1: .*model cooldown: gpt-6\.1-sol at capacity until/)
  // Cooldown over: usable again.
  assert.deepEqual(rankAccounts(accts, st, { now: now + 600_001, model: 'gpt-6.1-sol' }).usable.map((a) => a.name), ['a1', 'a2'])
})

test('10c 满载、还没写东西 → 冷却该模型（默认 10 分钟）并换下一个账号重跑；下一单同模型跳过、别的模型仍用原账号', async () => {
  const c = setup()
  threeOpen(c.statePath)
  fake(c.homes.a1, { models: { 'gpt-6.1-sol': 'capacity' } })
  const s = server(c.env)
  try {
    const text = await finish(s, await job(s, { model: 'gpt-6.1-sol' }))
    assert.deepEqual(models(c.log), ['a1 gpt-6.1-sol', 'a2 gpt-6.1-sol'])
    assert.match(text, /account a1 reported model gpt-6\.1-sol at capacity .*other models stay usable\) before writing anything; retried on the next account/)
    assert.match(text, /\[codex-mcp\] account: a2/)
    const a1 = readState(c.statePath).accounts.a1
    assert.ok(Math.abs(a1.modelCooldown['gpt-6.1-sol'] - (Date.now() + 600_000)) < 30_000)
    assert.equal(a1.cooldownUntil, undefined, 'the account itself does not cool down')
    await finish(s, await job(s, { model: 'gpt-6.1-sol' }))
    await finish(s, await job(s, { model: 'gpt-6.1-terra' }))
    assert.deepEqual(models(c.log).slice(2), ['a2 gpt-6.1-sol', 'a1 gpt-6.1-terra'])
    assert.match(await s.call('codex_result', {}), /- a1: .*model cooldown: gpt-6\.1-sol at capacity until/)
  } finally { s.close() }
})

test('10d 满载但已经写了东西 → 判失败、不换号', async () => {
  const c = setup()
  threeOpen(c.statePath)
  fake(c.homes.a1, { mode: 'writecapacity' })
  const s = server(c.env)
  try {
    const id = await job(s, { model: 'gpt-6-luna' })
    const text = await finish(s, id)
    assert.equal(status(c.jobs, id).state, 'failed')
    assert.deepEqual(models(c.log), ['a1 gpt-6-luna'])
    assert.match(text, /Account a1 reported model gpt-6-luna at capacity/)
    assert.match(text, /written-by-a1\.txt/)
    assert.match(text, /Earliest recovery of a1 for gpt-6-luna: /)
  } finally { s.close() }
})

test('10e 所有账号上这个模型都满载 → 按 CODEX_ACCOUNTS_FALLBACK 回退（relay / fail）', async () => {
  for (const fb of ['relay', 'fail']) {
    const c = setup(['a1', 'a2', 'a3'], { CODEX_ACCOUNTS_FALLBACK: fb })
    threeOpen(c.statePath)
    for (const n of ['a1', 'a2', 'a3']) fake(c.homes[n], { models: { 'gpt-6.1-sol': 'capacity' } })
    const s = server(c.env)
    try {
      const id = await job(s, { model: 'gpt-6.1-sol' })
      const text = await finish(s, id)
      if (fb === 'relay') {
        assert.deepEqual(models(c.log), ['a1 gpt-6.1-sol', 'a2 gpt-6.1-sol', 'a3 gpt-6.1-sol', 'relay gpt-6.1-sol'])
        assert.match(text, /a1: model gpt-6\.1-sol at capacity until .*fell back to the relay/)
      } else {
        assert.equal(models(c.log).length, 3)
        assert.equal(status(c.jobs, id).state, 'failed')
        assert.match(text, /No Codex account can take this job now \(.*model gpt-6\.1-sol at capacity/)
      }
    } finally { s.close() }
  }
})
