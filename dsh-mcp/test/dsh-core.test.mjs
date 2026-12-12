// Offline tests for the DSH bridge v0.8.0 (dsh-core.mjs + server.mjs) with a fake DSH CLI.
// Run: node --test "AI Team/dsh-mcp/test/"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCodexClient } from '../codex-handoff.mjs'
import { createExecutor, classifyFailure, extractError, FOOTER_PREFIX, MAX_OUTAGE_ROUNDS, redactDiagnostics, testClock } from '../dsh-core.mjs'
import { stopChild } from '../../mcp-jobs/jobs.mjs'
import { ERRORS } from './fixtures.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, '..')
const FAKE = join(HERE, 'fake-dsh.mjs')

// The model chain comes from server.mjs itself, so the tests cannot drift from it.
const MODELS = [...readFileSync(join(BRIDGE, 'server.mjs'), 'utf8')
  .matchAll(/\{ id: '([^']+)', file: '([^']+)', attempts: (\d+)(, offPeakOnly: true)?(, explicitOnly: true)? \}/g)]
  .map(m => ({ id: m[1], file: m[2], attempts: Number(m[3]), ...(m[4] ? { offPeakOnly: true } : {}), ...(m[5] ? { explicitOnly: true } : {}) }))
// The automatic chain: explicitOnly models (terra, luna) only run when named.
const CHAIN = MODELS.filter(m => !m.explicitOnly)
const F = Object.fromEntries(MODELS.map(m => [m.id, m.file]))
const AUTO = 'deepseek-v4.1-flash-auto'
const CN = 'deepseek-v4.1-flash'
const SOL = 'gpt-6.1-sol'
const OFFICIAL = 'deepseek-official-flash'
const TERRA = 'gpt-6.1-terra'
const LUNA = 'gpt-6-luna'
const SUNDAY = '2026-10-25T04:00:00Z' // 北京时间周日 12:00，非高峰
const MONDAY_PEAK = '2026-10-26T02:00:00Z' // 北京时间周一 10:00，高峰
const JOB_ID = 'dsh-20261026-101500-aaaaaa'

function setup({ scenario, git = false, now = SUNDAY, outageWaitsMs = [100, 200], retryDelaysMs = [0, 0], isCancelled, nodePath, holidays = [], jobsInsideCwd = false, fingerprint, teeLogs = false, codex, codexMinMs } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-test-'))
  const cwd = join(tmp, 'work')
  mkdirSync(cwd)
  if (git) {
    execFileSync('git', ['init', '-q', cwd])
    writeFileSync(join(cwd, 'base.txt'), 'base\n')
    execFileSync('git', ['-C', cwd, 'add', '.'])
    execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base'])
  }
  // jobsInsideCwd: the default project layout <project>/tmp/ai-jobs, here not git-ignored (AUDIT §3-6)
  const jobsRoot = jobsInsideCwd ? join(cwd, 'tmp', 'ai-jobs') : join(tmp, 'jobs')
  const jobDir = join(jobsRoot, JOB_ID)
  mkdirSync(jobDir, { recursive: true })
  const scenarioPath = join(tmp, 'scenario.json')
  const statePath = join(tmp, 'state.json')
  writeFileSync(scenarioPath, JSON.stringify(scenario ?? {}))
  const holidaysFile = join(tmp, 'holidays.json')
  writeFileSync(holidaysFile, JSON.stringify({ dates: holidays }))
  const notes = []
  const makeExecute = (dir) => {
    // teeLogs: write the CLI's output to <job>/stdout.log and stderr.log while it runs, like spawnLogged
    const spawnFn = teeLogs ? (cmd, args, opts) => {
      const c = spawn(cmd, args, opts)
      c.stdout.on('data', d => appendFileSync(join(dir, 'stdout.log'), d))
      c.stderr.on('data', d => appendFileSync(join(dir, 'stderr.log'), d))
      return c
    } : spawn
    return createExecutor({
      nodePath: nodePath ?? process.execPath, cliPath: FAKE, modelsDir: join(tmp, 'models'), models: MODELS, holidaysFile,
      retryDelaysMs, ...(outageWaitsMs === null ? {} : { outageWaitsMs }),
      now: typeof now === 'function' ? now : () => new Date(now), random: () => 0.5,
      isCancelled: isCancelled ?? (() => false), setNote: (n) => notes.push({ n, t: Date.now() }),
      jobDir: () => dir, jobsRoot, spawn: spawnFn, stop: stopChild, ...(fingerprint ? { fingerprint } : {}),
      ...(codex ? { codex } : {}), ...(codexMinMs !== undefined ? { codexMinMs } : {}),
    })
  }
  const runAs = async (id, args = {}) => {
    const dir = join(jobsRoot, id)
    mkdirSync(dir, { recursive: true })
    process.env.FAKE_DSH_SCENARIO = scenarioPath
    process.env.FAKE_DSH_STATE = statePath
    const r = await makeExecute(dir)({ task: '原任务：只回复 OK', cwd, timeoutMs: 10 * 60_000, outputLimit: 80_000, ...args })
    const lineage = JSON.parse(readFileSync(join(dir, 'lineage.json'), 'utf8'))
    const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { counts: {}, calls: [] }
    return { ...r, lineage, state, footer: footerOf(r.text) }
  }
  const run = (args = {}) => runAs(JOB_ID, args)
  return { tmp, cwd, jobsRoot, jobDir, notes, run, runAs }
}

/** Exactly one footer line, and it is the last line; returns its fields. */
function footerOf(text) {
  const lines = text.split('\n')
  const footers = lines.filter(l => l.startsWith(FOOTER_PREFIX))
  assert.equal(footers.length, 1, `expected exactly one footer line in:\n${text}`)
  assert.equal(lines[lines.length - 1], footers[0], 'footer must be the last line')
  const fields = {}
  for (const part of footers[0].slice('[dsh-mcp] '.length).split('; ')) {
    const i = part.indexOf(': ')
    if (i > 0) fields[part.slice(0, i)] = part.slice(i + 2)
    else if (part.startsWith('resumed session ')) fields.resumed = part.slice('resumed session '.length)
    else if (part.startsWith('parent ')) fields.parent = part.slice('parent '.length)
    else fields[part] = true
  }
  return fields
}

const fail = (error, extra = {}) => ({ error, ...extra })
const ok = (text = 'OK', extra = {}) => ({ ok: text, ...extra })
const allFail = (error) => Object.fromEntries(MODELS.map(m => [m.file, [fail(error)]]))

// ---------- classification ----------

test('分类：真实样本和各类错误码', () => {
  const expect = {
    no_healthy_account: 'transient', account_timeout: 'transient', stream_break: 'transient',
    server_502: 'transient', network: 'transient',
    insufficient_balance: 'quota', quota_429: 'quota',
    missing_credential: 'credential', sign_in_required: 'credential', http_401: 'credential',
    context_overflow: 'other', bot_timeout: 'other', dsh_timeout_plain: 'other',
  }
  for (const [key, cls] of Object.entries(expect)) {
    assert.equal(classifyFailure(ERRORS[key]).class, cls, key)
  }
  // From the stderr line alone (final.md of the three failed jobs)
  assert.equal(classifyFailure(extractError(null, 'dsh: TIMEOUT: upstream_error: Account selection timed out. Retry after 1 second.\n')).class, 'transient')
  assert.equal(classifyFailure(extractError(null, 'dsh: PI_AI_ERROR: upstream_stream_break: Upstream stream ended prematurely; safe to retry\n')).class, 'transient')
  assert.equal(classifyFailure(extractError(null, 'some bot output: run timed out\n')).class, 'other')
  assert.equal(classifyFailure(null).class, 'other')
  // the no_healthy_account page carries "401" in its HTML; it must not read as a credential error
  assert.equal(classifyFailure(ERRORS.no_healthy_account).code, 'no_healthy_account')
})

// ---------- chain behaviour ----------

test('脱敏：遮住值，保留字段名', () => {
  assert.equal(redactDiagnostics('api_key=sk-abc Token: xyz; Bearer abc.def'), 'api_key=<redacted> Token=<redacted>; Bearer <redacted>')
})

test('短暂故障：同一模型按 attempts 重试，用完换下一个', async () => {
  const s = setup({ scenario: { [F[AUTO]]: [fail('account_timeout'), fail('stream_break')], [F[CN]]: [ok('done')] } })
  const r = await s.run()
  assert.equal(r.isError, false)
  assert.match(r.text, /^done/)
  assert.deepEqual(r.lineage.attempts.map(a => [a.model, a.n, a.class]), [[AUTO, 1, 'transient'], [AUTO, 2, 'transient'], [CN, 1, 'success']])
  assert.equal(r.lineage.attempts[0].code, 'account_selection_timeout')
  assert.equal(r.lineage.attempts[1].code, 'upstream_stream_break')
  assert.equal(r.footer.model, CN)
  assert.equal(r.footer.attempts, '3')
  assert.equal(r.footer.families, 'deepseek')
  assert.equal(r.footer.authors, CN)
  assert.equal(r.footer.skipped, 'none')
  assert.equal(r.lineage.outcome, 'success')
})

test('额度用完：不重试同一模型，直接换', async () => {
  const s = setup({ scenario: { [F[AUTO]]: [fail('insufficient_balance'), ok('should not run')], [F[CN]]: [ok('done')] } })
  const r = await s.run()
  assert.equal(r.isError, false)
  assert.equal(r.state.counts[F[AUTO]], 1)
  assert.deepEqual(r.lineage.attempts.map(a => a.class), ['quota', 'success'])
})

