// Tests for the Claude Code bridge's multi-account scheduling (`claude-mcp`).
// Uses fake claude CLI (fake-claude.sh) and fake dirs under /tmp; never touches real ~/.claude or CASE.
// Run: node --test "AI Team/claude-mcp/test/"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  sha256, discoverCaseAccounts, parseAccounts, resolveAccount, rankAccounts, compareAccounts, blockReason, shortAccountName,
  snapshotFromRateLimitEvent, mergeSnapshots, readCachedUsage, probeAccountUsage,
  findSessionFile, classifyError, quotaResetAt, stateStore, scrub, usageLine,
  markQuota, markAuth, markCapacity, statusLines, isoToSec,
} from '../accounts.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const SERVER = resolve(here, '../server.mjs')
const FAKE = join(here, 'fake-claude.sh')
const BASE = '/tmp/claude-multiacct-test'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const nowSec = () => Math.round(Date.now() / 1000)

let caseNo = 0
function setup(names = ['a1', 'a2', 'a3'], extraEnv = {}) {
  const dir = join(BASE, `case-${process.pid}-${++caseNo}`)
  rmSync(dir, { recursive: true, force: true })
  const homes = {}
  for (const n of names) {
    const h = join(dir, `.claude-${n}`)
    mkdirSync(h, { recursive: true })
    writeFileSync(join(h, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: `uuid-${n}`, organizationUuid: `org-${n}` },
    }))
    homes[n] = h
  }
  const jobs = join(dir, 'jobs')
  const work = join(dir, 'work')
  mkdirSync(jobs, { recursive: true })
  mkdirSync(work, { recursive: true })
  const log = join(dir, 'fake.log')
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    FAKE_NODE: process.execPath,
    FAKE_LOG: log,
    FAKE_ARGS: join(dir, 'fake.args'),
    FAKE_ENV: join(dir, 'fake.env'),
    FAKE_SPAN: join(dir, 'fake.span'),
    CLAUDE_CLI_PATH: FAKE,
    CLAUDE_CASE_DIR: join(dir, 'no-case'),
    AI_JOBS_DIR: jobs,
    CLAUDE_DEFAULT_CWD: work,
    CLAUDE_ACCOUNTS: names.map((n) => homes[n]).join(','),
    CLAUDE_REQUIRE_ACCOUNT: '0',
    CLAUDE_USAGE_PROBE: 'off',
    CLAUDE_ACCOUNT_WAIT_POLL_MS: '250',
    ...extraEnv,
  }
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k]
  return { dir, homes, jobs, work, log, env, statePath: join(jobs, '_claude_accounts.json') }
}

function setupCaseFixture(extraEnv = {}) {
  const dir = join(BASE, `case-layout-${process.pid}-${++caseNo}`)
  rmSync(dir, { recursive: true, force: true })
  const caseDir = join(dir, 'CASE')
  const accounts = []
  const cliDirs = {}
  const rawIds = [
    { id: 'case-id-1', email: 'secret.alpha@example.com', used5h: 15, used7d: 10, offset5h: 3600 },
    { id: 'case-id-2', email: 'secret.beta@example.com', used5h: 40, used7d: 25, offset5h: 900 },
    { id: 'case-id-3', email: 'secret.gamma@example.com', used5h: 5, used7d: 8, offset5h: 7200 },
  ]
  const nowMs = Date.now()
  for (let i = 0; i < rawIds.length; i++) {
    const spec = rawIds[i]
    accounts.push({ id: spec.id, name: spec.email, dir: `/fake/desktop-${i + 1}` })
    const idHash = sha256(spec.id)
    const base = join(caseDir, 'usage-monitor', idHash)
    const cli = join(base, 'cli')
    const ws = join(base, 'workspace')
    mkdirSync(cli, { recursive: true })
    mkdirSync(ws, { recursive: true })
    const acctUuid = `acct-uuid-${i + 1}`
    const orgUuid = `org-uuid-${i + 1}`
    writeFileSync(join(base, 'binding.json'), JSON.stringify({
      profile: `/fake/desktop-${i + 1}`,
      accountHash: sha256(acctUuid),
      organizationHash: sha256(orgUuid),
      revision: '1',
    }))
    writeFileSync(join(cli, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: acctUuid, organizationUuid: orgUuid },
      cachedUsageUtilization: {
        fetchedAtMs: nowMs - 60_000,
        accountUuid: acctUuid,
        utilization: {
          five_hour: { utilization: spec.used5h, resets_at: new Date(nowMs + spec.offset5h * 1000).toISOString() },
          seven_day: { utilization: spec.used7d, resets_at: new Date(nowMs + 5 * 86400_000).toISOString() },
        },
      },
    }))
    writeFileSync(join(cli, 'fake.json'), JSON.stringify({
      label: `acc${i + 1}`,
      used5h: spec.used5h + 2,
      reset5h: Math.round((nowMs + spec.offset5h * 1000) / 1000),
      used7d: spec.used7d,
      reset7d: Math.round((nowMs + 5 * 86400_000) / 1000),
    }))
    cliDirs[`acc${i + 1}`] = cli
  }
  mkdirSync(caseDir, { recursive: true })
  writeFileSync(join(caseDir, 'accounts.json'), JSON.stringify({ version: 2, accounts }))
  const jobs = join(dir, 'jobs')
  const work = join(dir, 'work')
  mkdirSync(jobs, { recursive: true })
  mkdirSync(work, { recursive: true })
  const log = join(dir, 'fake.log')
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    FAKE_NODE: process.execPath,
    FAKE_LOG: log,
    FAKE_ARGS: join(dir, 'fake.args'),
    FAKE_ENV: join(dir, 'fake.env'),
    CLAUDE_CLI_PATH: FAKE,
    CLAUDE_CASE_DIR: caseDir,
    AI_JOBS_DIR: jobs,
    CLAUDE_DEFAULT_CWD: work,
    CLAUDE_REQUIRE_ACCOUNT: '0',
    CLAUDE_USAGE_PROBE: 'off',
    CLAUDE_ACCOUNT_WAIT_POLL_MS: '250',
    ...extraEnv,
  }
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k]
  return { dir, caseDir, cliDirs, jobs, work, log, env, rawIds, statePath: join(jobs, '_claude_accounts.json') }
}

