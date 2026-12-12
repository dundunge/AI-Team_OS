// Offline tests for the DSH bridge v0.10.0: DeepSeek-only patch layer (profile/deepseek.yml) and
// the reasoningEffort option. Run: node --test "AI Team/dsh-mcp/test/"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createExecutor, FOOTER_PREFIX, REASONING_EFFORTS, writeEffortPatch } from '../dsh-core.mjs'
import { stopChild } from '../../mcp-jobs/jobs.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, '..')
const FAKE = join(HERE, 'fake-dsh.mjs')
const LAYER = join(BRIDGE, 'profile', 'deepseek.yml')
const MODELS_DIR = join(BRIDGE, 'models')
const MODELS = [...readFileSync(join(BRIDGE, 'server.mjs'), 'utf8')
  .matchAll(/\{ id: '([^']+)', file: '([^']+)', attempts: (\d+)(, offPeakOnly: true)?(, explicitOnly: true)? \}/g)]
  .map(m => ({ id: m[1], file: m[2], attempts: Number(m[3]), ...(m[4] ? { offPeakOnly: true } : {}), ...(m[5] ? { explicitOnly: true } : {}) }))
const F = Object.fromEntries(MODELS.map(m => [m.id, m.file]))
const AUTO = 'deepseek-v4.1-flash-auto'
const SOL = 'gpt-6.1-sol'
const TERRA = 'gpt-6.1-terra'
const SUNDAY = '2026-10-25T04:00:00Z'
const JOB_ID = 'dsh-20261027-101500-bbbbbb'
const CODEX_ID = 'codex-20261027-101500-cccccc'

function setup({ scenario, deepseekPatch = LAYER, codex } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-v010-'))
  const cwd = join(tmp, 'work')
  mkdirSync(cwd)
  const jobsRoot = join(tmp, 'jobs')
  const jobDir = join(jobsRoot, JOB_ID)
  mkdirSync(jobDir, { recursive: true })
  const scenarioPath = join(tmp, 'scenario.json')
  const statePath = join(tmp, 'state.json')
  writeFileSync(scenarioPath, JSON.stringify(scenario ?? {}))
  const holidaysFile = join(tmp, 'holidays.json')
  writeFileSync(holidaysFile, JSON.stringify({ dates: [] }))
  const execute = createExecutor({
    nodePath: process.execPath, cliPath: FAKE, modelsDir: MODELS_DIR, models: MODELS, holidaysFile,
    retryDelaysMs: [0, 0], outageWaitsMs: [], now: () => new Date(SUNDAY), random: () => 0.5,
    isCancelled: () => false, setNote: () => {}, jobDir: () => jobDir, jobsRoot, spawn, stop: stopChild,
    ...(deepseekPatch === null ? {} : { deepseekPatch }), ...(codex ? { codex } : {}),
  })
  const run = async (args = {}) => {
    process.env.FAKE_DSH_SCENARIO = scenarioPath
    process.env.FAKE_DSH_STATE = statePath
    const r = await execute({ task: '原任务：只回复 OK', cwd, timeoutMs: 10 * 60_000, outputLimit: 80_000, ...args })
    const lineage = JSON.parse(readFileSync(join(jobDir, 'lineage.json'), 'utf8'))
    const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { counts: {}, calls: [] }
    return { ...r, lineage, state }
  }
  return { tmp, cwd, jobDir, run }
}

const ok = (text = 'OK') => ({ ok: text })
const fail = (error) => ({ error })
const footerLine = (text) => text.split('\n').filter(l => l.startsWith(FOOTER_PREFIX))

/** Minimal Codex client (codex-handoff.mjs shape) that finishes at once. */
function fakeCodex() {
  const calls = { start: [] }
  const factory = () => ({
    async start(a) { calls.start.push(a); return { jobId: CODEX_ID } },
    async abort() {},
    async wait() { return { finished: true, state: 'done', isError: false, text: `codex did it\n\n[codex-mcp] job_id: ${CODEX_ID}; done` } },
    async cancel(id) { return `cancel sent to ${id}` },
    findByKey() { return null },
    jobState() { return 'done' },
    close() {},
  })
  return { factory, calls }
}

// ---------- the layer file itself ----------