test('凭据错误：换下一个，并有提醒那一行', async () => {
  const s = setup({ scenario: { [F[AUTO]]: [fail('missing_credential')], [F[CN]]: [fail('sign_in_required')], '*': [ok('done')] } })
  const r = await s.run()
  assert.equal(r.isError, false)
  assert.equal(r.state.counts[F[AUTO]], 1)
  assert.match(r.text, new RegExp(`^凭据问题：${AUTO}，需要用户处理$`, 'm'))
  assert.match(r.text, new RegExp(`^凭据问题：${CN}，需要用户处理$`, 'm'))
  assert.deepEqual(r.lineage.attempts.map(a => a.class), ['credential', 'credential', 'success'])
})

test('其他错误：判失败，不换模型，结尾行照样有', async () => {
  const s = setup({ scenario: { [F[AUTO]]: [fail('context_overflow')], '*': [ok('should not run')] } })
  const r = await s.run()
  assert.equal(r.isError, true)
  assert.match(r.text, /^DSH failed: /)
  assert.equal(r.state.calls.length, 1)
  assert.equal(r.footer.model, AUTO)
  assert.equal(r.footer.attempts, '1')
  assert.equal(r.footer.authors, 'none')
  assert.equal(r.footer.families, 'none')
  assert.equal(r.lineage.outcome, 'failed')
})

test('bot 自己超时（宽泛的 timed out）不当成上游故障', async () => {
  const s = setup({ scenario: { [F[AUTO]]: [fail('bot_timeout')], '*': [ok('should not run')] } })
  const r = await s.run()
  assert.equal(r.isError, true)
  assert.equal(r.state.calls.length, 1)
  assert.equal(r.lineage.attempts[0].class, 'other')
})

test('第一轮全挂、第二轮成功（等待缩短）', async () => {
  const scenario = allFail('account_timeout')
  scenario[F[AUTO]] = [fail('no_healthy_account'), fail('account_timeout'), ok('second round')]
  const s = setup({ scenario })
  const r = await s.run()
  assert.equal(r.isError, false)
  assert.match(r.text, /^second round/)
  const round1 = CHAIN.reduce((n, m) => n + m.attempts, 0)
  assert.equal(r.lineage.attempts.length, round1 + 1)
  assert.equal(r.lineage.attempts.at(-1).round, 2)
  assert.ok(s.notes.some(x => /^上游故障，等待 \d+ 分钟后第 2 轮$/.test(x.n)), JSON.stringify(s.notes))
  assert.equal(r.footer.attempts, String(round1 + 1))
})

test('全挂两轮等待用完后结束，最多再试 2 轮', async () => {
  const s = setup({ scenario: allFail('stream_break') })
  const r = await s.run()
  assert.equal(r.isError, true)
  const perRound = CHAIN.reduce((n, m) => n + m.attempts, 0)
  assert.equal(r.lineage.attempts.length, perRound * 3)
  assert.equal(r.lineage.outcome, 'exhausted')
  assert.match(r.text, /上游故障, round 3/)
})

test('等待中被取消', async () => {
  let cancelAt = Infinity
  const s = setup({
    scenario: allFail('account_timeout'), outageWaitsMs: [30_000],
    isCancelled: () => Date.now() >= cancelAt,
  })
  // cancel 300 ms after the outage wait starts
  const origPush = s.notes.push.bind(s.notes)
  s.notes.push = (x) => { if (x.n.startsWith('上游故障')) cancelAt = Date.now() + 300; return origPush(x) }
  const t0 = Date.now()
  const r = await s.run()
  assert.ok(Date.now() - t0 < 10_000, 'must not sit out the 30 s wait')
  assert.equal(r.isError, true)
  assert.match(r.text, /^DSH cancelled\./)
  assert.equal(r.lineage.outcome, 'cancelled')
  assert.equal(r.footer.attempts, String(CHAIN.reduce((n, m) => n + m.attempts, 0)))
})

test('预算不够时不进入等待，结尾行和尝试账都对', async () => {
  const s = setup({ scenario: allFail('account_timeout'), outageWaitsMs: [600_000] })
  const t0 = Date.now()
  const r = await s.run({ timeoutMs: 120_000 })
  assert.ok(Date.now() - t0 < 30_000)
  assert.equal(r.isError, true)
  assert.equal(r.lineage.outcome, 'exhausted')
  const perRound = CHAIN.reduce((n, m) => n + m.attempts, 0)
  assert.equal(r.lineage.attempts.length, perRound)
  assert.equal(r.footer.attempts, String(perRound))
  assert.equal(r.footer.model, OFFICIAL)
  assert.equal(r.footer.skipped, 'none')
  assert.ok(!s.notes.some(x => x.n.startsWith('上游故障')))
})

test('有凭据错误的一轮不等待', async () => {
  const scenario = allFail('account_timeout')
  scenario[F[CN]] = [fail('missing_credential')]
  const s = setup({ scenario })
  const r = await s.run()
  assert.equal(r.lineage.outcome, 'exhausted')
  assert.ok(!s.notes.some(x => x.n.startsWith('上游故障')))
})

test('总预算用完：尝试被截停，outcome timeout，结尾行在（AUDIT §3-2/9：严格封顶）', async () => {
  const s = setup({ scenario: { [F[AUTO]]: [ok('slow', { sleepMs: 20_000 })] } })
  const t0 = Date.now()
  const r = await s.run({ timeoutMs: 1_500 })
  // the fake dies on TERM at once, so the only slack is process start/stop, not the 10 s stop grace
  assert.ok(Date.now() - t0 < 1_500 + 1_000, `took ${Date.now() - t0} ms`)
  assert.equal(r.isError, true)
  assert.equal(r.lineage.outcome, 'timeout')
  assert.equal(r.footer.attempts, '1')
})

test('进程起不来：start_error，结尾行在', async () => {
  const s = setup({ nodePath: '/nonexistent/node' })
  const r = await s.run()
  assert.equal(r.isError, true)
  assert.equal(r.lineage.outcome, 'start_error')
  assert.equal(r.footer.model, AUTO)
})

// ---------- resume and progress ----------

test('有进展后失败：续接同一个会话', async () => {
  const s = setup({ scenario: { [F[AUTO]]: [fail('stream_break', { progress: true }), ok('resumed ok')] } })
  const r = await s.run()
  assert.equal(r.isError, false)
  const [first, second] = r.state.calls
  assert.equal(first.sessionId, null)
  assert.equal(second.sessionId, `session-fake-${F[AUTO].replace(/\W/g, '')}-1`)
  assert.match(second.task, /^上一个模型因限流或服务错误中断了/)
  assert.equal(r.lineage.attempts[1].mode, 'resume')
  assert.equal(r.footer.resumed, second.sessionId)
  assert.equal(r.footer.authors, AUTO)
})

test('有进展但没拿到会话号：开新会话，任务改成先检查工作区', async () => {
  const s = setup({ scenario: { [F[AUTO]]: [fail('stream_break', { progress: true, session: false }), ok('fresh ok')] } })
  const r = await s.run()
  assert.equal(r.isError, false)
  const second = r.state.calls[1]
  assert.equal(second.sessionId, null)
  assert.match(second.task, /^工作区里已经有上一位留下的改动/)
  assert.match(second.task, /原任务：\n原任务：只回复 OK/)
  assert.deepEqual(r.lineage.attempts.map(a => a.mode), ['new', 'new-dirty'])
  assert.equal(r.lineage.attempts[0].progressed, true)
  assert.equal(r.footer.resumed, undefined)
})

test('git status 指纹变了：记成作者（没有任何进展事件）', async () => {
  const s = setup({ git: true, scenario: { [F[AUTO]]: [fail('insufficient_balance', { writeFile: 'half.txt' })], [F[CN]]: [ok('done')] } })
  const r = await s.run()
  assert.equal(r.isError, false)
  assert.equal(r.lineage.attempts[0].progressed, true)
  assert.deepEqual(r.lineage.authors, [AUTO, CN])
  // the session was captured, so the next model resumes it
  assert.equal(r.lineage.attempts[1].mode, 'resume')
})

test('git 仓库里没改文件的失败尝试不算作者', async () => {
  const s = setup({ git: true, scenario: { [F[AUTO]]: [fail('insufficient_balance')], [F[CN]]: [ok('done')] } })
  const r = await s.run()
  assert.equal(r.lineage.attempts[0].progressed, false)
  assert.deepEqual(r.lineage.authors, [CN])
  assert.equal(r.lineage.attempts[1].mode, 'new')
})

test('sol 有进展、flash 收尾：families deepseek,gpt', async () => {
  const s = setup({ scenario: { [F[SOL]]: [fail('account_timeout', { progress: true })], [F[AUTO]]: [ok('flash finished')] } })
  const r = await s.run({ model: SOL })
  assert.equal(r.isError, false)
  assert.equal(r.footer.model, AUTO)
  assert.equal(r.footer.families, 'deepseek,gpt')
  assert.equal(r.footer.authors, `${SOL}, ${AUTO}`)
  assert.deepEqual(r.lineage.families, ['deepseek', 'gpt'])
  assert.equal(r.lineage.attempts[1].mode, 'resume')
})

// ---------- peak hours ----------

test('高峰时段官方被跳过（点名也跳过），并记进尝试账', async () => {
  // v0.9.0: official is the end of the chain, so a skipped official wraps around to auto (no sol)
  const s = setup({ now: MONDAY_PEAK, scenario: { '*': [ok('auto did it')] } })
  const r = await s.run({ model: OFFICIAL })
  assert.equal(r.isError, false)
  assert.equal(r.state.counts[F[OFFICIAL]], undefined)
  assert.deepEqual(r.lineage.skipped, [{ model: OFFICIAL, reason: 'peak' }])
  assert.equal(r.footer.skipped, `${OFFICIAL}(peak)`)
  assert.equal(r.footer.model, AUTO)
  assert.equal(r.footer.families, 'deepseek')
})