const fake = (home, cfg) => writeFileSync(join(home, 'fake.json'), JSON.stringify(cfg))
const runs = (log) => {
  try {
    return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => {
      const [acct, session, kind, cwd, model, sandbox] = l.split(' ')
      return { acct, session, kind, cwd, model, sandbox }
    })
  } catch { return [] }
}
const readState = (p) => JSON.parse(readFileSync(p, 'utf8'))
const seed = (p, accounts, sessions = {}) => writeFileSync(p, JSON.stringify({ accounts, sessions }))
const status = (jobs, id) => JSON.parse(readFileSync(join(jobs, id, 'status.json'), 'utf8'))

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
  const rpc = (method, params) => new Promise((ok) => {
    const id = next++
    waiting.set(id, ok)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
  return {
    rpc,
    async call(name, args) {
      const m = await rpc('tools/call', { name, arguments: args })
      return m.result?.content?.[0]?.text || JSON.stringify(m)
    },
    close() { child.stdin.end(); child.kill() },
  }
}

const idOf = (t) => t.match(/claude-\d{8}-\d{6}-[0-9a-f]{6}/)?.[0]
async function finish(s, id, ms = 60_000) {
  const end = Date.now() + ms
  for (;;) {
    const t = await s.call('claude_wait', { job_id: id, timeoutSec: 5 })
    if (!/Not finished after waiting/.test(t)) return t
    if (Date.now() > end) throw new Error(`job ${id} did not finish:\n${t}`)
  }
}
async function job(s, args = {}) {
  const id = idOf(await s.call('claude_start', { task: 'test task', ...args }))
  assert.ok(id, 'start returned a job id')
  return id
}

// ---------- 1. CASE auto-discovery & privacy ----------

test('1 CASE 自动发现与脱敏：邮箱变成 acc1..acc3，binding.json 哈希不匹配会被拒', async () => {
  const fx = setupCaseFixture()
  const found = discoverCaseAccounts(fx.caseDir)
  assert.deepEqual(found.map((a) => a.name), ['acc1', 'acc2', 'acc3'])
  // Corrupt acc2 binding hash -> acc2 is skipped
  const acc2Base = dirname(fx.cliDirs.acc2)
  writeFileSync(join(acc2Base, 'binding.json'), JSON.stringify({
    profile: '/fake', accountHash: 'deadbeef', organizationHash: 'deadbeef',
  }))
  assert.deepEqual(discoverCaseAccounts(fx.caseDir).map((a) => a.name), ['acc1', 'acc3'])
  // Restore valid binding and verify end-to-end CASE selection + zero email leakage
  const origBinding = {
    profile: '/fake/desktop-2',
    accountHash: sha256('acct-uuid-2'),
    organizationHash: sha256('org-uuid-2'),
  }
  writeFileSync(join(acc2Base, 'binding.json'), JSON.stringify(origBinding))

  const s = server(fx.env)
  try {
    const summary = await s.call('claude_result', {})
    assert.match(summary, /## Claude accounts/)
    assert.match(summary, /- acc2 \(pro-b · secret\.beta\): 5h 40%/)
    for (const r of fx.rawIds) assert.ok(!summary.includes(r.email), 'no raw email in status output')

    // acc2 has earliest 5h reset (900s), so it runs first
    const jid = await job(s, {})
    const text = await finish(s, jid)
    assert.deepEqual(runs(fx.log).map((r) => r.acct), ['acc2'])
    assert.match(text, /\[claude-mcp\] account: acc2; 5h: 40%→42%/)
    const stateRaw = readFileSync(fx.statePath, 'utf8')
    for (const r of fx.rawIds) {
      assert.ok(!text.includes(r.email), 'no raw email in reply')
      assert.ok(!stateRaw.includes(r.email), 'no raw email in state file')
    }
  } finally { s.close() }
})

test('1b CASE 拒绝符号链接的配置文件', () => {
  const fx = setupCaseFixture()
  const acc1Cli = fx.cliDirs.acc1
  const fakeSecret = join(fx.dir, 'evil.json')
  writeFileSync(fakeSecret, JSON.stringify({ oauthAccount: { accountUuid: 'acct-uuid-1', organizationUuid: 'org-uuid-1' } }))
  rmSync(join(acc1Cli, '.claude.json'))
  symlinkSync(fakeSecret, join(acc1Cli, '.claude.json'))
  assert.deepEqual(discoverCaseAccounts(fx.caseDir).map((a) => a.name), ['acc2', 'acc3'])
})

// ---------- 2. Three usage scales ----------

test('2 额度刻度归一化：stream rate_limit_event (0..1) 与 cache (0..100 + ISO) 与 probe 假脚本', async () => {
  const s1 = snapshotFromRateLimitEvent({
    status: 'allowed',
    unifiedWindows: {
      five_hour: { utilization: 0.27, resetsAt: 1795100000, status: 'allowed' },
      seven_day: { utilization: 0.88, resetsAt: 1795600000, status: 'allowed_warning' },
    },
  }, 1795000000_000)
  assert.deepEqual([s1.used5h, s1.reset5h, s1.used7d, s1.reset7d, s1.source], [27, 1795100000, 88, 1795600000, 'stream'])

  // Partial stream event merged with previous event
  const sPart = snapshotFromRateLimitEvent({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.31, resetsAt: 1795100000 })
  const merged = mergeSnapshots(s1, sPart)
  assert.deepEqual([merged.used5h, merged.used7d], [31, 88])

  // Cache scale: already 0..100, ISO string resets_at
  const dir = join(BASE, `scale-${process.pid}`)
  rmSync(dir, { recursive: true, force: true })
  const cli = join(dir, 'cli')
  const ws = join(dir, 'workspace')
  mkdirSync(cli, { recursive: true })
  mkdirSync(ws, { recursive: true })
  writeFileSync(join(cli, '.claude.json'), JSON.stringify({
    oauthAccount: { accountUuid: 'u1', organizationUuid: 'o1' },
    cachedUsageUtilization: {
      fetchedAtMs: 1795089641512,
      accountUuid: 'u1',
      utilization: {
        five_hour: { utilization: 0, resets_at: null },
        seven_day: { utilization: 88, resets_at: '2026-11-20T00:59:59.719431+00:00' },
      },
    },
  }))
  const cached = readCachedUsage(cli, sha256('u1'))
  assert.equal(cached.used5h, 0)
  assert.equal(cached.reset5h, null)
  assert.equal(cached.used7d, 88)
  assert.equal(cached.reset7d, Math.round(Date.parse('2026-11-20T00:59:59.719431+00:00') / 1000))
  assert.equal(readCachedUsage(cli, sha256('wrong-uuid')), null)

  // Probe script integration (using a tiny fake python script)
  const fakePy = join(dir, 'fake_probe.py')
  writeFileSync(fakePy, `import json, sys
print(json.dumps({"ok": True, "status": "success", "usage": {"at": 1795090000000, "fh": 19, "sd": 42, "fhResetAt": 1795100000000, "sdResetAt": 1795600000000}}))
`)
  const probed = await probeAccountUsage(
    { name: 'acc1', configDir: cli, workspaceDir: ws, binding: { accountHash: sha256('u1'), organizationHash: sha256('o1') } },
    { cliPath: FAKE, probeScript: fakePy, pythonPath: '/usr/bin/python3' },
  )
  assert.deepEqual(probed.snap, {
    used5h: 19, reset5h: 1795100000, used7d: 42, reset7d: 1795600000, reached: null, updatedAt: 1795090000000, source: 'probe',
  })
})

// ---------- 3. Ordering (reset_7d_first) ----------

test('3 排序：7d 重置相同时已开 5h 窗且重置早的先用；未开窗排后；再比 7 天用量；过期窗口重置为 0%', () => {
  const now = Date.now()
  const t = Math.round(now / 1000)
  const accts = parseAccounts('a1,a2,a3,a4', { homeDir: '/h', caseDir: '/nonexistent' })
  const state = {
    accounts: {
      a1: { usage: { used5h: 20, reset5h: t + 7200, used7d: 10, reset7d: t + 86400 } },
      a2: { usage: { used5h: 50, reset5h: t + 1800, used7d: 40, reset7d: t + 86400 } },
      a3: { usage: { used5h: 0, reset5h: null, used7d: 0 } },
      a4: { usage: { used5h: 30, reset5h: t + 1800, used7d: 20, reset7d: t + 86400 } },
    },
    sessions: {},
  }
  assert.deepEqual(rankAccounts(accts, state, { now }).usable.map((a) => a.name), ['a4', 'a2', 'a1', 'a3'])
  state.accounts.a4.usage.reset5h = t - 10
  const order = rankAccounts(accts, state, { now }).usable.map((a) => a.name)
  assert.deepEqual(order.slice(0, 2), ['a2', 'a1'])
  assert.deepEqual(order.slice(2).sort(), ['a3', 'a4'])
  const pri = parseAccounts('a1,a2,a3:5,a4', { homeDir: '/h', caseDir: '/nonexistent' })
  assert.equal(rankAccounts(pri, state, { now }).usable[0].name, 'a3')
  assert.ok(compareAccounts({ account: accts[0], state: {} }, { account: accts[1], state: {} }, now) < 0)
})

test('3b reset_7d_first：pro-a 周额度 36h 后清零且 5h 刚清零未开窗，也排在 6.5 天后才重置的 pro-c 前面', () => {
  const now = Date.now()
  const t = Math.round(now / 1000)
  const accts = parseAccounts('acc1,acc2,acc3', { homeDir: '/h', caseDir: '/nonexistent' })
  accts[0].label = 'pro-a · example1'
  accts[1].label = 'pro-b · example2'
  accts[2].label = 'pro-c · example3'
  const state = {
    accounts: {
      acc1: { usage: { used5h: 0, reset5h: null, used7d: 55, reset7d: t + 36 * 3600 } },
      acc2: { usage: { used5h: 10, reset5h: t + 4 * 3600, used7d: 20, reset7d: t + 4 * 86400 } },
      acc3: { usage: { used5h: 5, reset5h: t + 3 * 3600, used7d: 3, reset7d: t + 6.5 * 86400 } },
    },
    sessions: {},
  }
  const order = rankAccounts(accts, state, { now }).usable.map((a) => a.name)
  assert.deepEqual(order, ['acc1', 'acc2', 'acc3'])
  assert.equal(shortAccountName(accts.find((a) => a.name === order[0])), 'pro-a')
  // 5h 窗口刚到点（reset5h 已过）也照样第一
  state.accounts.acc1.usage = { used5h: 70, reset5h: t - 60, used7d: 55, reset7d: t + 36 * 3600 }
  assert.equal(rankAccounts(accts, state, { now }).usable[0].name, 'acc1')
  // 已开周窗口的优先于尚未开周窗口的（不白开新周期）
  state.accounts.acc2.usage = { used5h: 0, reset5h: null, used7d: 0, reset7d: null }
  assert.deepEqual(rankAccounts(accts, state, { now }).usable.map((a) => a.name), ['acc1', 'acc3', 'acc2'])
  // 手动 priority 仍压过一切
  const pri = parseAccounts('acc1,acc2,acc3:3', { homeDir: '/h', caseDir: '/nonexistent' })
  assert.equal(rankAccounts(pri, state, { now }).usable[0].name, 'acc3')
})

test('3c 7d 满额阻塞到 reset7d；7d 重置相同时按 5h 早重置优先；再按 7d、5h 用量兜底', () => {
  const now = Date.now()
  const t = Math.round(now / 1000)
  const full7 = { usage: { used5h: 10, reset5h: t + 3600, used7d: 100, reset7d: t + 2 * 86400 } }
  assert.deepEqual(blockReason(full7, now, 90), { reason: 'threshold', until: (t + 2 * 86400) * 1000 })
  assert.equal(blockReason({ usage: { used5h: 10, reset5h: t + 3600, used7d: 99, reset7d: t + 86400 } }, now, 90).reason, '')
  // 7d 窗口已过期 → 视为已重置，不再阻塞
  assert.equal(blockReason({ usage: { used5h: 0, reset5h: null, used7d: 100, reset7d: t - 5 } }, now, 90).reason, '')
  const accts = parseAccounts('a1,a2,a3,a4', { homeDir: '/h', caseDir: '/nonexistent' })
  const same7 = t + 3 * 86400
  const state = {
    accounts: {
      a1: { usage: { used5h: 20, reset5h: t + 7200, used7d: 10, reset7d: same7 } },
      a2: { usage: { used5h: 50, reset5h: t + 1800, used7d: 40, reset7d: same7 } },
      a3: full7,
      a4: { usage: { used5h: 0, reset5h: null, used7d: 5, reset7d: same7 } },
    },
    sessions: {},
  }
  const r = rankAccounts(accts, state, { now, threshold: 90 })
  assert.deepEqual(r.usable.map((a) => a.name), ['a2', 'a1', 'a4'])
  assert.deepEqual(r.blocked.map((b) => [b.account.name, b.reason, b.until]), [['a3', 'threshold', (t + 2 * 86400) * 1000]])
  assert.match(statusLines(accts, state, { now, threshold: 90 }), /a3: .*paused \(7d at 100%\)/)
  // 7d、5h 窗口全同：先比 7d 用量，再比 5h 用量
  const tie = {
    accounts: {
      a1: { usage: { used5h: 30, reset5h: t + 1800, used7d: 20, reset7d: same7 } },
      a2: { usage: { used5h: 10, reset5h: t + 1800, used7d: 20, reset7d: same7 } },
      a3: { usage: { used5h: 0, reset5h: t + 1800, used7d: 50, reset7d: same7 } },
      a4: { usage: { used5h: 0, reset5h: t + 1800, used7d: 5, reset7d: same7 } },
    },
    sessions: {},
  }
  assert.deepEqual(rankAccounts(accts, tie, { now }).usable.map((a) => a.name), ['a4', 'a2', 'a1', 'a3'])
})

test('3e blockReason 多重限制同时生效时 until 取最晚；rateRejectedAtSec / isoToSec 归一化秒、毫秒与 ISO', () => {
  const now = Date.now()
  const t = Math.round(now / 1000)
  // 7d 先重置、5h 仍超阈值：要等 5h 也重置才可用
  const both = { usage: { used5h: 95, reset5h: t + 3 * 3600, used7d: 100, reset7d: t + 3600 } }
  assert.deepEqual(blockReason(both, now, 90), { reason: 'threshold', until: (t + 3 * 3600) * 1000 })
  // 冷却 + 7d 满额：主原因是 cooldown，until 取 7d 重置（更晚）
  const cool = { cooldownUntil: now + 600_000, usage: { used5h: 10, reset5h: t + 3600, used7d: 100, reset7d: t + 2 * 86400 } }
  assert.deepEqual(blockReason(cool, now, 90), { reason: 'cooldown', until: (t + 2 * 86400) * 1000 })
  // 登录失效 + 更早结束的冷却
  assert.deepEqual(blockReason({ authInvalidUntil: now + 6 * 3600_000, cooldownUntil: now + 3600_000 }, now, 90), { reason: 'auth', until: now + 6 * 3600_000 })
  // 未知恢复时间不参与比较；全都未知时为 null
  assert.deepEqual(blockReason({ cooldownUntil: now + 1000, usage: { used5h: 95, reset5h: null } }, now, 90), { reason: 'cooldown', until: now + 1000 })
  assert.deepEqual(blockReason({ usage: { used5h: 95, reset5h: null } }, now, 90), { reason: 'threshold', until: null })
  const accts = parseAccounts('a1', { homeDir: '/h', caseDir: '/nonexistent' })
  assert.deepEqual(rankAccounts(accts, { accounts: { a1: both }, sessions: {} }, { now }).blocked.map((b) => b.until), [(t + 3 * 3600) * 1000])

  assert.equal(isoToSec(t + 5), t + 5)
  assert.equal(isoToSec((t + 5) * 1000), t + 5)
  assert.equal(isoToSec(new Date((t + 5) * 1000).toISOString()), t + 5)
  assert.equal(isoToSec('not a date'), null)
  // 上游偶发给毫秒或 ISO：不会再被二次 ×1000
  assert.equal(quotaResetAt(null, '', now, (t + 777) * 1000), (t + 777) * 1000)
  assert.equal(quotaResetAt(null, '', now, new Date((t + 777) * 1000).toISOString()), (t + 777) * 1000)
  assert.equal(quotaResetAt(null, '', now, t - 10), now + 60 * 60_000)
})

test('3d shortAccountName：pro-x 短名、无 pro 取首段、空标签回退账号名', () => {
  assert.equal(shortAccountName('pro-a · example1'), 'pro-a')
  assert.equal(shortAccountName('PRO-C · someone'), 'pro-c')
  assert.equal(shortAccountName({ name: 'acc2', label: 'pro-b · example2' }), 'pro-b')
  assert.equal(shortAccountName('max · alice'), 'max')
  assert.equal(shortAccountName('', 'acc3'), 'acc3')
  assert.equal(shortAccountName({ name: 'acc1', label: '' }), 'acc1')
  assert.equal(shortAccountName(null, 'acc9'), 'acc9')
})

// ---------- 4. Filtering & per-account concurrency (default 2/account) ----------

test('4 过滤与并发：冷却/失效/过90%/满载模型/并发上限2：5单并发分布为 2+2+1 且单号不超过 2', async () => {
  const now = Date.now()
  const t = Math.round(now / 1000)
  const accts = parseAccounts('a1,a2,a3,a4,a5', { homeDir: '/h', caseDir: '/nonexistent' })
  const st = {
    accounts: {
      a1: { cooldownUntil: now + 60_000 },
      a2: { authInvalidUntil: now + 60_000 },
      a3: { usage: { used5h: 90, reset5h: t + 600 } },
      a4: {},
      a5: { usage: { used5h: 89.9, reset5h: t + 600, used7d: 99 } },
    },
    sessions: {},
  }
  const r = rankAccounts(accts, st, { now, threshold: 90, full: (n) => n === 'a4' })
  assert.deepEqual(r.usable.map((a) => a.name), ['a5'])
  assert.deepEqual(Object.fromEntries(r.blocked.map((b) => [b.account.name, b.reason])), {
    a1: 'cooldown', a2: 'auth', a3: 'threshold', a4: 'busy',
  })

  const c = setup()
  const ts = nowSec()
  seed(c.statePath, {
    a1: { usage: { used5h: 10, reset5h: ts + 9000, used7d: 10, updatedAt: Date.now() } },
    a2: { usage: { used5h: 10, reset5h: ts + 1000, used7d: 10, updatedAt: Date.now() } },
    a3: { usage: { used5h: 10, reset5h: ts + 5000, used7d: 10, updatedAt: Date.now() } },
  })
  for (const n of ['a1', 'a2', 'a3']) {
    fake(c.homes[n], { barrier: 5, used5h: 12, reset5h: { a1: ts + 9000, a2: ts + 1000, a3: ts + 5000 }[n] })
  }
  const s = server(c.env)
  try {
    const ids = []
    for (let i = 0; i < 5; i++) ids.push(await job(s, { task: `job ${i}` }))
    for (const id of ids) await finish(s, id)
    const count = {}
    for (const run of runs(c.log)) count[run.acct] = (count[run.acct] || 0) + 1
    assert.deepEqual(count, { a2: 2, a3: 2, a1: 1 })
    const live = {}
    let peak = 0
    const ev = readFileSync(c.env.FAKE_SPAN, 'utf8').trim().split('\n').map((l) => l.split(' '))
    const firstEnd = ev.findIndex(([, what]) => what === 'end')
    assert.ok(firstEnd >= 0, "fake CLI exit must be recorded")
    assert.equal(ev.slice(0, firstEnd).filter(([, what]) => what === 'start').length, 5, '5 个假 CLI 都应先于首个 end 启动')
    ev.sort((x, y) => Number(x[2]) - Number(y[2]) || (x[1] === 'end' ? -1 : 1))
    for (const [acct, what] of ev) {
      live[acct] = (live[acct] || 0) + (what === 'start' ? 1 : -1)
      peak = Math.max(peak, live[acct])
    }
    assert.equal(peak, 2)
  } finally { s.close() }
})

// ---------- 5. Error handling (429 / 401 / 529 capacity) ----------

test('5a 429 未写文件 → 冷却到 resetsAt 并换号重跑', async () => {
  const c = setup()
  const t = nowSec()
  // Same 7d reset on all three, so reset_7d_first falls through to the earliest 5h reset (a2)
  seed(c.statePath, {
    a1: { usage: { used5h: 10, reset5h: t + 9000, used7d: 5, reset7d: t + 86400, updatedAt: Date.now() } },
    a2: { usage: { used5h: 60, reset5h: t + 1000, used7d: 5, reset7d: t + 86400, updatedAt: Date.now() } },
    a3: { usage: { used5h: 10, reset5h: t + 5000, updatedAt: Date.now() } },
  })
  fake(c.homes.a2, { mode: '429', used5h: 100, reset5h: t + 1000 })
  fake(c.homes.a3, { used5h: 14, reset5h: t + 5000, rateLimitEventMode: 'five_hour_only' })
  // Seed 7d on a3 so we also verify partial five_hour_only stream event preserves 7d
  const st0 = readState(c.statePath)
  st0.accounts.a3.usage.used7d = 21
  st0.accounts.a3.usage.reset7d = t + 86400
  writeFileSync(c.statePath, JSON.stringify(st0))

  const s = server(c.env)
  try {
    const text = await finish(s, await job(s, {}))
    assert.deepEqual(runs(c.log).map((r) => r.acct), ['a2', 'a3'])
    assert.match(text, /account a2 hit its usage limit .*retried on the next account/)
    assert.match(text, /\[claude-mcp\] account: a3; 5h: 10%→14% .*; 7d: 21%→21%/)
    const st = readState(c.statePath)
    assert.equal(st.accounts.a2.cooldownUntil, (t + 1000) * 1000)
    assert.equal(st.accounts.a2.lastError.kind, 'quota')
  } finally { s.close() }
})

test('5b 429 已写文件或跑了写命令 → 判失败不换号，列出文件与恢复时间', async () => {
  for (const mode of ['write429', 'bashwrite429']) {
    const c = setup()
    const t = nowSec()
    seed(c.statePath, {
      a1: { usage: { used5h: 10, reset5h: t + 9000, updatedAt: Date.now() } },
      a2: { usage: { used5h: 60, reset5h: t + 1000, updatedAt: Date.now() } },
      a3: {},
    })
    fake(c.homes.a2, { mode, used5h: 100, reset5h: t + 1000 })
    const s = server(c.env)
    try {
      const id = await job(s, {})
      const text = await finish(s, id)
      assert.deepEqual(runs(c.log).map((r) => r.acct), ['a2'])
      assert.equal(status(c.jobs, id).state, 'failed')
      assert.match(text, /Account a2 hit its usage limit/)
      assert.match(text, mode === 'write429' ? /written-by-a2\.txt/ : /npm test && touch out\.tmp/)
      assert.match(text, /Earliest recovery of a2: /)
    } finally { s.close() }
  }
})

test('5c 401 失效（含无 api_error_status 文本兜底）→ 暂停 6 小时并换号', async () => {
  const c = setup()
  const t = nowSec()
  seed(c.statePath, {
    a1: { usage: { used5h: 10, reset5h: t + 9000, updatedAt: Date.now() } },
    a2: { usage: { used5h: 10, reset5h: t + 1000, updatedAt: Date.now() } },
    a3: { usage: { used5h: 10, reset5h: t + 5000, updatedAt: Date.now() } },
  })
  fake(c.homes.a2, { mode: '401text' })
  const s = server(c.env)
  try {
    const text = await finish(s, await job(s, {}))
    assert.match(text, /account a2 login is no longer valid \(401; paused 6 h/)
    assert.deepEqual(runs(c.log).map((r) => r.acct), ['a2', 'a3'])
    const a2 = readState(c.statePath).accounts.a2
    assert.ok(Math.abs(a2.authInvalidUntil - (Date.now() + 6 * 3600_000)) < 60_000)
    assert.equal(a2.lastError.kind, 'auth')
  } finally { s.close() }
})

test('5d 529 / overloaded_error → 只冷却该账号该模型，同账号其他模型仍可用', async () => {
  const c = setup()
  const t = nowSec()
  // Same 7d reset everywhere (also in what the fake reports), so the 5h reset decides: a1, a2, a3
  seed(c.statePath, {
    a1: { usage: { used5h: 10, reset5h: t + 1000, used7d: 5, reset7d: t + 3600, updatedAt: Date.now() } },
    a2: { usage: { used5h: 10, reset5h: t + 5000, used7d: 5, reset7d: t + 3600, updatedAt: Date.now() } },
    a3: { usage: { used5h: 10, reset5h: t + 9000, used7d: 5, reset7d: t + 3600, updatedAt: Date.now() } },
  })
  fake(c.homes.a1, { models: { opus: '529' }, reset5h: t + 1000, reset7d: t + 3600 })
  fake(c.homes.a2, { reset5h: t + 5000, reset7d: t + 3600 })
  const s = server(c.env)
  try {
    const text = await finish(s, await job(s, { model: 'opus' }))
    assert.deepEqual(runs(c.log).map((r) => `${r.acct}:${r.model}`), ['a1:opus', 'a2:opus'])
    assert.match(text, /account a1 reported model opus overloaded\/at capacity .*retried on the next account/)
    assert.match(text, /\[claude-mcp\] account: a2/)
    await finish(s, await job(s, { model: 'sonnet' }))
    assert.deepEqual(runs(c.log).at(-1).acct, 'a1')
    assert.equal(runs(c.log).at(-1).model, 'sonnet')
    assert.match(await s.call('claude_result', {}), /- a1: .*model cooldown: opus at capacity until/)
  } finally { s.close() }
})

// ---------- 6. sessionId pinning ----------

test('6a sessionId 钉在原账号（含 transcript 目录回溯发现）；原账号冷却时 fail 不换号、wait 等待', async () => {
  const c = setup(['a1', 'a2'], { CLAUDE_ACCOUNTS_FALLBACK: 'fail' })
  const t = nowSec()
  seed(c.statePath, {
    a1: { usage: { used5h: 10, reset5h: t + 1000, updatedAt: Date.now() } },
    a2: { usage: { used5h: 10, reset5h: t + 5000, updatedAt: Date.now() } },
  })
  const s = server(c.env)
  let sid = ''
  try {
    const first = await finish(s, await job(s, {}))
    sid = first.match(/sessionId: (\S+)/)[1]
    assert.equal(runs(c.log)[0].acct, 'a1')
    assert.ok(findSessionFile(c.homes.a1, sid), 'session transcript stored under a1')

    // Remove state session map to test findSessionFile fallback discovery
    const st = readState(c.statePath)
    st.sessions = {}
    st.accounts.a1.cooldownUntil = Date.now() + 60_000
    writeFileSync(c.statePath, JSON.stringify(st))

    const blockedId = await job(s, { sessionId: sid })
    const blockedText = await finish(s, blockedId)
    assert.equal(status(c.jobs, blockedId).state, 'failed')
    assert.equal(runs(c.log).length, 1, 'did not switch to a2')
    assert.match(blockedText, /a1: cooldown until/)
    assert.match(blockedText, /This sessionId belongs to a1/)

    // Unknown sessionId fails immediately
    const missingId = await job(s, { sessionId: 'nonexistent-session-xyz' })
    const missingText = await finish(s, missingId)
    assert.equal(status(c.jobs, missingId).state, 'failed')
    assert.match(missingText, /was not found in any configured Claude account/)
  } finally { s.close() }

  // Wait policy waits for owning account to recover
  const cw = setup(['a1', 'a2'], { CLAUDE_ACCOUNTS_FALLBACK: 'wait' })
  const stw = { accounts: { a1: { cooldownUntil: Date.now() + 1_500 }, a2: {} }, sessions: { 'sess-wait-1': { account: 'a1', at: Date.now() } } }
  writeFileSync(cw.statePath, JSON.stringify(stw))
  const sw = server(cw.env)
  try {
    const resText = await finish(sw, await job(sw, { sessionId: 'sess-wait-1' }))
    assert.deepEqual(runs(cw.log).map((r) => `${r.acct} ${r.kind} ${r.session}`), ['a1 resume sess-wait-1'])
    assert.match(resText, /account: a1/)
  } finally { sw.close() }
})

// ---------- 7. Fallback policies (fail / busy-queues / wait) ----------

test('7 回退策略：fail 下配额/门槛阻塞立即报错；仅 busy 时即便 fail 也排队；wait 排队等恢复', async () => {
  // 7a: fail on quota/threshold
  const cf = setup(['a1', 'a2'], { CLAUDE_ACCOUNTS_FALLBACK: 'fail' })
  seed(cf.statePath, {
    a1: { cooldownUntil: Date.now() + 60_000 },
    a2: { usage: { used5h: 95, reset5h: nowSec() + 3600, updatedAt: Date.now() } },
  })
  const sf = server(cf.env)
  try {
    const id = await job(sf, {})
    const text = await finish(sf, id)
    assert.equal(status(cf.jobs, id).state, 'failed')
    assert.equal(runs(cf.log).length, 0)
    assert.match(text, /No Claude account can take this job now .*Earliest recovery:/)
  } finally { sf.close() }

  // 7b: only busy queues even under fail
  const cb = setup(['a1'], { CLAUDE_ACCOUNTS_FALLBACK: 'fail', CLAUDE_ACCOUNT_MAX_CONCURRENT: '1' })
  fake(cb.homes.a1, { sleep: 1.5 })
  const sb = server(cb.env)
  try {
    const j1 = await job(sb, { task: 'first' })
    const j2 = await job(sb, { task: 'second' })
    const [t1, t2] = await Promise.all([finish(sb, j1), finish(sb, j2)])
    assert.match(t1, /fake claude ok/)
    assert.match(t2, /fake claude ok/)
    assert.equal(runs(cb.log).length, 2)
  } finally { sb.close() }

  // 7c: wait queues until cooldown passes
  const cw = setup(['a1', 'a2'], { CLAUDE_ACCOUNTS_FALLBACK: 'wait' })
  seed(cw.statePath, {
    a1: { cooldownUntil: Date.now() + 1_500 },
    a2: { authInvalidUntil: Date.now() + 3600_000 },
  })
  const sw = server(cw.env)
  try {
    const id = await job(sw, {})
    await sleep(600)
    assert.equal(runs(cw.log).length, 0)
    const text = await finish(sw, id)
    assert.deepEqual(runs(cw.log).map((r) => r.acct), ['a1'])
    assert.match(text, /account: a1/)
  } finally { sw.close() }
})

test('7d wait：换号后所有号都不可用时清空 tried，进度显示真实原因，先失败的号冷却到期就能被重新选中', async () => {
  const c = setup(['a1', 'a2'], { CLAUDE_ACCOUNTS_FALLBACK: 'wait' })
  const t = nowSec()
  seed(c.statePath, { a2: { authInvalidUntil: Date.now() + 3600_000 } })
  fake(c.homes.a1, { mode: '429', used5h: 50, reset5h: t + 1800 })
  const s = server(c.env)
  try {
    const id = await job(s, {})
    // a1 hit 429 and was switched away from; a2 is auth-blocked: the job waits, showing a1's real cooldown (not "tried")
    const end = Date.now() + 20_000
    let note = ''
    while (!/a1: cooldown until/.test(note)) {
      if (Date.now() > end) throw new Error(`no accurate waiting note; last: ${note}`)
      await sleep(150)
      note = status(c.jobs, id).progress?.note || ''
    }
    assert.doesNotMatch(note, /a1: tried/)
    assert.match(note, /a2: auth until/)
    // a1's cooldown ends first: it must be picked again
    fake(c.homes.a1, { used5h: 20, reset5h: t + 1800 })
    stateStore(c.statePath).update((st) => {
      st.accounts.a1.cooldownUntil = Date.now() - 1
      st.accounts.a1.usage = { used5h: 20, reset5h: t + 1800, used7d: 5, reset7d: t + 86400, updatedAt: Date.now() }
    })
    const text = await finish(s, id, 30_000)
    assert.equal(status(c.jobs, id).state, 'done')
    assert.deepEqual(runs(c.log).map((r) => r.acct), ['a1', 'a1'])
    assert.match(text, /account a1 hit its usage limit .*retried on the next account/)
    assert.match(text, /\[claude-mcp\] account: a1;/)
  } finally { s.close() }
})

// ---------- 8. CLI isolation, dual modes, and secret scrubbing ----------

test('8 环境隔离、双模式参数（read-only / workspace-write）、与响应脱敏', async () => {
  const c = setup(['a1'], {
    ANTHROPIC_API_KEY: 'sk-ant-should-be-stripped',
    CLAUDECODE: '1',
    CLAUDE_CODE_OAUTH_TOKEN: 'secret-oauth-should-be-stripped',
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    NODE_OPTIONS: '--inspect',
  })
  fake(c.homes.a1, { leak: true })
  const s = server(c.env)
  try {
    // 8a: read-only mode + leak scrubbing
    const idRo = await job(s, { sandbox: 'read-only', model: 'default', effort: 'high', maxTurns: 12 })
    const textRo = await finish(s, idRo)
    const envSeen = JSON.parse(readFileSync(c.env.FAKE_ENV, 'utf8').trim().split('\n')[0])
    assert.equal(envSeen.ANTHROPIC_API_KEY, null)
    assert.equal(envSeen.CLAUDECODE, null)
    assert.equal(envSeen.CLAUDE_CODE_OAUTH_TOKEN, null)
    assert.equal(envSeen.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, null)
    assert.equal(envSeen.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, null)
    assert.equal(envSeen.NODE_OPTIONS, null)
    assert.equal(envSeen.DISABLE_AUTOUPDATER, '1')
    assert.equal(envSeen.CLAUDE_CONFIG_DIR, c.homes.a1)

    const argsRo = JSON.parse(readFileSync(c.env.FAKE_ARGS, 'utf8').trim().split('\n')[0])
    assert.ok(argsRo.includes('--verbose'))
    assert.ok(argsRo.includes('--strict-mcp-config'))
    assert.ok(argsRo.includes('--tools') && argsRo[argsRo.indexOf('--tools') + 1] === 'Read,Glob,Grep')
    assert.ok(!argsRo.includes('--model'), 'model: "default" omits --model')
    assert.ok(argsRo.includes('--effort') && argsRo[argsRo.indexOf('--effort') + 1] === 'high')
    assert.ok(argsRo.includes('--max-turns') && argsRo[argsRo.indexOf('--max-turns') + 1] === '12')

    const files = [
      textRo,
      readFileSync(c.statePath, 'utf8'),
      readFileSync(join(c.jobs, idRo, 'result.json'), 'utf8'),
      readFileSync(join(c.jobs, idRo, 'final.md'), 'utf8'),
      await s.call('claude_result', {}),
    ]
    for (const f of files) {
      assert.doesNotMatch(f, /someone@example\.com|eyJhbGciOiJIUzI1NiJ9\.|sk-ant-api03-|abcdefghijklmnopqrstuvwxyz0123/)
    }
    assert.match(textRo, /\[email\]/)
    assert.match(textRo, /\[token\]/)

    // 8b: workspace-write mode defaults to model "claude-opus-5-5" + effort "high" and does not pass --tools
    fake(c.homes.a1, { mode: 'ok' })
    const idRw = await job(s, {})
    await finish(s, idRw)
    const argsRw = JSON.parse(readFileSync(c.env.FAKE_ARGS, 'utf8').trim().split('\n')[1])
    assert.ok(!argsRw.includes('--tools'))
    assert.ok(argsRw.includes('--permission-mode') && argsRw[argsRw.indexOf('--permission-mode') + 1] === 'bypassPermissions')
    assert.ok(argsRw.includes('--model') && argsRw[argsRw.indexOf('--model') + 1] === 'claude-opus-5-5')
    assert.ok(argsRw.includes('--effort') && argsRw[argsRw.indexOf('--effort') + 1] === 'high')

    // 8c: effort: "default" omits --effort
    const idDef = await job(s, { effort: 'default' })
    await finish(s, idDef)
    const argsDef = JSON.parse(readFileSync(c.env.FAKE_ARGS, 'utf8').trim().split('\n')[2])
    assert.ok(!argsDef.includes('--effort'), 'effort: "default" omits --effort')
  } finally { s.close() }
})

// ---------- 10. Manual account selection (default mode) ----------

test('10a 手动指定账号（默认开启）：新任务不传 account 立即拒收；未知账号报错；sessionId 可省略 account 且不匹配会拦', async () => {
  const fx = setupCaseFixture({ CLAUDE_REQUIRE_ACCOUNT: undefined })
  const s = server(fx.env)
  try {
    const missing = await s.call('claude_start', { task: 'hello' })
    assert.match(missing, /`account` is required/)
    assert.match(missing, /acc1 \(pro-a · secret\.alpha\), acc2 \(pro-b · secret\.beta\), acc3 \(pro-c · secret\.gamma\)/)
    assert.equal(runs(fx.log).length, 0)

    const unknown = await s.call('claude_start', { task: 'hello', account: 'acc9' })
    assert.match(unknown, /Unknown account "acc9"/)
    assert.equal(runs(fx.log).length, 0)

    // Explicit account starts and returns sessionId; resuming without account succeeds on owner
    const text1 = await finish(s, await job(s, { account: 'acc1' }))
    const sid = text1.match(/sessionId: (\S+)/)[1]
    assert.deepEqual(runs(fx.log).map((r) => r.acct), ['acc1'])

    const textResume = await finish(s, await job(s, { sessionId: sid }))
    assert.deepEqual(runs(fx.log).map((r) => r.acct), ['acc1', 'acc1'])
    assert.match(textResume, /\[claude-mcp\] account: acc1/)

    // Mismatched account + sessionId fails without spawning CLI
    const mismatchId = await job(s, { sessionId: sid, account: 'acc2' })
    const mismatchText = await finish(s, mismatchId)
    assert.equal(status(fx.jobs, mismatchId).state, 'failed')
    assert.match(mismatchText, /belongs to acc1, not acc2/)
    assert.equal(runs(fx.log).length, 2)
  } finally { s.close() }
})

test('10b 别名解析：acc1 / 2 / pro-b / 本地用户名 / 邮箱都能命中对应账号，回复不漏完整邮箱且默认 opus 5.5 high', async () => {
  const fx = setupCaseFixture({ CLAUDE_REQUIRE_ACCOUNT: undefined })
  const found = discoverCaseAccounts(fx.caseDir)
  assert.equal(resolveAccount(found, 'acc1').account.name, 'acc1')
  assert.equal(resolveAccount(found, '2').account.name, 'acc2')
  assert.equal(resolveAccount(found, 'pro-b').account.name, 'acc2')
  assert.equal(resolveAccount(found, 'secret.beta').account.name, 'acc2')
  assert.equal(resolveAccount(found, 'secret.gamma@example.com').account.name, 'acc3')
  assert.equal(resolveAccount(found, 'auto').auto, true)

  const s = server(fx.env)
  try {
    await finish(s, await job(s, { account: 'acc1' }))
    await finish(s, await job(s, { account: '2' }))
    await finish(s, await job(s, { account: 'pro-b' }))
    await finish(s, await job(s, { account: 'secret.beta' }))
    const t3 = await finish(s, await job(s, { account: 'secret.gamma@example.com' }))
    assert.deepEqual(runs(fx.log).map((r) => r.acct), ['acc1', 'acc2', 'acc2', 'acc2', 'acc3'])
    assert.match(t3, /\[claude-mcp\] account: acc3/)
    for (const r of fx.rawIds) assert.ok(!t3.includes(r.email))

    const firstArgs = JSON.parse(readFileSync(fx.env.FAKE_ARGS, 'utf8').trim().split('\n')[0])
    assert.ok(firstArgs.includes('--model') && firstArgs[firstArgs.indexOf('--model') + 1] === 'claude-opus-5-5')
    assert.ok(firstArgs.includes('--effort') && firstArgs[firstArgs.indexOf('--effort') + 1] === 'high')
  } finally { s.close() }
})

test('10c 手动指定账号绕过本地 90% 门槛与冷却且遇 429 绝不自动换号', async () => {
  const c = setup(['a1', 'a2'], { CLAUDE_REQUIRE_ACCOUNT: '1' })
  const t = nowSec()
  seed(c.statePath, {
    a1: {
      cooldownUntil: Date.now() + 60_000,
      usage: { used5h: 95, reset5h: t + 3600, updatedAt: Date.now() },
    },
    a2: { usage: { used5h: 5, reset5h: t + 3600, updatedAt: Date.now() } },
  })
  fake(c.homes.a1, { used5h: 96, reset5h: t + 3600 })
  const s = server(c.env)
  try {
    // Despite 95% usage + cooldown in local state, explicit account runs on a1 directly
    const okText = await finish(s, await job(s, { account: 'a1' }))
    assert.deepEqual(runs(c.log).map((r) => r.acct), ['a1'])
    assert.match(okText, /\[claude-mcp\] account: a1/)

    // When explicit account hits real 429, fails directly without switching to a2
    fake(c.homes.a1, { mode: '429', used5h: 100, reset5h: t + 3600 })
    const failId = await job(s, { account: 'a1' })
    const failText = await finish(s, failId)
    assert.equal(status(c.jobs, failId).state, 'failed')
    assert.deepEqual(runs(c.log).map((r) => r.acct), ['a1', 'a1'])
    assert.match(failText, /Account a1 hit its usage limit/)
    assert.match(failText, /\[claude-mcp\] account: a1/)
  } finally { s.close() }
})

test('9 工具函数：scrub、classifyError、quotaResetAt、stateStore 并发安全', async () => {
  assert.equal(
    scrub('mail a.b@c.io key sk-ant-api03-1234567890abcdef Bearer abcdefghijklmnopqr0'),
    'mail [email] key [token] Bearer [token]',
  )
  assert.equal(classifyError('overloaded_error'), 'capacity')
  assert.equal(classifyError('', 529, false), 'capacity')
  assert.equal(classifyError('OAuth access token has expired'), 'auth')
  assert.equal(classifyError("You've hit your limit", null, true), 'quota')
  assert.equal(classifyError('sandbox error'), '')

  const now = Date.now()
  const t = Math.round(now / 1000)
  assert.equal(quotaResetAt(null, '', now, t + 777), (t + 777) * 1000)
  assert.equal(quotaResetAt(null, 'Please try again in 1h 30m', now), now + 90 * 60_000)
  assert.equal(quotaResetAt({ used5h: 100, reset5h: t + 500 }, '', now), (t + 500) * 1000)
  assert.match(usageLine('acc2', { used5h: 31, used7d: 18 }, { used5h: 38, reset5h: t + 60, used7d: 19 }), /^\[claude-mcp\] account: acc2; 5h: 31%→38%/)

  // Concurrent stateStore updates across two processes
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
  const codes = await Promise.all(kids.map((k) => new Promise((ok) => k.on('exit', ok))))
  assert.deepEqual(codes, [0, 0])
  const st = stateStore(path).read()
  assert.equal(st.accounts.counter.n, 300)
  assert.equal(Object.keys(st.accounts).length, 301)
  assert.ok(!existsSync(`${path}.lock`))
})