test('v0.10 deepseek.yml：保留 headless 身份句，没有别的模板变量，禁用的是那 7 行', () => {
  const text = readFileSync(LAYER, 'utf8')
  assert.match(text, /personaPrefix: 'You are a coding agent powered by the \{\{model\}\} model\.'/)
  assert.match(text, /## Five phases/)
  assert.match(text, /## Definition of done/)
  const vars = [...text.matchAll(/\{\{\s*([^}]*)\}\}/g)].map(m => m[1].trim())
  assert.deepEqual([...new Set(vars)], ['model'])
  const disabled = [...text.matchAll(/^- id: ([\w-]+)\n {2}disabled: true$/gm)].map(m => m[1]).sort()
  assert.deepEqual(disabled, ['tool-goal', 'tool-subagent', 'tool-subagent-control', 'tool-subagent-fork',
    'tool-subagent-list-agents', 'tool-web', 'tool-workflow'])
  // kept tools are never disabled here
  for (const keep of ['tool-bash', 'tool-fs', 'tool-fs-search', 'tool-jobs', 'tool-todo', 'tool-skill', 'plan-mode']) {
    assert.ok(!new RegExp(`^- id: ${keep}$`, 'm').test(text), keep)
  }
})

// ---------- which attempts get the layer ----------

test('v0.10 DeepSeek 模型在模型补丁之后挂专用层；GPT 模型不挂', async () => {
  const s = setup({ scenario: { [F[SOL]]: [fail('quota_429')], [F[AUTO]]: [ok('auto done')] } })
  const r = await s.run({ model: SOL })
  assert.equal(r.isError, false)
  assert.deepEqual(r.state.calls.map(c => c.patches), [[F[SOL]], [F[AUTO], 'deepseek.yml']])
  assert.equal(r.lineage.attempts[0].deepseekLayer, undefined)
  assert.equal(r.lineage.attempts[1].deepseekLayer, true)
  assert.equal(footerLine(r.text).length, 1)
})

test('v0.10 专用层文件不存在（回滚）或没配：只挂模型补丁，和 v0.9 一样', async () => {
  for (const deepseekPatch of [join(tmpdir(), 'no-such-dir-v010', 'deepseek.yml'), null]) {
    const s = setup({ deepseekPatch, scenario: { '*': [ok()] } })
    const r = await s.run()
    assert.deepEqual(r.state.calls.map(c => c.patches), [[F[AUTO]]])
    assert.equal(r.lineage.attempts[0].deepseekLayer, undefined)
  }
})

test('v0.10 续接（resume）的下一个 DeepSeek 模型也挂专用层', async () => {
  const s = setup({ scenario: { [F[AUTO]]: [{ error: 'stream_break', progress: true }, { error: 'stream_break' }], [F['deepseek-v4.1-flash']]: [ok('cn done')] } })
  const r = await s.run()
  assert.equal(r.isError, false)
  assert.ok(r.state.calls.length >= 2)
  for (const c of r.state.calls) assert.equal(c.patches[1], 'deepseek.yml')
  assert.equal(r.lineage.attempts.at(-1).mode, 'resume')
})

// ---------- reasoningEffort ----------

test('v0.10 不传 reasoningEffort：不生成 effort 补丁（保持 profile 默认）', async () => {
  const s = setup({ scenario: { '*': [ok()] } })
  const r = await s.run()
  assert.equal(r.state.calls[0].patches.length, 2)
  assert.equal(r.state.calls[0].effortText, undefined)
  assert.equal(r.lineage.reasoningEffort, null)
})

test('v0.10 reasoningEffort high：effort 补丁排最后，带上模型补丁里的 provider/model', async () => {
  const s = setup({ scenario: { '*': [ok()] } })
  const r = await s.run({ reasoningEffort: 'high' })
  assert.deepEqual(r.state.calls[0].patches, [F[AUTO], 'deepseek.yml', 'effort_auto_deepseek-v4.1-flash_high.yml'])
  const t = r.state.calls[0].effortText
  assert.match(t, /^- id: agent-default-model$/m)
  assert.match(t, /^ {4}provider: "workbuddy"$/m)
  assert.match(t, /^ {4}model: "deepseek-v4.1-flash-auto"$/m)
  assert.match(t, /^ {4}reasoningEffort: high$/m)
  assert.equal(r.lineage.reasoningEffort, 'high')
  assert.equal(r.lineage.attempts[0].reasoningEffort, 'high')
  // effort file lives in the job dir
  assert.ok(existsSync(join(s.jobDir, 'effort_auto_deepseek-v4.1-flash_high.yml')))
})

test('v0.10 reasoningEffort 跟着每个 DeepSeek 模型换 provider/model（官方 flash 也对）', () => {
  const out = mkdtempSync(join(tmpdir(), 'dsh-v010-eff-'))
  for (const effort of REASONING_EFFORTS) {
    const r = writeEffortPatch(join(MODELS_DIR, F['deepseek-official-flash']), effort, out)
    assert.equal(r.error, undefined)
    const t = readFileSync(r.path, 'utf8')
    assert.match(t, /provider: "deepseek-official"/)
    assert.match(t, /model: "deepseek-flash"/)
    assert.match(t, new RegExp(`reasoningEffort: ${effort === 'medium' ? 'high' : effort}$`, 'm'))
  }
  assert.match(writeEffortPatch(join(out, 'missing.yml'), 'low', out).error, /读不到模型补丁/)
})

test('v0.10 medium：DeepSeek 没有 medium，按 high 发送并在回复里提醒一次', async () => {
  const s = setup({ scenario: { '*': [ok()] } })
  const r = await s.run({ reasoningEffort: 'medium' })
  assert.match(r.state.calls[0].effortText, /reasoningEffort: high$/m)
  assert.equal(r.lineage.reasoningEffort, 'medium')
  assert.equal(r.lineage.attempts[0].reasoningEffort, 'high')
  assert.equal(r.text.split('按 high 发送').length - 1, 1)
})

test('v0.10 GPT 模型不受 reasoningEffort 影响：只挂模型补丁', async () => {
  const s = setup({ scenario: { [F[TERRA]]: [ok('terra done')] } })
  const r = await s.run({ model: TERRA, noFallback: true, reasoningEffort: 'low' })
  assert.deepEqual(r.state.calls.map(c => c.patches), [[F[TERRA]]])
  assert.equal(r.lineage.attempts[0].reasoningEffort, undefined)
})

test('v0.10 转 Codex 不受 reasoningEffort 影响：仍是 terra、high、workspace-write', async () => {
  const c = fakeCodex()
  const s = setup({ scenario: Object.fromEntries(MODELS.map(m => [m.file, [fail('account_timeout')]])), codex: c.factory })
  const r = await s.run({ reasoningEffort: 'low' })
  assert.equal(r.isError, false)
  assert.equal(c.calls.start.length, 1)
  assert.deepEqual([c.calls.start[0].model, c.calls.start[0].reasoningEffort, c.calls.start[0].sandbox], [TERRA, 'high', 'workspace-write'])
  // every DeepSeek attempt carried layer + low effort
  for (const call of r.state.calls) {
    assert.equal(call.patches[1], 'deepseek.yml')
    assert.match(call.effortText, /reasoningEffort: low$/m)
  }
  assert.match(footerLine(r.text)[0], new RegExp(`codex: ${CODEX_ID}$`))
})

// ---------- end to end through server.mjs ----------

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

test('v0.10 端到端：server.mjs 暴露 reasoningEffort、拒绝非法值、真的挂上专用层和 effort 补丁', { timeout: 60_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-v010-e2e-'))
  const work = join(tmp, 'work')
  const jobs = join(tmp, 'jobs')
  mkdirSync(work)
  const scenarioPath = join(tmp, 'scenario.json')
  const statePath = join(tmp, 'state.json')
  writeFileSync(scenarioPath, JSON.stringify({ '*': [ok('OK')] }))
  const env = {
    ...process.env, DSH_CLI_PATH: FAKE, DSH_NODE_PATH: process.execPath, DSH_ROOT: tmp, DSH_DEFAULT_CWD: work,
    AI_JOBS_DIR: jobs, DSH_RETRY_DELAYS_MS: '0', DSH_OUTAGE_WAITS_MS: '50,50', DSH_FAKE_NOW: SUNDAY, DSH_TEST_HOOKS: '1',
    FAKE_DSH_SCENARIO: scenarioPath, FAKE_DSH_STATE: statePath,
    DSH_CODEX_MCP_CONFIG: join(tmp, 'no-such-mcp.json'), // never the real Codex
  }
  const s = mcpSession(env)
  try {
    await s.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } })
    const tools = await s.rpc('tools/list', {})
    for (const name of ['dsh_start', 'dsh_run']) {
      const t = tools.result.tools.find(x => x.name === name)
      assert.deepEqual(t.inputSchema.properties.reasoningEffort.enum, ['low', 'medium', 'high', 'max'], name)
    }
    const bad = await s.rpc('tools/call', { name: 'dsh_start', arguments: { task: 'x', cwd: work, reasoningEffort: 'ultra' } })
    assert.equal(bad.result.isError, true)
    assert.match(bad.result.content[0].text, /reasoningEffort must be one of low, medium, high, max/)
    assert.ok(!bad.result.content[0].text.includes(FOOTER_PREFIX))

    const r = await s.rpc('tools/call', { name: 'dsh_run', arguments: { task: '只回复 OK', cwd: work, reasoningEffort: 'low', codexFallback: false } })
    const text = r.result.content[0].text
    const id = /job_id: (dsh-\S+);/.exec(text)?.[1]
    assert.ok(id, text)
    const state = JSON.parse(readFileSync(statePath, 'utf8'))
    assert.deepEqual(state.calls[0].patches, [F[AUTO], 'deepseek.yml', 'effort_auto_deepseek-v4.1-flash_low.yml'])
    assert.match(state.calls[0].effortText, /reasoningEffort: low$/m)
    const lin = JSON.parse(readFileSync(join(jobs, id, 'lineage.json'), 'utf8'))
    assert.equal(lin.reasoningEffort, 'low')
  } finally {
    s.close()
  }
})