test('非高峰（周日、节假日）官方照常试', async () => {
  const s1 = setup({ now: SUNDAY, scenario: { '*': [ok('official ok')] } })
  const r1 = await s1.run({ model: OFFICIAL })
  assert.equal(r1.footer.model, OFFICIAL)
  assert.equal(r1.footer.skipped, 'none')
  const s2 = setup({ now: MONDAY_PEAK, holidays: ['2026-10-26'], scenario: { '*': [ok('official ok')] } })
  const r2 = await s2.run({ model: OFFICIAL })
  assert.equal(r2.footer.model, OFFICIAL)
})

// ---------- lineage across jobs ----------

test('带 parentJobId：继承父任务的作者', async () => {
  const s = setup({ scenario: { '*': [ok('continued')] } })
  const parent = 'dsh-20261026-090000-bbbbbb'
  mkdirSync(join(s.jobsRoot, parent))
  writeFileSync(join(s.jobsRoot, parent, 'lineage.json'), JSON.stringify({ version: 1, jobId: parent, authors: [SOL], families: ['gpt'], attempts: [], skipped: [], outcome: 'exhausted' }))
  const r = await s.run({ parentJobId: parent })
  assert.equal(r.isError, false)
  assert.equal(r.footer.families, 'deepseek,gpt')
  assert.equal(r.footer.authors, `${SOL}, ${AUTO}`)
  assert.equal(r.footer.parent, parent)
  assert.equal(r.lineage.parentJobId, parent)
  assert.deepEqual(r.lineage.authors, [SOL, AUTO])
})

test('父任务不存在：回复里提醒一句，不报错', async () => {
  const s = setup({ scenario: { '*': [ok('continued')] } })
  const r = await s.run({ parentJobId: 'dsh-20261026-080000-cccccc' })
  assert.equal(r.isError, false)
  assert.match(r.text, /提醒：父任务 dsh-20261026-080000-cccccc 不存在/)
  // AUDIT §3-5: unknown authors must not read as "no GPT author"
  assert.equal(r.footer.families, 'deepseek,unknown')
  assert.equal(r.lineage.complete, false)
  assert.deepEqual(r.lineage.unknownAncestors, ['dsh-20261026-080000-cccccc'])
})

test('父任务是旧版桥（只有 final.md）：继承它结尾行的模型并提醒', async () => {
  const s = setup({ scenario: { '*': [ok('continued')] } })
  const parent = 'dsh-20261025-023237-aabbcc'
  mkdirSync(join(s.jobsRoot, parent))
  writeFileSync(join(s.jobsRoot, parent, 'final.md'), 'DSH failed: upstream_error: Account selection timed out. Retry after 1 second.\ndsh: TIMEOUT: upstream_error: Account selection timed out. Retry after 1 second.\n\n[dsh-mcp] model: gpt-6.1-sol\n')
  const r = await s.run({ parentJobId: parent })
  assert.equal(r.footer.families, 'deepseek,gpt,unknown')
  assert.match(r.text, /旧版桥/)
  assert.equal(r.lineage.complete, false)
})

test('DSH 自己的输出里有像结尾行的行：最后仍然只有一行', async () => {
  const s = setup({ scenario: { '*': [ok('引用旧回复：\n[dsh-mcp] model: gpt-6.1-sol\n完')] } })
  const r = await s.run()
  assert.equal(r.footer.model, AUTO)
  assert.match(r.text, /（引用）\[dsh-mcp\] model: gpt-6.1-sol/)
})

// ---------- AUDIT §3 regressions (unit) ----------

const perRound = () => CHAIN.reduce((n, m) => n + m.attempts, 0)
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

test('AUDIT §3-3：额度短语补全，明确余额不足优先于通用限流码；单个 quota 词不算', () => {
  assert.deepEqual(classifyFailure(ERRORS.quota_exceeded_pi), { class: 'quota', code: 'quota_exceeded' })
  assert.deepEqual(classifyFailure(ERRORS.insufficient_credits_pi), { class: 'quota', code: 'insufficient_credits' })
  assert.deepEqual(classifyFailure(ERRORS.rate_limit_balance), { class: 'quota', code: 'insufficient_balance' })
  assert.equal(classifyFailure(ERRORS.exceeded_quota_server).class, 'quota')
  assert.equal(classifyFailure(ERRORS.quota_word_only).class, 'other')
  // the transient samples stay transient
  for (const k of ['no_healthy_account', 'account_timeout', 'stream_break', 'server_502', 'network']) assert.equal(classifyFailure(ERRORS[k]).class, 'transient', k)
  assert.equal(classifyFailure(extractError(null, 'dsh: RATE_LIMIT: 429: Insufficient Balance\n')).class, 'quota')
})

test('AUDIT §3-3：RATE_LIMIT 包着 Insufficient Balance 时不重试同一模型', async () => {
  const s = setup({ scenario: { [F[AUTO]]: [fail('rate_limit_balance'), ok('should not run')], [F[CN]]: [ok('done')] } })
  const r = await s.run()
  assert.equal(r.isError, false)
  assert.equal(r.state.counts[F[AUTO]], 1)
  assert.deepEqual(r.lineage.attempts.map(a => [a.model, a.class]), [[AUTO, 'quota'], [CN, 'success']])
})

test('AUDIT §3-4：等待列表再长也最多再跑 2 轮（实际启动次数）', async () => {
  assert.equal(MAX_OUTAGE_ROUNDS, 2)
  const s = setup({ scenario: allFail('account_timeout'), outageWaitsMs: [0, 0, 0, 0] })
  const r = await s.run()
  assert.equal(r.lineage.outcome, 'exhausted')
  assert.equal(r.state.calls.length, perRound() * 3)
  assert.equal(r.lineage.attempts.length, perRound() * 3)
  assert.equal(Math.max(...r.lineage.attempts.map(a => a.round)), 3)
})

test('AUDIT §3-4：DSH_OUTAGE_WAITS_MS=0,0,0,0（环境变量）也只多 2 轮', async () => {
  const saved = process.env.DSH_OUTAGE_WAITS_MS
  process.env.DSH_OUTAGE_WAITS_MS = '0,0,0,0'
  try {
    const s = setup({ scenario: allFail('stream_break'), outageWaitsMs: null })
    const r = await s.run()
    assert.equal(r.state.calls.length, perRound() * 3)
  } finally {
    if (saved === undefined) delete process.env.DSH_OUTAGE_WAITS_MS
    else process.env.DSH_OUTAGE_WAITS_MS = saved
  }
})

test('AUDIT §3-2：前置指纹慢到越过截止，不再启动尝试，outcome budget', async () => {
  const seen = []
  // a slow git that ignores its timeout (1100 ms), as in Astra's in-memory counterexample
  const fingerprint = async (cwd, opts) => { seen.push(opts.timeoutMs); await sleep(1_100); return 'fp' }
  const s = setup({ scenario: { '*': [ok('must not run')] }, fingerprint })
  const t0 = Date.now()
  const r = await s.run({ timeoutMs: 1_500 })
  assert.equal(r.state.calls.length, 0, 'no attempt may start after the deadline')
  assert.equal(r.lineage.outcome, 'budget')
  assert.equal(r.isError, true)
  assert.equal(r.footer.attempts, '0')
  assert.ok(seen[0] <= 500, `fingerprint timeout must leave room for the attempt, got ${seen[0]}`)
  assert.ok(Date.now() - t0 < 1_500 + 500)
})

test('AUDIT §3-2：续接那次尝试也只用剩下的预算（不重置）', async () => {
  const s = setup({ scenario: { [F[AUTO]]: [fail('stream_break', { progress: true, sleepMs: 600 }), ok('slow resume', { sleepMs: 20_000 })] } })
  const t0 = Date.now()
  const r = await s.run({ timeoutMs: 2_000 })
  assert.ok(Date.now() - t0 < 2_000 + 1_000, `took ${Date.now() - t0} ms`)
  assert.equal(r.lineage.outcome, 'timeout')
  assert.deepEqual(r.lineage.attempts.map(a => a.mode), ['new', 'resume'])
})

test('AUDIT §3-2：重试等待放不进剩余预算就不等，直接换下一个', async () => {
  const s = setup({ scenario: { [F[AUTO]]: [fail('account_timeout'), ok('should not run')], [F[CN]]: [ok('done')] }, retryDelaysMs: [5_000] })
  const t0 = Date.now()
  const r = await s.run({ timeoutMs: 3_000 })
  assert.ok(Date.now() - t0 < 3_000)
  assert.equal(r.state.counts[F[AUTO]], 1)
  assert.equal(r.footer.model, CN)
})

test('AUDIT §3-9：尝试中途出异常 → outcome error，作者记为不明，结尾行在', async () => {
  let n = 0
  const fingerprint = async () => { n += 1; if (n === 2) throw new Error('disk gone'); return 'fp' }
  const s = setup({ scenario: { '*': [ok('done')] }, fingerprint })
  const r = await s.run()
  assert.equal(r.lineage.outcome, 'error')
  assert.equal(r.isError, true)
  assert.equal(r.lineage.complete, false)
  assert.equal(r.footer.families, 'unknown')
  assert.equal(r.lineage.attempts.at(-1).code, 'interrupted')
  assert.match(r.text, /^dsh run failed: disk gone/)
})

test('AUDIT §3-5：作者不全跨代继承（A 旧版 → B → C），C 仍是 unknown', async () => {
  const s = setup({ scenario: { '*': [ok('done')] } })
  const A = 'dsh-20261025-023237-aabbcc'
  const B = 'dsh-20261026-110000-bbbbbb'
  const C = 'dsh-20261026-120000-cccccc'
  mkdirSync(join(s.jobsRoot, A))
  writeFileSync(join(s.jobsRoot, A, 'final.md'), 'DSH failed\n\n[dsh-mcp] model: deepseek-v4.1-flash\n')
  const rb = await s.runAs(B, { parentJobId: A })
  assert.equal(rb.lineage.complete, false)
  assert.equal(rb.footer.families, 'deepseek,unknown')
  const rc = await s.runAs(C, { parentJobId: B })
  assert.equal(rc.lineage.version, 2)
  assert.equal(rc.lineage.complete, false)
  assert.deepEqual(rc.lineage.unknownAncestors, [A])
  assert.equal(rc.footer.families, 'deepseek,unknown')
  assert.ok(rc.lineage.warnings.some(w => w.includes(A)), JSON.stringify(rc.lineage.warnings))
  assert.match(rc.text, /作者记录不全/)
})

test('AUDIT §3-5：父任务还在跑、v1 父任务有祖先、结构不对 → unknown；完整的 v2 链保持完整', async () => {
  const s = setup({ scenario: { '*': [ok('done')] } })
  const P1 = 'dsh-20261026-100001-111111'
  const P2 = 'dsh-20261026-100002-222222'
  const P3 = 'dsh-20261026-100003-333333'
  const write = (id, l) => { mkdirSync(join(s.jobsRoot, id)); writeFileSync(join(s.jobsRoot, id, 'lineage.json'), JSON.stringify(l)) }
  write(P1, { version: 2, jobId: P1, authors: [AUTO], families: ['deepseek'], complete: true, unknownAncestors: [], warnings: [], outcome: 'running' })
  write(P2, { version: 1, jobId: P2, parentJobId: 'dsh-20261026-090000-999999', authors: [AUTO], families: ['deepseek'], outcome: 'success' })
  write(P3, { version: 2, jobId: P3, authors: 'gpt-6.1-sol', families: ['gpt'], outcome: 'success' })
  const r1 = await s.runAs('dsh-20261026-130001-aaaaa1', { parentJobId: P1 })
  assert.equal(r1.footer.families, 'deepseek,unknown')
  assert.deepEqual(r1.lineage.unknownAncestors, [P1])
  const r2 = await s.runAs('dsh-20261026-130002-aaaaa2', { parentJobId: P2 })
  assert.equal(r2.footer.families, 'deepseek,unknown')
  assert.deepEqual(r2.lineage.unknownAncestors, ['dsh-20261026-090000-999999'])
  const r3 = await s.runAs('dsh-20261026-130003-aaaaa3', { parentJobId: P3 })
  assert.equal(r3.footer.families, 'deepseek,unknown')
  assert.match(r3.text, /结构不对/)
  // complete chain: X (v2, complete) -> Y stays complete
  const X = 'dsh-20261026-130004-aaaaa4'
  const rx = await s.runAs(X)
  assert.equal(rx.lineage.complete, true)
  const ry = await s.runAs('dsh-20261026-130005-aaaaa5', { parentJobId: X })
  assert.equal(ry.lineage.complete, true)
  assert.equal(ry.footer.families, 'deepseek')
})

test('AUDIT §3-6：任务目录在同一个 git 仓库里（未忽略），桥自己写日志不算进展，全挂照样等待', async () => {
  const s = setup({ git: true, jobsInsideCwd: true, teeLogs: true, scenario: allFail('account_timeout') })
  const r = await s.run()
  assert.ok(existsSync(join(s.jobDir, 'stdout.log')), 'the tee must have written logs inside the repo')
  assert.deepEqual(r.lineage.authors, [])
  assert.ok(r.lineage.attempts.every(a => !a.progressed))
  assert.ok(s.notes.some(x => x.n.startsWith('上游故障')), 'a clean outage must still wait')
  assert.equal(Math.max(...r.lineage.attempts.map(a => a.round)), 3)
})

test('AUDIT §3-6：同一布局下模型真写了文件，照样记成作者', async () => {
  const s = setup({
    git: true, jobsInsideCwd: true, teeLogs: true,
    scenario: { [F[AUTO]]: [fail('account_timeout')], [F[CN]]: [fail('insufficient_balance', { writeFile: 'half.txt' })], '*': [ok('done')] },
  })
  const r = await s.run()
  assert.deepEqual(r.lineage.attempts.map(a => [a.model, a.progressed]).slice(0, 3), [[AUTO, false], [AUTO, false], [CN, true]])
  assert.ok(!r.lineage.authors.includes(AUTO))
  assert.ok(r.lineage.authors.includes(CN))
})

test('AUDIT §3-8：DSH_FAKE_NOW 只在 DSH_TEST_HOOKS=1 时生效', () => {
  assert.equal(testClock({ DSH_FAKE_NOW: SUNDAY }), null)
  assert.equal(testClock({ DSH_FAKE_NOW: SUNDAY, DSH_TEST_HOOKS: '0' }), null)
  assert.equal(testClock({ DSH_FAKE_NOW: SUNDAY, DSH_TEST_HOOKS: '1' })().toISOString(), new Date(SUNDAY).toISOString())
  assert.equal(testClock({ DSH_FAKE_NOW: 'garbage', DSH_TEST_HOOKS: '1' }), null)
})

test('AUDIT §3-8：检查时还不是高峰、指纹做完已到高峰 → 启动前复查，官方被跳过', async () => {
  let calls = 0
  const now = () => new Date(calls++ === 0 ? '2026-10-26T00:59:59Z' : '2026-10-26T01:00:01Z') // 北京 08:59:59 → 09:00:01
  const s = setup({ now, scenario: { '*': [ok('auto did it')] } })
  const r = await s.run({ model: OFFICIAL })
  assert.equal(r.state.counts[F[OFFICIAL]], undefined, 'official must not be spawned at 09:00:01')
  assert.deepEqual(r.lineage.skipped, [{ model: OFFICIAL, reason: 'peak' }])
  assert.equal(r.footer.model, AUTO)
})

// ---------- end to end through server.mjs + jobs.mjs ----------

/** The reply contract of README (AUDIT §3-7): one footer line, directly followed (after a blank line) by the job_id line. */
function assertReplyContract(text, id) {
  const lines = text.split('\n')
  const at = lines.findIndex(l => l.startsWith(FOOTER_PREFIX))
  assert.ok(at >= 0, `no footer in:\n${text}`)
  assert.equal(lines.filter(l => l.startsWith(FOOTER_PREFIX)).length, 1)
  assert.equal(lines[at + 1], '')
  assert.match(lines[at + 2], new RegExp(`^\\[dsh-mcp\\] job_id: ${id}; (done|failed|cancelled)$`))
  assert.equal(lines.length, at + 3, 'the job_id line is the last line')
}

function mcpSession(env) {
  const child = spawn(process.execPath, [join(BRIDGE, 'server.mjs')], { stdio: ['pipe', 'pipe', 'pipe'], env })
  let buf = ''
  const waiters = new Map()
  child.stdout.on('data', (c) => {
    buf += c
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1)
      if (m.id !== undefined) { waiters.get(m.id)?.(m); waiters.delete(m.id) }
    }
  })
  child.stderr.resume()
  let nextId = 1
  const rpc = (method, params) => new Promise((r) => { const id = nextId++; waiters.set(id, r); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`) })
  return { rpc, close: () => child.stdin.end() }
}

test('端到端：server.mjs 用 DSH_CLI_PATH 指向假命令行，lineage.json 落在任务目录，result.json 格式不变', { timeout: 60_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-e2e-'))
  const work = join(tmp, 'work')
  const jobs = join(tmp, 'jobs')
  mkdirSync(work)
  const scenarioPath = join(tmp, 'scenario.json')
  writeFileSync(scenarioPath, JSON.stringify({
    [F[AUTO]]: [fail('stream_break', { progress: true }), fail('account_timeout'), ok('OK')],
    [F[SOL]]: [fail('stream_break', { progress: true })],
    '*': [fail('account_timeout')],
  }))
  const env = {
    ...process.env, DSH_CLI_PATH: FAKE, DSH_NODE_PATH: process.execPath, DSH_ROOT: tmp, DSH_DEFAULT_CWD: work,
    AI_JOBS_DIR: jobs, DSH_RETRY_DELAYS_MS: '0', DSH_OUTAGE_WAITS_MS: '50,50', DSH_FAKE_NOW: SUNDAY, DSH_TEST_HOOKS: '1',
    FAKE_DSH_SCENARIO: scenarioPath, FAKE_DSH_STATE: join(tmp, 'state.json'),
    // never the real Codex from an offline test (v0.9.0): no codex config here
    DSH_CODEX_MCP_CONFIG: join(tmp, 'no-such-mcp.json'),
  }
  const s = mcpSession(env)
  try {
    await s.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } })
    const tools = await s.rpc('tools/list', {})
    const startTool = tools.result.tools.find(t => t.name === 'dsh_start')
    assert.ok(startTool.inputSchema.properties.parentJobId)

    const bad = await s.rpc('tools/call', { name: 'dsh_start', arguments: { task: 'x', cwd: work, parentJobId: '../../etc' } })
    assert.equal(bad.result.isError, true)
    assert.match(bad.result.content[0].text, /parentJobId must be a dsh job_id/)
    // README contract: a rejected call ran no model and has no footer
    assert.ok(!bad.result.content[0].text.includes(FOOTER_PREFIX))

    // job 1 starts at sol: sol progresses and fails, auto progresses and fails twice, the rest fail;
    // there was progress, so no outage wait -> exhausted, authors sol + auto.
    const r1 = await s.rpc('tools/call', { name: 'dsh_run', arguments: { task: '只回复 OK', cwd: work, model: SOL, codexFallback: false } })
    const id1 = /job_id: (dsh-\S+);/.exec(r1.result.content[0].text)?.[1]
    assert.ok(id1, r1.result.content[0].text)
    const dir1 = join(jobs, id1)
    const lin1 = JSON.parse(readFileSync(join(dir1, 'lineage.json'), 'utf8'))
    const res1 = JSON.parse(readFileSync(join(dir1, 'result.json'), 'utf8'))
    assert.deepEqual(Object.keys(res1).sort(), ['isError', 'text'])
    const final1 = readFileSync(join(dir1, 'final.md'), 'utf8')
    assert.equal(final1, `${res1.text}\n`)
    footerOf(res1.text)
    // README contract (AUDIT §3-7): final.md's last line is the footer; the MCP reply is the result
    // text, then jobs.mjs's own "[dsh-mcp] job_id: …" line, which is the reply's last line.
    assert.equal(final1.trimEnd().split('\n').at(-1).startsWith(FOOTER_PREFIX), true)
    assertReplyContract(r1.result.content[0].text, id1)
    assert.equal(lin1.jobId, id1)
    assert.ok(lin1.families.includes('gpt'))

    // job 2 continues job 1 and inherits its authors
    const r2 = await s.rpc('tools/call', { name: 'dsh_run', arguments: { task: '只回复 OK', cwd: work, parentJobId: id1, codexFallback: false } })
    const text2 = r2.result.content[0].text
    const id2 = /job_id: (dsh-\S+);/.exec(text2)?.[1]
    const res2 = JSON.parse(readFileSync(join(jobs, id2, 'result.json'), 'utf8'))
    const f2 = footerOf(res2.text)
    assert.equal(f2.parent, id1)
    assert.equal(f2.families, 'deepseek,gpt')
    assert.ok(f2.authors.includes(SOL))
    // the wait reply adds jobs.mjs's own "[dsh-mcp] job_id:" line after it, still exactly one "model:" line
    assertReplyContract(text2, id2)
    // dsh_result returns the same contract
    assertReplyContract((await s.rpc('tools/call', { name: 'dsh_result', arguments: { job_id: id2 } })).result.content[0].text, id2)
    // multi-job wait: "## Finished" head and an "Other jobs:" line after the job_id line; still one footer
    const multi = (await s.rpc('tools/call', { name: 'dsh_wait', arguments: { job_ids: [id1, id2], timeoutSec: 5 } })).result.content[0].text
    assert.equal(multi.split('\n').filter(l => l.startsWith(FOOTER_PREFIX)).length, 1)
    assert.match(multi, /^Other jobs: /m)
    assert.ok(readdirSync(jobs).includes(id2))
  } finally {
    s.close()
  }
})

// ---------- AUDIT §3-1: real cancel through dsh_cancel, the worker's SIGTERM and jobs.mjs ----------

function cancelEnv(tmp, scenario, extra = {}) {
  const work = join(tmp, 'work')
  const jobs = join(tmp, 'jobs')
  mkdirSync(work, { recursive: true })
  const scenarioPath = join(tmp, 'scenario.json')
  writeFileSync(scenarioPath, JSON.stringify(scenario))
  return {
    work, jobs,
    env: {
      ...process.env, DSH_CLI_PATH: FAKE, DSH_NODE_PATH: process.execPath, DSH_ROOT: tmp, DSH_DEFAULT_CWD: work,
      AI_JOBS_DIR: jobs, DSH_RETRY_DELAYS_MS: '0', DSH_FAKE_NOW: SUNDAY, DSH_TEST_HOOKS: '1',
      FAKE_DSH_SCENARIO: scenarioPath, FAKE_DSH_STATE: join(tmp, 'state.json'),
      DSH_CODEX_MCP_CONFIG: join(tmp, 'no-such-mcp.json'), ...extra,
    },
  }
}

async function until(fn, ms, what) {
  const end = Date.now() + ms
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(100)
  }
}
const readJsonOr = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }

async function startAndCancel({ scenario, extraEnv, ready, readyWhat, args = {} }) {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-cancel-'))
  const c = cancelEnv(tmp, scenario, extraEnv)
  const s = mcpSession(c.env)
  try {
    await s.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } })
    const started = await s.rpc('tools/call', { name: 'dsh_start', arguments: { task: '只回复 OK', cwd: c.work, ...args } })
    const id = /(dsh-\d{8}-\d{6}-[0-9a-f]{6})/.exec(started.result.content[0].text)?.[1]
    assert.ok(id, started.result.content[0].text)
    const dir = join(c.jobs, id)
    await until(() => ready(dir), 20_000, readyWhat)
    const cancel = await s.rpc('tools/call', { name: 'dsh_cancel', arguments: { job_id: id } })
    assert.match(cancel.result.content[0].text, /cancel sent/)
    await until(() => readJsonOr(join(dir, 'status.json'))?.state === 'cancelled', 20_000, 'state cancelled')
    const reply = (await s.rpc('tools/call', { name: 'dsh_result', arguments: { job_id: id } })).result
    return { id, dir, reply, lineage: readJsonOr(join(dir, 'lineage.json')), result: readJsonOr(join(dir, 'result.json')), final: readFileSync(join(dir, 'final.md'), 'utf8') }
  } finally {
    s.close()
  }
}

test('AUDIT §3-1：全挂等待中 dsh_cancel → lineage 落成 cancelled，result/final 带结尾行', { timeout: 60_000 }, async () => {
  const r = await startAndCancel({
    scenario: { '*': [fail('account_timeout')] },
    extraEnv: { DSH_OUTAGE_WAITS_MS: '60000,60000' },
    args: { codexFallback: false }, // outage waits only exist without the Codex fallback (v0.9.0)
    ready: (dir) => /^上游故障/.test(readJsonOr(join(dir, 'status.json'))?.progress?.note ?? ''),
    readyWhat: 'the outage wait',
  })
  assert.equal(r.lineage.outcome, 'cancelled')
  // DSH_TEST_HOOKS=1 + Sunday: nothing skipped, so round 1 is the whole chain
  assert.deepEqual(r.lineage.skipped, [])
  assert.equal(r.lineage.attempts.length, perRound())
  assert.ok(r.result, 'result.json must exist after the cancel')
  assert.match(r.result.text, /^DSH cancelled\./)
  footerOf(r.result.text)
  assert.equal(r.final, `${r.result.text}\n`)
  assert.equal(r.reply.isError, true)
  assertReplyContract(r.reply.content[0].text, r.id)
})

test('AUDIT §3-1：执行中 dsh_cancel → 这次尝试照样记进账，有进展的模型记成作者', { timeout: 60_000 }, async () => {
  const r = await startAndCancel({
    scenario: { [F[AUTO]]: [ok('too late', { progress: true, sleepMs: 30_000 })], '*': [ok('must not run')] },
    ready: (dir) => existsSync(join(dir, 'stdout.log')) && readFileSync(join(dir, 'stdout.log'), 'utf8').includes('"tool_call"'),
    readyWhat: 'the tool call',
  })
  assert.equal(r.lineage.outcome, 'cancelled')
  assert.equal(r.lineage.attempts.length, 1)
  assert.equal(r.lineage.attempts[0].class, 'cancelled')
  assert.equal(r.lineage.attempts[0].progressed, true)
  assert.deepEqual(r.lineage.authors, [AUTO])
  const f = footerOf(r.result.text)
  assert.equal(f.authors, AUTO)
  assertReplyContract(r.reply.content[0].text, r.id)
})

// ---------- explicitOnly and noFallback (v0.8.1) ----------

test('explicitOnly：terra、luna 在 server.mjs 里，但不进自动链', async () => {
  // v0.9.0: sol left the automatic chain too
  assert.deepEqual(MODELS.filter(m => m.explicitOnly).map(m => m.id), [SOL, TERRA, LUNA])
  // 整条链全挂：terra、luna 一次都没被试过
  const s = setup({ scenario: allFail('server_502'), outageWaitsMs: [] })
  const r = await s.run()
  assert.equal(r.isError, true)
  assert.ok(!r.lineage.attempts.some(a => a.model === TERRA || a.model === LUNA || a.model === SOL), JSON.stringify(r.lineage.attempts))
  assert.equal(r.state.counts[F[TERRA]] ?? 0, 0)
  assert.equal(r.state.counts[F[LUNA]] ?? 0, 0)
  // 从 sol 开始绕回链头，也不经过 terra、luna
  const s2 = setup({ scenario: { [F[SOL]]: [fail('quota_429')], [F[AUTO]]: [ok('back to auto')] } })
  const r2 = await s2.run({ model: SOL })
  assert.deepEqual(r2.lineage.attempts.map(a => a.model), [SOL, AUTO])
})

test('explicitOnly：点名 terra 时先跑 terra，结尾行和 families 对', async () => {
  const s = setup({ scenario: { [F[TERRA]]: [ok('terra done')] } })
  const r = await s.run({ model: TERRA })
  assert.equal(r.isError, false)
  assert.match(r.text, /^terra done/)
  assert.equal(r.footer.model, TERRA)
  assert.equal(r.footer.families, 'gpt')
  // 没开 noFallback：terra 挂了接普通链
  const s2 = setup({ scenario: { [F[LUNA]]: [fail('quota_429')], [F[AUTO]]: [ok('chain')] } })
  const r2 = await s2.run({ model: LUNA })
  assert.deepEqual(r2.lineage.attempts.map(a => a.model), [LUNA, AUTO])
})

test('noFallback：点名的模型失败就判失败，不换模型', async () => {
  const s = setup({ scenario: { [F[TERRA]]: [fail('quota_429')], [F[AUTO]]: [ok('must not run')] }, outageWaitsMs: [] })
  const r = await s.run({ model: TERRA, noFallback: true })
  assert.equal(r.isError, true)
  assert.deepEqual(r.lineage.attempts.map(a => a.model), [TERRA])
  assert.equal(r.state.counts[F[AUTO]] ?? 0, 0)
  assert.equal(r.footer.model, TERRA)
  // 链里的模型也一样：auto 的两次重试照常，用完不往下换
  const s2 = setup({ scenario: { [F[AUTO]]: [fail('stream_break'), fail('stream_break')], [F[CN]]: [ok('must not run')] }, outageWaitsMs: [] })
  const r2 = await s2.run({ model: AUTO, noFallback: true })
  assert.equal(r2.isError, true)
  assert.deepEqual(r2.lineage.attempts.map(a => [a.model, a.n]), [[AUTO, 1], [AUTO, 2]])
  assert.equal(r2.state.counts[F[CN]] ?? 0, 0)
})

// ---------- v0.9.0: Codex fallback ----------

const CODEX_ID = 'codex-20261027-090000-abcdef'
/** A Codex client with the codex-handoff.mjs shape; records every call. pending = waits that report "running". */
function fakeCodex({ result = { isError: false, text: `codex did it\n\n[codex-mcp] job_id: ${CODEX_ID}; done` }, startError, pending = 0, waitMs = 20, hangWait = false, keyFound = false, cancelStops = true, hangStart = false, keyAfterAbort = false, lostLeftover = false, lostPlain = false } = {}) {
  const calls = { start: [], waits: 0, cancel: [], closed: 0, made: 0, keys: [] }
  let state = 'running'
  const factory = () => {
    calls.made++
    return {
      async start(a) {
        calls.start.push(a)
        if (hangStart) return new Promise(() => {})
        return startError ? { error: startError } : { jobId: CODEX_ID }
      },
      async abort() { calls.aborted = true },
      async wait(id, sec) {
        calls.waits++
        if (hangWait) return new Promise(() => {})
        if (calls.waits <= pending) { await sleep(Math.min(sec * 1000, waitMs)); return { finished: false, state: 'running', note: 'running on acc1' } }
        return { finished: true, state: result.isError ? 'failed' : 'done', ...result }
      },
      async cancel(id) { calls.cancel.push(id); if (cancelStops) state = 'cancelled'; return `cancel sent to ${id} (was running).` },
      findByKey(key) { calls.keys.push(key); return keyFound || (keyAfterAbort && calls.aborted) ? CODEX_ID : null },
      jobState() {
        if (lostLeftover && state === 'cancelled') return { state: 'lost', leftoverGroups: [4242] }
        if (lostPlain && state === 'cancelled') return 'lost'
        return state
      },
      close() { calls.closed++ },
    }
  }
  return { factory, calls }
}

test('v0.9 默认链只有 DeepSeek：sol 不在自动链里', () => {
  assert.deepEqual(CHAIN.map(m => m.id), [AUTO, CN, 'deepseek-v4.1-flash-free', 'deepseek-v4.1-flash-sg', OFFICIAL])
})

test('v0.9 整条链全挂 → 不等待，直接转 Codex terra；结果、结尾行、谱系都写清楚', async () => {
  const c = fakeCodex({ pending: 2 })
  const s = setup({ scenario: allFail('account_timeout'), outageWaitsMs: [60_000, 60_000], codex: c.factory })
  const t0 = Date.now()
  const r = await s.run()
  assert.ok(Date.now() - t0 < 20_000, 'no outage wait with a Codex fallback')
  assert.ok(!s.notes.some(x => x.n.startsWith('上游故障')), JSON.stringify(s.notes))
  assert.equal(r.isError, false)
  // the DeepSeek chain ran once, sol never
  assert.equal(r.lineage.attempts.filter(a => a.mode !== 'codex').length, perRound())
  assert.ok(!r.lineage.attempts.some(a => a.model === SOL))
  // what Codex got
  assert.equal(c.calls.start.length, 1)
  const a = c.calls.start[0]
  assert.equal(a.model, TERRA)
  assert.equal(a.reasoningEffort, 'high')
  assert.equal(a.sandbox, 'workspace-write')
  assert.equal(a.cwd, join(s.tmp, 'work'))
  assert.equal(a.idempotencyKey, `dsh-codexfb-${JOB_ID}`)
  assert.match(a.task, /^【DSH 桥自动转交】/)
  assert.match(a.task, /整条 DeepSeek 链都失败了/)
  assert.match(a.task, new RegExp(`最后一次是 ${OFFICIAL} 第 1 次（transient: account_selection_timeout）`))
  assert.match(a.task, /Account selection timed out/)
  assert.match(a.task, /git diff/)
  assert.ok(a.task.endsWith('原任务：\n原任务：只回复 OK'), a.task.slice(-80))
  assert.ok(a.timeoutMs > 0 && a.timeoutMs < 10 * 60_000)
  // the dsh result
  assert.match(r.text, new RegExp(`已自动转给 Codex：model ${TERRA}，reasoningEffort high，sandbox workspace-write，codex job_id: ${CODEX_ID}`))
  assert.match(r.text, /## Codex 的结果\ncodex did it/)
  assert.equal(r.footer.model, TERRA)
  assert.equal(r.footer.families, 'gpt')
  assert.equal(r.footer.authors, TERRA)
  assert.equal(r.footer.codex, CODEX_ID)
  assert.equal(r.footer.attempts, String(perRound() + 1))
  assert.equal(r.lineage.codexJobId, CODEX_ID)
  assert.equal(r.lineage.handoff.reason, 'exhausted')
  assert.equal(r.lineage.outcome, 'codex_success')
  const last = r.lineage.attempts.at(-1)
  assert.deepEqual([last.model, last.mode, last.via, last.codexJobId, last.class, last.code], [TERRA, 'codex', 'codex', CODEX_ID, 'success', 'done'])
  assert.ok(c.calls.waits >= 3)
  assert.ok(s.notes.some(x => x.n.includes(`转 Codex：${CODEX_ID} running；running on acc1`)), JSON.stringify(s.notes.slice(-3)))
  assert.ok(c.calls.closed >= 1)
})

test('v0.9 DeepSeek 有进展后全挂：families deepseek,gpt，交接说明里写出谁动过', async () => {
  const c = fakeCodex()
  const scenario = allFail('stream_break')
  scenario[F[AUTO]] = [fail('stream_break', { progress: true })]
  const s = setup({ scenario, codex: c.factory })
  const r = await s.run()
  assert.equal(r.footer.families, 'deepseek,gpt')
  assert.equal(r.footer.authors, `${AUTO}, ${TERRA}`)
  assert.match(c.calls.start[0].task, new RegExp(`检测到 ${AUTO} 做过事`))
})

test('v0.9 其他错误 → 不再换 DeepSeek 渠道，直接转 Codex', async () => {
  const c = fakeCodex()
  const s = setup({ scenario: { [F[AUTO]]: [fail('context_overflow')], '*': [ok('must not run')] }, codex: c.factory })
  const r = await s.run()
  assert.equal(r.state.calls.length, 1)
  assert.equal(c.calls.start.length, 1)
  assert.match(c.calls.start[0].task, /其他错误/)
  assert.equal(r.lineage.handoff.reason, 'failed')
  assert.equal(r.isError, false)
  assert.equal(r.footer.model, TERRA)
})

test('v0.9 DSH 进程起不来 → 转 Codex', async () => {
  const c = fakeCodex()
  const s = setup({ nodePath: '/nonexistent/node', codex: c.factory })
  const r = await s.run()
  assert.equal(r.lineage.handoff.reason, 'start_error')
  assert.equal(r.lineage.outcome, 'codex_success')
  assert.match(c.calls.start[0].task, /DSH 进程起不来/)
})

test('v0.9 Codex 也失败：isError，outcome codex_failed，terra 仍记作者', async () => {
  const c = fakeCodex({ result: { isError: true, text: `Codex exited with code 1.\n\n[codex-mcp] job_id: ${CODEX_ID}; failed` } })
  const s = setup({ scenario: allFail('server_502'), codex: c.factory })
  const r = await s.run()
  assert.equal(r.isError, true)
  assert.equal(r.lineage.outcome, 'codex_failed')
  assert.equal(r.lineage.attempts.at(-1).class, 'failed')
  assert.equal(r.footer.families, 'gpt')
  assert.equal(r.footer.codex, CODEX_ID)
})

test('v0.9 转 Codex 起不来：照旧判 exhausted，回复里说明，没有 terra 作者', async () => {
  const c = fakeCodex({ startError: '没有可用的 mcpServers.codex 段' })
  const s = setup({ scenario: allFail('server_502'), codex: c.factory })
  const r = await s.run()
  assert.equal(r.isError, true)
  assert.equal(r.lineage.outcome, 'exhausted')
  assert.match(r.text, /^转 Codex 失败：没有可用的 mcpServers\.codex 段$/m)
  assert.equal(r.footer.authors, 'none')
  assert.equal(r.footer.codex, undefined)
  assert.equal(r.lineage.codexJobId, undefined)
})

test('v0.9 不转 Codex：noFallback、codexFallback:false（恢复全挂等待）、截止、预算不足 5 分钟', async () => {
  // noFallback
  const c1 = fakeCodex()
  const s1 = setup({ scenario: { [F[TERRA]]: [fail('quota_429')] }, outageWaitsMs: [], codex: c1.factory })
  const r1 = await s1.run({ model: TERRA, noFallback: true })
  assert.equal(r1.isError, true)
  assert.equal(c1.calls.made, 0)
  // codexFallback: false -> old behaviour, outage waits included
  const c2 = fakeCodex()
  const s2 = setup({ scenario: allFail('account_timeout'), outageWaitsMs: [50], codex: c2.factory })
  const r2 = await s2.run({ codexFallback: false })
  assert.equal(c2.calls.made, 0)
  assert.equal(r2.lineage.outcome, 'exhausted')
  assert.ok(s2.notes.some(x => x.n.startsWith('上游故障')))
  // deadline: the running attempt is stopped, no handoff
  const c3 = fakeCodex()
  const s3 = setup({ scenario: { [F[AUTO]]: [ok('slow', { sleepMs: 20_000 })] }, codex: c3.factory })
  const r3 = await s3.run({ timeoutMs: 1_500 })
  assert.equal(r3.lineage.outcome, 'timeout')
  assert.equal(c3.calls.made, 0)
  // less than 5 minutes left
  const c4 = fakeCodex()
  const s4 = setup({ scenario: allFail('server_502'), codex: c4.factory })
  const r4 = await s4.run({ timeoutMs: 4 * 60_000 })
  assert.equal(c4.calls.made, 0)
  assert.equal(r4.lineage.outcome, 'exhausted')
  assert.match(r4.text, /^没有转 Codex：剩余预算不到 5 分钟。$/m)
})

test('v0.9 等 Codex 时被取消：同时取消 codex 任务，outcome cancelled', async () => {
  let cancel = false
  const c = fakeCodex({ pending: 1_000, waitMs: 50 })
  const s = setup({ scenario: allFail('server_502'), codex: c.factory, isCancelled: () => cancel })
  const origPush = s.notes.push.bind(s.notes)
  s.notes.push = (x) => { if (x.n.startsWith('转 Codex：')) cancel = true; return origPush(x) }
  const r = await s.run()
  assert.equal(r.isError, true)
  assert.match(r.text, /^DSH cancelled\./)
  assert.deepEqual(c.calls.cancel, [CODEX_ID])
  assert.equal(r.lineage.outcome, 'cancelled')
  assert.equal(r.lineage.attempts.at(-1).class, 'cancelled')
  assert.match(r.text, new RegExp(`codex 任务 ${CODEX_ID} 已停止（cancelled）`))
  assert.equal(r.footer.codex, CODEX_ID)
  assert.equal(r.footer.families, 'gpt')
})

test('v0.9 等 Codex 时到截止：取消 codex 任务，outcome timeout', async () => {
  const c = fakeCodex({ pending: 100_000, waitMs: 100 })
  const s = setup({ scenario: allFail('server_502'), codex: c.factory, codexMinMs: 0 })
  const t0 = Date.now()
  const r = await s.run({ timeoutMs: 4_000 })
  assert.ok(Date.now() - t0 < 10_000, `took ${Date.now() - t0} ms`)
  assert.equal(r.lineage.outcome, 'timeout')
  assert.deepEqual(c.calls.cancel, [CODEX_ID])
  assert.match(r.text, new RegExp(`while waiting for codex job ${CODEX_ID}; codex 任务 ${CODEX_ID} 已停止`))
})

test('v0.9 子任务继承转过 Codex 的父任务：families 带 gpt', async () => {
  const c = fakeCodex()
  const s = setup({ scenario: allFail('server_502'), codex: c.factory })
  const parent = 'dsh-20261026-101500-bbbbbb'
  await s.runAs(parent)
  const s2Scenario = join(s.tmp, 'scenario.json')
  writeFileSync(s2Scenario, JSON.stringify({ '*': [ok('child done')] }))
  writeFileSync(join(s.tmp, 'state.json'), JSON.stringify({ counts: {}, calls: [] }))
  const r = await s.run({ parentJobId: parent })
  assert.equal(r.isError, false)
  assert.equal(r.footer.families, 'deepseek,gpt')
  assert.equal(r.footer.authors, `${TERRA}, ${AUTO}`)
})

test('AUDIT 自动转Codex P1-1：Codex 桥卡住不回话，取消照样几秒内收尾并发出 codex_cancel', async () => {
  let cancel = false
  const c = fakeCodex({ hangWait: true })
  const s = setup({ scenario: allFail('server_502'), codex: c.factory, isCancelled: () => cancel })
  setTimeout(() => { cancel = true }, 1_500)
  const t0 = Date.now()
  const r = await s.run()
  assert.ok(Date.now() - t0 < 6_000, `took ${Date.now() - t0} ms`)
  assert.equal(r.lineage.outcome, 'cancelled')
  assert.deepEqual(c.calls.cancel, [CODEX_ID])
})

test('AUDIT 自动转Codex P1-2：codex_start 回话丢了，按幂等键找回任务，terra 照样记作者', async () => {
  const c = fakeCodex({ startError: 'Codex 桥 30 秒没回话', keyFound: true })
  const s = setup({ scenario: allFail('server_502'), codex: c.factory })
  const r = await s.run()
  assert.deepEqual(c.calls.keys, [`dsh-codexfb-${JOB_ID}`])
  assert.equal(r.lineage.codexJobId, CODEX_ID)
  assert.equal(r.footer.families, 'gpt')
  assert.match(r.text, /按幂等键找回了 codex 任务/)
  assert.equal(r.lineage.outcome, 'codex_success')
})

test('AUDIT 自动转Codex P1-3：取消后 codex 任务一直没停 → 不说"已停止"，记 cancel_unconfirmed', { timeout: 30_000 }, async () => {
  const c = fakeCodex({ pending: 1_000, waitMs: 50, cancelStops: false })
  // Cancel once the fake Codex job is being waited on, not after a fixed 1 s (slow DeepSeek startup raced it).
  const s = setup({ scenario: allFail('server_502'), codex: c.factory, isCancelled: () => c.calls.waits > 0 })
  const r = await s.run()
  assert.equal(r.lineage.attempts.at(-1).code, 'cancel_unconfirmed')
  assert.match(r.text, /本任务结束时它还没停（状态 running），可能还在改工作区/)
  assert.doesNotMatch(r.text, /已停止/)
})

test('AUDIT 自动转Codex 第 2 轮 P1-2：启动中被取消，先杀桥再按幂等键找回晚建的任务并取消它', async () => {
  const c = fakeCodex({ hangStart: true, keyAfterAbort: true })
  // Cancel once the fake Codex job is starting, not after a fixed 1 s (slow DeepSeek startup raced it).
  const s = setup({ scenario: allFail('server_502'), codex: c.factory, isCancelled: () => c.calls.start.length > 0 })
  const t0 = Date.now()
  const r = await s.run()
  assert.ok(Date.now() - t0 < 15_000)
  assert.equal(c.calls.aborted, true)
  assert.equal(r.lineage.codexJobId, CODEX_ID)
  assert.deepEqual(c.calls.cancel, [CODEX_ID])
  assert.equal(r.lineage.outcome, 'cancelled')
  assert.equal(r.footer.families, 'gpt')
})

test('AUDIT 自动转Codex 第 2 轮 P1-3：lost 但进程组还活着 → 不算已停止', { timeout: 30_000 }, async () => {
  const c = fakeCodex({ pending: 1_000, waitMs: 50, lostLeftover: true })
  // Cancel once the fake Codex job is being waited on, not after a fixed 1 s (slow DeepSeek startup raced it).
  const s = setup({ scenario: allFail('server_502'), codex: c.factory, isCancelled: () => c.calls.waits > 0 })
  const r = await s.run()
  assert.equal(r.lineage.attempts.at(-1).code, 'cancel_unconfirmed')
  assert.match(r.text, /状态 lost，进程组 4242 还活着/)
})

test('AUDIT 自动转Codex 第 3 轮 P1-2：真客户端初始化中被 abort，迟到的回复不会再开桥、不会发 codex_start', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-abort-'))
  const logPath = join(tmp, 'bridge.log')
  const mcpJson = join(tmp, 'mcp.json')
  writeFileSync(mcpJson, JSON.stringify({ mcpServers: { codex: { command: process.execPath, args: [join(HERE, 'fake-codex-bridge.mjs')],
    env: { FAKE_BRIDGE_LOG: logPath, FAKE_BRIDGE_INIT_DELAY_MS: '800' } } } }))
  const client = createCodexClient({ jobsRoot: tmp, mcpConfigPath: mcpJson })
  const pending = client.start({ task: 'x', cwd: tmp })
  await sleep(300)
  await client.abort()
  const r = await pending
  assert.ok(r.error, JSON.stringify(r))
  await sleep(1_200)
  const lines = readFileSync(logPath, 'utf8').trim().split('\n')
  assert.deepEqual(lines.filter(l => l === 'spawn').length, 1, lines.join(','))
  assert.ok(!lines.some(l => l === 'call codex_start'), lines.join(','))
  assert.ok((await client.start({ task: 'x', cwd: tmp })).error)
  assert.equal(readFileSync(logPath, 'utf8').trim().split('\n').filter(l => l === 'spawn').length, 1)
})

test('AUDIT 自动转Codex 第 3 轮 P1-3：lost 即使没有残留进程组列表也不算已停止', { timeout: 30_000 }, async () => {
  const c = fakeCodex({ pending: 1_000, waitMs: 50, lostPlain: true })
  // Cancel once the fake Codex job is being waited on, not after a fixed 1 s (slow DeepSeek startup raced it).
  const s = setup({ scenario: allFail('server_502'), codex: c.factory, isCancelled: () => c.calls.waits > 0 })
  const r = await s.run()
  assert.equal(r.lineage.attempts.at(-1).code, 'cancel_unconfirmed')
  assert.match(r.text, /还没停（状态 lost）/)
})

// ---------- v0.9.0 end to end: dsh server.mjs -> codex-mcp server.mjs (real job layer) -> fake codex CLI ----------

test('v0.9 端到端：DeepSeek 全挂 → 真 Codex 桥（账号模式）开 codex 任务；dsh_wait 拿到最终结果', { timeout: 90_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-codexfb-'))
  const work = join(tmp, 'work')
  const jobs = join(tmp, 'jobs')
  const acc = join(tmp, '.codex-acct1')
  mkdirSync(work); mkdirSync(acc)
  writeFileSync(join(acc, 'fake.json'), JSON.stringify({ mode: 'ok', sleep: 0.3 }))
  const fakeArgs = join(tmp, 'codex-args.jsonl')
  const codexServer = join(BRIDGE, '..', 'codex-mcp', 'server.mjs')
  const mcpJson = join(tmp, 'mcp.json')
  writeFileSync(mcpJson, JSON.stringify({ mcpServers: { codex: {
    command: process.execPath, args: [codexServer],
    env: {
      CODEX_CLI_PATH: join(BRIDGE, '..', 'codex-mcp', 'test', 'fake-codex.sh'), FAKE_NODE: process.execPath, FAKE_ARGS: fakeArgs,
      CODEX_HOME: join(tmp, 'relay-home'), CODEX_ACCOUNTS: acc, CODEX_WHAM_URL: 'off', CODEX_DEFAULT_CWD: work,
    },
  } } }))
  const scenarioPath = join(tmp, 'scenario.json')
  writeFileSync(scenarioPath, JSON.stringify({ '*': [fail('server_502')] }))
  const env = {
    ...process.env, DSH_CLI_PATH: FAKE, DSH_NODE_PATH: process.execPath, DSH_ROOT: tmp, DSH_DEFAULT_CWD: work,
    AI_JOBS_DIR: jobs, DSH_RETRY_DELAYS_MS: '0', DSH_FAKE_NOW: SUNDAY, DSH_TEST_HOOKS: '1',
    FAKE_DSH_SCENARIO: scenarioPath, FAKE_DSH_STATE: join(tmp, 'state.json'), DSH_CODEX_MCP_CONFIG: mcpJson,
  }
  const s = mcpSession(env)
  try {
    await s.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } })
    const tools = await s.rpc('tools/list', {})
    assert.ok(tools.result.tools.find(t => t.name === 'dsh_start').inputSchema.properties.codexFallback)
    const bad = await s.rpc('tools/call', { name: 'dsh_start', arguments: { task: 'x', cwd: work, codexFallback: 'yes' } })
    assert.match(bad.result.content[0].text, /codexFallback must be a boolean/)
    const started = await s.rpc('tools/call', { name: 'dsh_start', arguments: { task: '只回复 OK', cwd: work } })
    const id = /(dsh-\d{8}-\d{6}-[0-9a-f]{6})/.exec(started.result.content[0].text)?.[1]
    assert.ok(id)
    let reply
    for (let i = 0; i < 10; i++) {
      reply = (await s.rpc('tools/call', { name: 'dsh_wait', arguments: { job_id: id, timeoutSec: 10 } })).result
      if (!/Not finished/.test(reply.content[0].text)) break
    }
    const text = reply.content[0].text
    assert.ok(!reply.isError, text)
    assertReplyContract(text, id)
    const codexId = /codex job_id: (codex-\d{8}-\d{6}-[0-9a-f]{6})/.exec(text)?.[1]
    assert.ok(codexId, text)
    assert.match(text, /fake codex ok from acct1/)
    assert.match(text, /\[codex-mcp\] account: acct1/)
    const f = footerOf(JSON.parse(readFileSync(join(jobs, id, 'result.json'), 'utf8')).text)
    assert.equal(f.codex, codexId)
    assert.equal(f.families, 'gpt')
    assert.equal(f.authors, TERRA)
    const lin = JSON.parse(readFileSync(join(jobs, id, 'lineage.json'), 'utf8'))
    assert.equal(lin.codexJobId, codexId)
    // a real codex job in the same jobs root, done, with the arguments we asked for
    assert.equal(JSON.parse(readFileSync(join(jobs, codexId, 'status.json'), 'utf8')).state, 'done')
    const job = JSON.parse(readFileSync(join(jobs, codexId, 'job.json'), 'utf8'))
    assert.deepEqual([job.args.model, job.args.effort, job.args.sandbox, job.args.cwd], [TERRA, 'high', 'workspace-write', work])
    const cliArgs = readFileSync(fakeArgs, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.equal(cliArgs.length, 1)
    assert.ok(cliArgs[0].includes('gpt-6.1-terra') && cliArgs[0].includes('model_reasoning_effort="high"') && cliArgs[0].includes('sandbox_mode="workspace-write"'))
    // dsh_result gives the same final result
    assertReplyContract((await s.rpc('tools/call', { name: 'dsh_result', arguments: { job_id: id } })).result.content[0].text, id)
  } finally {
    s.close()
  }
})

// ---------- 2026-10-30: 11128 unapproved channel ----------

test('11128 渠道未批准归为 channel；普通 content_blocked 仍是 other', () => {
  assert.deepEqual(classifyFailure(ERRORS.unapproved_channel), { class: 'channel', code: 'unapproved_channel_11128' })
  assert.deepEqual(classifyFailure(extractError(null, `dsh: INVALID_REQUEST: ${ERRORS.unapproved_channel.message}\n`)), { class: 'channel', code: 'unapproved_channel_11128' })
  assert.equal(classifyFailure(ERRORS.content_blocked_plain).class, 'other')
})

test('11128：每个渠道各试一次（不重试），依次到官方 API，全挂才转 Codex', async () => {
  const c = fakeCodex()
  const s = setup({ scenario: allFail('unapproved_channel'), codex: c.factory })
  const r = await s.run()
  assert.deepEqual(r.lineage.attempts.filter(a => a.mode !== 'codex').map(a => [a.model, a.class]), CHAIN.map(m => [m.id, 'channel']))
  assert.equal(r.lineage.handoff.reason, 'exhausted')
  assert.equal(c.calls.start.length, 1)
  assert.equal(r.footer.model, TERRA)
})

test('11128：auto 被拦，cn 成功，不转 Codex', async () => {
  const c = fakeCodex()
  const s = setup({ scenario: { [F[AUTO]]: [fail('unapproved_channel')], [F[CN]]: [ok('cn done')] }, codex: c.factory })
  const r = await s.run()
  assert.deepEqual(r.lineage.attempts.map(a => [a.model, a.class]), [[AUTO, 'channel'], [CN, 'success']])
  assert.equal(c.calls.start.length, 0)
  assert.equal(r.footer.model, CN)
})

test('11128 + 高峰：前四个渠道都被拦 → 高峰也走官方 API，官方成功就不转 Codex', async () => {
  const c = fakeCodex()
  const scenario = allFail('unapproved_channel')
  scenario[F[OFFICIAL]] = [ok('official done')]
  const s = setup({ scenario, now: MONDAY_PEAK, codex: c.factory })
  const r = await s.run()
  assert.deepEqual(r.lineage.attempts.map(a => a.model), CHAIN.map(m => m.id))
  assert.equal(r.footer.model, OFFICIAL)
  assert.equal(r.footer.skipped, 'none')
  assert.equal(c.calls.start.length, 0)
})

test('高峰全挂：官方 API 也挂了才转 Codex', async () => {
  const c = fakeCodex()
  const s = setup({ scenario: allFail('server_502'), now: MONDAY_PEAK, codex: c.factory })
  const r = await s.run()
  assert.equal(r.lineage.attempts.filter(a => a.model === OFFICIAL).length, 1)
  assert.equal(r.lineage.attempts.filter(a => a.mode !== 'codex').at(-1).model, OFFICIAL)
  assert.equal(c.calls.start.length, 1)
})

test('高峰点名官方：先跑其余渠道，全挂后官方排到最后再试', async () => {
  const scenario = allFail('unapproved_channel')
  scenario[F[OFFICIAL]] = [ok('official last')]
  const s = setup({ scenario, now: MONDAY_PEAK, codex: fakeCodex().factory })
  const r = await s.run({ model: OFFICIAL })
  assert.deepEqual(r.lineage.attempts.map(a => a.model), [...CHAIN.filter(m => m.id !== OFFICIAL).map(m => m.id), OFFICIAL])
  assert.equal(r.footer.model, OFFICIAL)
  assert.equal(r.footer.skipped, 'none')
})

test('高峰点名官方 + noFallback：没有别的渠道挂过，照旧跳过', async () => {
  const s = setup({ scenario: { '*': [ok('must not run')] }, now: MONDAY_PEAK })
  const r = await s.run({ model: OFFICIAL, noFallback: true })
  assert.equal(r.state.calls.length, 0)
  assert.deepEqual(r.lineage.skipped, [{ model: OFFICIAL, reason: 'peak' }])
})
