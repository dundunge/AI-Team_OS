import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import vm from 'node:vm'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { extractCompactSessionHandoff, findSessionFile, recordSession, safeTruncate, scrub, stateStore } from '../../claude-mcp/accounts.mjs'
import { buildClaudeEnv, claimSessionRecord, isReadOnlyBashCommand, releaseSessionRecord, sessionHeldByOther } from '../runners.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER_PATH = resolve(HERE, '../server.mjs')
const WAIT_CLI_PATH = resolve(HERE, '../wait-cli.mjs')
const BUILD_BOARD_PATH = resolve(HERE, '../ui/build-board.mjs')
const BOARD_HTML = resolve(HERE, '../board-app.html')
const WEB_BOARD_SERVER = resolve(HERE, '../../mcp-jobs/board/server.mjs')

class TestMcpClient {
  constructor(env, clientName = 'antigravity', cwd = process.cwd()) {
    this.child = spawn(process.execPath, [SERVER_PATH], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.nextId = 1
    this.waiters = new Map()
    this.clientName = clientName
    let buf = ''
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.method === 'roots/list' && msg.id !== undefined) {
          this.send({ jsonrpc: '2.0', id: msg.id, result: { roots: [{ uri: `file://${cwd}` }] } })
          continue
        }
        if (msg.id !== undefined && this.waiters.has(msg.id)) {
          const w = this.waiters.get(msg.id)
          this.waiters.delete(msg.id)
          w(msg)
        }
      }
    })
  }

  send(obj) {
    this.child.stdin.write(`${JSON.stringify(obj)}\n`)
  }

  req(method, params = {}) {
    const id = this.nextId++
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => rejectPromise(new Error(`RPC timeout: ${method}`)), 25_000)
      this.waiters.set(id, (msg) => {
        clearTimeout(timer)
        resolvePromise(msg)
      })
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  async init() {
    const r = await this.req('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: { roots: { listChanged: false } },
      clientInfo: { name: this.clientName, version: '1.0.0' },
    })
    assert.ok(!r.error, `init failed: ${JSON.stringify(r.error)}`)
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    return r.result
  }

  async call(name, args = {}) {
    const r = await this.req('tools/call', { name, arguments: args })
    assert.ok(!r.error, `tools/call ${name} protocol error: ${JSON.stringify(r.error)}`)
    return r.result
  }

  close() {
    try { this.child.stdin.end() } catch {}
    setTimeout(() => { try { this.child.kill('SIGTERM') } catch {} }, 500).unref()
  }
}

function makeFixtureSandbox() {
  const base = mkdtempSync(join(tmpdir(), 'ai-team-test-'))
  const repo = join(base, 'repo')
  const jobsDir = join(base, 'jobs')
  const bins = join(base, 'bins')
  const home = join(base, 'home')
  mkdirSync(repo, { recursive: true })
  mkdirSync(jobsDir, { recursive: true })
  mkdirSync(bins, { recursive: true })
  mkdirSync(home, { recursive: true })

  // Initialize git repo for worktree & changedFiles tests
  execFileSync('git', ['-C', repo, 'init', '-q'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'])
  writeFileSync(join(repo, 'hello.txt'), 'initial\n')
  execFileSync('git', ['-C', repo, 'add', 'hello.txt'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init'])

  // Setup 2 Claude accounts + 2 Codex accounts
  for (const n of ['acc1', 'acc2']) {
    mkdirSync(join(home, `.claude-${n}`), { recursive: true })
    mkdirSync(join(home, `.codex-t3/${n}`), { recursive: true })
  }

  // Fake Claude CLI
  const fakeClaude = join(bins, 'fake-claude')
  writeFileSync(fakeClaude, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
const args = process.argv.slice(2)
const prompt = readFileSync(0, 'utf8')
const acct = basename(process.env.CLAUDE_CONFIG_DIR || 'default')
if (prompt.includes('FAIL_429_ON_ACC1') && acct.includes('acc1')) {
  console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 1800 } }))
  console.log(JSON.stringify({ type: 'result', is_error: true, api_error_status: 429, result: 'usage limit reached' }))
  process.exit(1)
}
if (prompt.includes('SLEEP_LONG')) {
  setTimeout(() => process.exit(0), 30000)
} else {
  if (prompt.includes('WRITE_CLAUDE_FILE') && !args.includes('Read,Glob,Grep')) {
    writeFileSync(join(process.cwd(), 'claude-out.txt'), 'by-claude-' + acct + '\\n')
  }
  const sid = 'claude-sess-' + acct
  console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-opus-5-5' }))
  console.log(JSON.stringify({ type: 'assistant', session_id: sid, message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Claude done on ' + acct + ' args=' + args.join(' ') }] } }))
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, num_turns: 1, result: 'Claude done on ' + acct }))
}
`)
  chmodSync(fakeClaude, 0o755)

  // Fake Codex CLI
  const fakeCodex = join(bins, 'fake-codex')
  writeFileSync(fakeCodex, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
const args = process.argv.slice(2)
const outIdx = args.indexOf('-o')
const outFile = outIdx >= 0 ? args[outIdx + 1] : ''
const cwdIdx = args.indexOf('-C')
const cwd = cwdIdx >= 0 ? args[cwdIdx + 1] : process.cwd()
const prompt = args[args.length - 1] || ''
const acct = basename(process.env.CODEX_HOME || 'default')
const readOnly = args.some((a) => a.includes('sandbox_mode="read-only"'))
if (prompt.includes('MODIFY_HELLO') && !readOnly) {
  writeFileSync(join(cwd, 'hello.txt'), 'modified-by-codex-' + acct + '\\n')
}
const mIdx = args.indexOf('-m')
const model = mIdx >= 0 ? args[mIdx + 1] : 'default'
const effArg = args.find((a) => a.startsWith('model_reasoning_effort=')) || ''
const eff = /"([^"]+)"/.exec(effArg)?.[1] || 'default'
const tid = 'codex-thread-' + acct
console.log(JSON.stringify({ type: 'thread.started', thread_id: tid }))
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }))
if (outFile) writeFileSync(outFile, 'Codex done on ' + acct + ' ro=' + readOnly + ' model=' + model + ' eff=' + eff)
`)
  chmodSync(fakeCodex, 0o755)

  // Fake Grok CLI
  const fakeGrok = join(bins, 'fake-grok')
  writeFileSync(fakeGrok, `#!/usr/bin/env node
import { readFileSync } from 'node:fs'
const args = process.argv.slice(2)
const pf = args[args.indexOf('--prompt-file') + 1]
const body = readFileSync(pf, 'utf8')
console.log(JSON.stringify({ sessionId: 'grok-sess-1', num_turns: 2, text: 'Grok red-team clean; header=' + body.includes('只读红队审计') }))
`)
  chmodSync(fakeGrok, 0o755)

  // Fake DSH CLI
  const fakeDsh = join(bins, 'fake-dsh.mjs')
  writeFileSync(fakeDsh, `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'step_end', usage: { inputTokens: 12, outputTokens: 8 } }))
console.log(JSON.stringify({ type: 'turn_end', text: 'DSH scout result src/a.ts:10' }))
`)
  chmodSync(fakeDsh, 0o755)

  const env = {
    HOME: home,
    AI_JOBS_DIR: jobsDir,
    AI_BRIDGE_PROXY: 'off',
    CLAUDE_CLI_PATH: fakeClaude,
    CLAUDE_ACCOUNTS: `${join(home, '.claude-acc1')},${join(home, '.claude-acc2')}`,
    CLAUDE_USAGE_PROBE: 'off',
    CODEX_CLI_PATH: fakeCodex,
    CODEX_ACCOUNTS: `${join(home, '.codex-t3/acc1')},${join(home, '.codex-t3/acc2')}`,
    CODEX_WHAM_URL: 'off',
    GROK_BILLING_URL: 'off',
    GROK_CLI_PATH: fakeGrok,
    DSH_NODE_PATH: process.execPath,
    DSH_CLI_PATH: fakeDsh,
    DSH_ROOT: base,
  }

  return {
    base,
    repo,
    jobsDir,
    env,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  }
}

test('claude spawn env strips ELECTRON_RUN_AS_NODE, labels all accounts as ai-call by default, and honors CLAUDE_AI_CALL_ACCOUNTS', () => {
  const source = {
    HOME: '/tmp/home',
    PATH: '/usr/bin',
    CLAUDE_CODE_ENTRYPOINT: 't3-code',
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: 'host-session',
    ANTHROPIC_API_KEY: 'sk-ant-should-be-stripped',
    ELECTRON_RUN_AS_NODE: '1',
    NODE_OPTIONS: '--inspect',
    KEEP: '1',
  }
  for (const name of ['acc1', 'acc2', 'acc3', 'Acc2', '']) {
    const env = buildClaudeEnv(`/tmp/case-${name || 'default'}`, source, name)
    assert.equal(env.CLAUDE_CODE_ENTRYPOINT, 'ai-call', name || '(single)')
    assert.equal(env.CLAUDE_CONFIG_DIR, `/tmp/case-${name || 'default'}`)
    assert.equal(env.CLAUDECODE, undefined)
    assert.equal(env.CLAUDE_CODE_SESSION_ID, undefined)
    assert.equal(env.ANTHROPIC_API_KEY, undefined)
    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined)
    assert.equal(env.NODE_OPTIONS, undefined)
    assert.equal(env.KEEP, '1')
    assert.equal(env.DISABLE_TELEMETRY, '1')
  }

  // Configurable subset or off via CLAUDE_AI_CALL_ACCOUNTS without leaking the config var into child env
  const subset = { ...source, CLAUDE_AI_CALL_ACCOUNTS: 'acc1, acc3' }
  assert.equal(buildClaudeEnv('/tmp/a1', subset, 'acc1').CLAUDE_CODE_ENTRYPOINT, 'ai-call')
  assert.equal(buildClaudeEnv('/tmp/a1', subset, 'acc1').CLAUDE_AI_CALL_ACCOUNTS, undefined)
  assert.equal(buildClaudeEnv('/tmp/a2', subset, 'acc2').CLAUDE_CODE_ENTRYPOINT, undefined)
  assert.equal(buildClaudeEnv('/tmp/a3', subset, 'acc3').CLAUDE_CODE_ENTRYPOINT, 'ai-call')
  assert.equal(buildClaudeEnv('/tmp/a0', subset, '').CLAUDE_CODE_ENTRYPOINT, undefined)
  assert.equal(buildClaudeEnv('/tmp/a2', { ...source, CLAUDE_AI_CALL_ACCOUNTS: 'off' }, 'acc2').CLAUDE_CODE_ENTRYPOINT, undefined)
})

test('client-aware tool surface & ui:// resource delivery (AGY vs Claude Code)', async (t) => {
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)

  const agy = new TestMcpClient(sb.env, 'antigravity', sb.repo)
  t.after(() => agy.close())
  await agy.init()
  const agyTools = (await agy.req('tools/list')).result.tools.map((x) => x.name)
  assert.ok(agyTools.includes('delegate_task'))
  assert.ok(agyTools.includes('open_ai_team_board'))
  const resRead = await agy.req('resources/read', { uri: 'ui://ai-team/board.html' })
  assert.equal(resRead.result.contents[0].mimeType, 'text/html;profile=mcp-app')
  assert.ok(resRead.result.contents[0].text.includes('AI Team'))

  const cc = new TestMcpClient(sb.env, 'claude-code', sb.repo)
  t.after(() => cc.close())
  await cc.init()
  const ccTools = (await cc.req('tools/list')).result.tools.map((x) => x.name)
  assert.deepEqual(ccTools, ['delegate_task', 'task_wait', 'task_status', 'task_cancel'])
})

test('hardware safety guards block ultra/max, writable astra/grok, and sneaky astra model override', async (t) => {
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)
  const client = new TestMcpClient(sb.env, 'antigravity', sb.repo)
  t.after(() => client.close())
  await client.init()

  for (const bad of [
    { seat: 'codex', task: 'hi', effort: 'ultra' },
    { seat: 'dsh', task: 'hi', effort: 'max' },
    { seat: 'claude', task: 'hi', effort: 'max' },
    { seat: 'grok', task: 'hi', mode: 'read-only', effort: 'max' },
    { seat: 'codex', task: 'write with max', mode: 'workspace-write', effort: 'max' },
    { seat: 'codex', task: 'worktree with max', mode: 'worktree', effort: 'max' },
    { seat: 'astra', task: 'write code', mode: 'workspace-write' },
    { seat: 'astra', task: 'audit', mode: 'read-only', effort: 'low' },
    { seat: 'astra', task: 'audit', mode: 'read-only', effort: 'medium' },
    { seat: 'grok', task: 'edit', mode: 'worktree' },
    { seat: 'codex', model: 'gpt-6.2-astra', task: 'sneaky write', mode: 'workspace-write' },
    { seat: 'codex', model: 'gpt-6.3-astra', task: 'sneaky write', mode: 'workspace-write' },
    { seat: 'codex', model: 'gpt-6.2-astra', task: 'stale ro model', mode: 'read-only' },
    { seat: 'astra', model: 'gpt-6.2-astra', task: 'stale model', mode: 'read-only' },
  ]) {
    const r = await client.call('delegate_task', bad)
    assert.equal(r.isError, true, `expected rejection for ${JSON.stringify(bad)}`)
  }

  // Codex read-only defaults to gpt-6.3-astra and permits medium/max; writes default to gpt-6.2-sol; astra permits max
  const okBatch = await client.call('delegate_task', {
    tasks: [
      { seat: 'codex', mode: 'read-only', cwd: sb.repo, task: 'ro default' },
      { seat: 'codex', mode: 'read-only', effort: 'medium', model: 'gpt-6.3-astra', cwd: sb.repo, task: 'ro medium' },
      { seat: 'codex', mode: 'read-only', effort: 'max', cwd: sb.repo, task: 'ro max' },
      { seat: 'astra', mode: 'read-only', effort: 'max', cwd: sb.repo, task: 'astra max' },
      { seat: 'codex', mode: 'workspace-write', cwd: sb.repo, task: 'rw default' },
    ],
  })
  assert.ok(!okBatch.isError, okBatch.content[0].text)
  const okDone = await client.call('task_wait', { job_ids: okBatch.structuredContent.jobs.map((j) => j.id), timeoutSec: 20 })
  assert.ok(!okDone.isError, okDone.content[0].text)
  assert.match(okDone.content[0].text, /ro=true model=gpt-6\.3-astra eff=high/)
  assert.match(okDone.content[0].text, /ro=true model=gpt-6\.3-astra eff=medium/)
  assert.match(okDone.content[0].text, /ro=true model=gpt-6\.3-astra eff=max/)
  assert.match(okDone.content[0].text, /ro=false model=gpt-6\.2-sol eff=high/)

  // Env CODEX_DEFAULT_MODEL set to an astra model cannot sneak into workspace-write
  const sneakyEnvClient = new TestMcpClient({ ...sb.env, CODEX_DEFAULT_MODEL: 'gpt-6.3-astra' }, 'antigravity', sb.repo)
  t.after(() => sneakyEnvClient.close())
  await sneakyEnvClient.init()
  const sneakyRes = await sneakyEnvClient.call('delegate_task', { seat: 'codex', mode: 'workspace-write', cwd: sb.repo, task: 'env sneak' })
  assert.equal(sneakyRes.isError, true)
})

test('parallel batch dispatch, Claude 429 auto-failover, cross-audit lineage guard, and wait-cli', async (t) => {
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)
  const client = new TestMcpClient(sb.env, 'antigravity', sb.repo)
  t.after(() => client.close())
  await client.init()

  // 1) Parallel batch: Claude fails over acc1 -> acc2 on 429; Codex runs pinned on acc2
  const started = await client.call('delegate_task', {
    tasks: [
      { seat: 'claude', cwd: sb.repo, task: 'FAIL_429_ON_ACC1 WRITE_CLAUDE_FILE' },
      { seat: 'codex', cwd: sb.repo, account: 'acc2', mode: 'read-only', task: 'inspect repo' },
    ],
  })
  assert.ok(!started.isError, started.content[0].text)
  const [claudeJob, codexJob] = started.structuredContent.jobs.map((j) => j.id)
  assert.match(claudeJob, /^claude-/)
  assert.match(codexJob, /^codex-/)

  // 2) Wait via wait-cli.mjs (0-token background CLI path)
  const cliOut = execFileSync(process.execPath, [WAIT_CLI_PATH, '--jobs-dir', sb.jobsDir, claudeJob, codexJob], { encoding: 'utf8' })
  assert.match(cliOut, /Claude done on \.claude-acc2|Claude done on acc2/)
  assert.match(cliOut, /Codex done on acc2 ro=true/)

  // Verify Claude changedFiles recorded
  const stClaude = await client.call('task_status', { job_id: claudeJob })
  assert.ok(stClaude.structuredContent.jobs[0].changedFiles.some((f) => f.path === 'claude-out.txt'))

  // 3) Cross-audit lineage guard:
  //    - Claude auditing Claude job -> BLOCKED
  const selfClaude = await client.call('delegate_task', {
    seat: 'claude', mode: 'read-only', cwd: sb.repo, auditOfJobId: claudeJob, task: 'self review',
  })
  assert.equal(selfClaude.isError, true)
  assert.match(selfClaude.content[0].text, /Same-family self-audit blocked/)

  //    - Astra auditing Codex job -> BLOCKED (both family "gpt")
  const selfGpt = await client.call('delegate_task', {
    seat: 'astra', mode: 'read-only', cwd: sb.repo, auditOfJobId: codexJob, task: 'self review',
  })
  assert.equal(selfGpt.isError, true)
  assert.match(selfGpt.content[0].text, /Same-family self-audit blocked/)

  //    - Grok auditing Codex job -> ALLOWED & SUCCEEDS!
  const grokStart = await client.call('delegate_task', {
    seat: 'grok', mode: 'read-only', cwd: sb.repo, auditOfJobId: codexJob, task: 'audit codex output',
  })
  assert.ok(!grokStart.isError, grokStart.content[0].text)
  const grokWait = await client.call('task_wait', { job_id: grokStart.structuredContent.jobs[0].id, timeoutSec: 15 })
  assert.ok(!grokWait.isError, grokWait.content[0].text)
  assert.match(grokWait.content[0].text, /Grok red-team clean; header=true/)
})

test('isolated git worktree keeps main repo clean, generates patch, and task_cancel stops running jobs', async (t) => {
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)
  const client = new TestMcpClient(sb.env, 'antigravity', sb.repo)
  t.after(() => client.close())
  await client.init()

  // 1) Isolated worktree write
  const wtStart = await client.call('delegate_task', {
    seat: 'codex',
    mode: 'worktree',
    cwd: sb.repo,
    task: 'MODIFY_HELLO',
  })
  assert.ok(!wtStart.isError, wtStart.content[0].text)
  const wtId = wtStart.structuredContent.jobs[0].id
  const wtDone = await client.call('task_wait', { job_id: wtId, timeoutSec: 20 })
  assert.ok(!wtDone.isError, wtDone.content[0].text)

  // Main repo hello.txt is still untouched!
  assert.equal(readFileSync(join(sb.repo, 'hello.txt'), 'utf8'), 'initial\n')
  const jobInfo = wtDone.structuredContent.jobs[0]
  assert.ok(jobInfo.changedFiles.some((f) => f.path === 'hello.txt'))
  assert.ok(jobInfo.patchPath && existsSync(jobInfo.patchPath))

  // Patch applies cleanly to main repo
  execFileSync('git', ['-C', sb.repo, 'apply', jobInfo.patchPath])
  assert.match(readFileSync(join(sb.repo, 'hello.txt'), 'utf8'), /modified-by-codex/)

  // 2) Cancel a long-running job
  const slow = await client.call('delegate_task', {
    seat: 'claude',
    cwd: sb.repo,
    task: 'SLEEP_LONG',
  })
  const slowId = slow.structuredContent.jobs[0].id
  await new Promise((r) => setTimeout(r, 400))
  const cancelled = await client.call('task_cancel', { job_id: slowId })
  assert.ok(!cancelled.isError)
  await new Promise((r) => setTimeout(r, 600))
  const afterCancel = await client.call('task_status', { job_id: slowId })
  assert.equal(afterCancel.structuredContent.jobs[0].state, 'cancelled')

  // 3) Empty task_status {} returns multi-account quota snapshot
  const overview = await client.call('task_status', {})
  assert.ok(!overview.isError)
  assert.equal(overview.structuredContent.seats.claude.accounts.length, 2)
  assert.equal(overview.structuredContent.seats.codex.accounts.length, 2)
})

test('cross-workspace /swarm share copies coordinate through global account state', async (t) => {
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)
  const jobsA = join(sb.base, 'share-a-jobs')
  const jobsB = join(sb.base, 'share-b-jobs')
  mkdirSync(jobsA, { recursive: true })
  mkdirSync(jobsB, { recursive: true })

  // Client A (simulating Swarm share-A) triggers 429 cooldown on acc1 -> fails over to acc2
  const clientA = new TestMcpClient({ ...sb.env, AI_JOBS_DIR: jobsA }, 'antigravity', sb.repo)
  t.after(() => clientA.close())
  await clientA.init()
  const rA = await clientA.call('delegate_task', {
    seat: 'claude',
    cwd: sb.repo,
    task: 'FAIL_429_ON_ACC1',
  })
  const idA = rA.structuredContent.jobs[0].id
  await clientA.call('task_wait', { job_id: idA, timeoutSec: 15 })

  // Client B (simulating Swarm share-B with its own separate AI_JOBS_DIR) immediately sees acc1 in cooldown!
  const clientB = new TestMcpClient({ ...sb.env, AI_JOBS_DIR: jobsB }, 'antigravity', sb.repo)
  t.after(() => clientB.close())
  await clientB.init()
  const statusB = await clientB.call('task_status', {})
  const acc1OnB = statusB.structuredContent.seats.claude.accounts.find((x) => x.name.includes('acc1'))
  assert.equal(acc1OnB.status, 'cooldown')
})


// ---------- AI Team board (open_ai_team_board / ai_team_app_poll) ----------

/** Two CASE-style Claude accounts so the board sees real labels (`pro-a · alice`, `pro-b · bob`). */
function addCaseAccounts(base) {
  const caseDir = join(realpathSync(base), 'CASE')
  const accounts = [
    { id: 'case-id-a', name: 'alice@example.com', dir: '/x/claude-pro-a' },
    { id: 'case-id-b', name: 'bob@example.com', dir: '/x/claude-pro-b' },
  ]
  for (const a of accounts) {
    const cli = join(caseDir, 'usage-monitor', createHash('sha256').update(a.id).digest('hex'), 'cli')
    mkdirSync(cli, { recursive: true })
    writeFileSync(join(cli, '.claude.json'), '{}')
  }
  writeFileSync(join(caseDir, 'accounts.json'), JSON.stringify({ version: 2, accounts }))
  return caseDir
}

async function until(fn, ms = 10_000, what = 'condition') {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 150))
  }
}

test('board: real project from cwd, live account in lineage, accountShort/pickRank, parsedFinal & prompt', async (t) => {
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)
  const caseDir = addCaseAccounts(sb.base)
  const demoDir = join(sb.base, 'Documents', 'antigravity', 'workspace', 'demo')
  mkdirSync(demoDir, { recursive: true })
  const client = new TestMcpClient({ ...sb.env, CLAUDE_CASE_DIR: caseDir, CLAUDE_ACCOUNTS: 'acc1,acc2' }, 'antigravity', sb.repo)
  t.after(() => client.close())
  await client.init()

  // 1) Running Claude job pinned to acc2: account lands in lineage.json the moment the slot is taken
  const slowTask = '**修复** `demo` 的跳跃手感 SLEEP_LONG\n第二行细节'
  const slow = await client.call('delegate_task', { seat: 'claude', account: 'acc2', cwd: demoDir, task: slowTask })
  assert.ok(!slow.isError, slow.content[0].text)
  const slowId = slow.structuredContent.jobs[0].id
  const linPath = join(sb.jobsDir, slowId, 'lineage.json')
  const lin = await until(() => {
    const l = existsSync(linPath) ? JSON.parse(readFileSync(linPath, 'utf8')) : null
    return l?.account ? l : null
  }, 10_000, 'live account in lineage.json')
  assert.equal(lin.account, 'acc2')
  assert.equal(lin.accountLabel, 'pro-b · bob')
  assert.equal(lin.outcome, 'running')

  const live = await until(async () => {
    const r = await client.call('ai_team_app_poll', { filter: 'running', selectedJobId: slowId })
    const j = r.structuredContent.jobs.find((x) => x.id === slowId)
    return j && /running Claude on pro-b \(acc2\)/.test(j.note) ? r.structuredContent : null
  }, 10_000, 'running note on board')
  const job = live.jobs.find((x) => x.id === slowId)
  assert.equal(job.state, 'running')
  assert.equal(job.project, 'demo')
  assert.equal(job.projectPath, 'workspace/demo')
  assert.equal(job.cwd, demoDir)
  assert.equal(job.account, 'acc2')
  assert.equal(job.accountShort, 'pro-b')
  assert.equal(job.accountLabel, 'pro-b · bob')
  assert.equal(job.accountKey, 'claude:acc2')
  assert.equal(job.effort, 'medium')
  assert.ok(!/[*`]|\[claude:/.test(job.title), `title not clean: ${job.title}`)
  assert.match(job.title, /修复 demo 的跳跃手感/)
  assert.ok(typeof job.durationSec === 'number')
  assert.deepEqual(job.auditOfJobIds, [])
  assert.equal(live.detail.id, slowId)
  assert.equal(live.detail.prompt, slowTask)
  assert.equal(live.detail.accountShort, 'pro-b')
  assert.equal(live.detail.project, 'demo')
  assert.equal(live.detail.parsedFinal, null)
  assert.ok(live.projects.some((p) => p.name === 'demo' && p.count === 1 && p.runningCount === 1))
  const claudeSeat = live.accounts.seats.claude.accounts
  assert.deepEqual(claudeSeat.map((a) => [a.name, a.shortLabel, a.label]), [['acc1', 'pro-a', 'pro-a · alice'], ['acc2', 'pro-b', 'pro-b · bob']])
  assert.equal(claudeSeat.find((a) => a.name === 'acc1').pickRank, 1)
  assert.equal(claudeSeat.find((a) => a.name === 'acc2').running, 1)
  assert.deepEqual(live.accounts.seats.codex.accounts.map((a) => a.shortLabel), ['Codex 1', 'Codex 2'])

  // Old running job without lineage account: board backfills it from the progress note
  const linNoAcct = JSON.parse(readFileSync(linPath, 'utf8'))
  delete linNoAcct.account
  delete linNoAcct.accountLabel
  writeFileSync(linPath, JSON.stringify(linNoAcct))
  const back = await client.call('ai_team_app_poll', { filter: 'running', selectedJobId: slowId, stepOffset: 0 })
  const backJob = back.structuredContent.jobs.find((x) => x.id === slowId)
  assert.equal(backJob.account, 'acc2')
  assert.equal(backJob.accountShort, 'pro-b')
  assert.equal(back.structuredContent.detail.accountLabel, 'pro-b · bob')

  // 2) Finished Codex job in the plain git repo: project from cwd, clean reply, usage delta, stats
  const cx = await client.call('delegate_task', { seat: 'codex', account: 'acc1', cwd: sb.repo, task: 'MODIFY_HELLO please' })
  assert.ok(!cx.isError, cx.content[0].text)
  const cxId = cx.structuredContent.jobs[0].id
  await client.call('task_wait', { job_id: cxId, timeoutSec: 20 })
  const board = (await client.call('open_ai_team_board', { job_id: cxId })).structuredContent
  const cxJob = board.jobs.find((x) => x.id === cxId)
  assert.equal(cxJob.project, 'repo')
  assert.equal(cxJob.accountShort, 'Codex 1')
  assert.equal(cxJob.accountLabel, 'Codex acc1')
  assert.equal(cxJob.accountKey, 'codex:acc1')
  assert.equal(cxJob.changedCount, 1)
  const d = board.detail
  assert.equal(d.id, cxId)
  assert.equal(d.prompt, 'MODIFY_HELLO please')
  assert.equal(d.project, 'repo')
  assert.equal(d.accountShort, 'Codex 1')
  assert.equal(d.state, 'done')
  assert.ok(d.startedAt && d.endedAt && typeof d.durationSec === 'number')
  assert.equal(d.parsedFinal.reply, 'Codex done on acc1 ro=false model=gpt-6.2-sol eff=high')
  assert.match(d.parsedFinal.usageDelta, /^5h \S+→\S+ · 7d \S+→\S+$/)
  assert.match(d.parsedFinal.stats, /^\d+s$|^\d+m \d+s$/)
  assert.equal(d.parsedFinal.errorSummary, '')
  // Raw text still carries the machine tail that the reply dropped
  assert.match(d.final.text, /## Codex final message[\s\S]*usage: \{"input_tokens"/)
  // Without final.md the reply is cut out of result.json's text (header, usage JSON, changed files stripped)
  unlinkSync(join(sb.jobsDir, cxId, 'final.md'))
  const viaText = (await client.call('ai_team_app_poll', { selectedJobId: cxId })).structuredContent.detail.parsedFinal
  assert.equal(viaText.reply, 'Codex done on acc1 ro=false model=gpt-6.2-sol eff=high')

  // 3) Grok audit of the Codex job: auditOfJobIds flows through to the board
  const gk = await client.call('delegate_task', { seat: 'grok', mode: 'read-only', cwd: sb.repo, auditOfJobId: cxId, task: 'audit it' })
  const gkId = gk.structuredContent.jobs[0].id
  await client.call('task_wait', { job_id: gkId, timeoutSec: 15 })
  const gBoard = (await client.call('ai_team_app_poll', { selectedJobId: gkId })).structuredContent
  assert.deepEqual(gBoard.jobs.find((x) => x.id === gkId).auditOfJobIds, [cxId])
  assert.deepEqual(gBoard.detail.auditOfJobIds, [cxId])
  assert.equal(gBoard.detail.accountShort, 'Grok 4.7')
  assert.match(gBoard.detail.parsedFinal.reply, /^Grok red-team clean; header=true$/)

  // 4) Project / account filters + project chips
  const onlyDemo = (await client.call('ai_team_app_poll', { project: 'demo' })).structuredContent
  assert.deepEqual(onlyDemo.jobs.map((x) => x.id), [slowId])
  const onlyCodex1 = (await client.call('ai_team_app_poll', { account: 'codex:acc1' })).structuredContent
  assert.deepEqual(onlyCodex1.jobs.map((x) => x.id), [cxId])
  assert.deepEqual(onlyCodex1.projects.map((p) => [p.name, p.count]).sort(), [['demo', 1], ['repo', 2]])
  assert.equal(onlyCodex1.projects[0].name, 'demo') // projects with running jobs first

  // 5) Cancelled job: error summary instead of a reply
  await client.call('task_cancel', { job_id: slowId })
  const cancelled = await until(async () => {
    const r = (await client.call('ai_team_app_poll', { selectedJobId: slowId })).structuredContent.detail
    return r.state === 'cancelled' ? r : null
  }, 10_000, 'cancelled state')
  assert.ok(cancelled.parsedFinal.errorSummary.length > 0)
  assert.equal(cancelled.accountShort, 'pro-b')
})

/** A finished job written straight to disk (no CLI run): `files` maps file name -> content (objects become JSON). */
function writeFakeJob(jobsDir, id, files) {
  const dir = join(jobsDir, id)
  mkdirSync(dir, { recursive: true })
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body))
  return dir
}

test('board: scrub on every text field, verbatim final.md, lossless step paging, file:// uris, empty path segments', async (t) => {
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)
  const sub = join(sb.repo, 'pkg')
  mkdirSync(sub, { recursive: true })
  const at = new Date().toISOString()
  const secretTask = '修复 登录 for alice@example.com\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789 key sk-ant-api03-SECRETSECRETSECRET'
  const id = 'codex-20261202-101010-aaaaaa'
  const reply = '## Claude final message\nReply for carol@example.com keeps its own heading\n\nmodel: my-own-line\nsessionId: mine'
  const lines = []
  for (let i = 0; i < 400; i++) {
    const text = i === 7 ? 'step 7 mail dave@example.com' : `step ${i}`
    lines.push(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
  }
  const partial = '{"type":"item.completed","item":{"type":"agent_mes'
  const dir = writeFakeJob(sb.jobsDir, id, {
    'job.json': { id, bridge: 'codex', args: { seat: 'codex', mode: 'workspace-write', task: secretTask, cwd: sub, model: 'gpt-6.2-sol', effort: 'high' } },
    'status.json': { id, bridge: 'codex', seat: 'codex', state: 'done', title: `[codex:workspace-write] ${secretTask}`, createdAt: at, startedAt: at, endedAt: at, progress: { note: 'last note by erin@example.com' } },
    'lineage.json': { seat: 'codex', mode: 'workspace-write', account: 'acc1', changedFiles: [{ path: 'pkg/dir with space/a#b?c 中文.txt', status: 'modified' }, { path: '/abs/x.txt', status: 'added' }] },
    'result.json': { text: '## Codex final message\nignored\n\nsessionId: x\nmodel: gpt-6.2-sol, effort high; 3.0 s wall\nusage: {"input_tokens":1}\n\n[codex-mcp] account: acc1; 5h: 10%→12% (resets 14:00); 7d: 3%→3%', isError: false },
    'final.md': `${reply}\n`,
    'stdout.log': `${lines.join('\n')}\n${partial}`,
  })
  // A job whose cwd says nothing and whose task names `.../Documents/antigravity//` (empty path segment)
  const id2 = 'codex-20261202-101011-bbbbbb'
  writeFakeJob(sb.jobsDir, id2, {
    'job.json': { id: id2, bridge: 'codex', args: { seat: 'codex', task: 'look at /home/user/Documents/antigravity// now' } },
    'status.json': { id: id2, bridge: 'codex', state: 'failed', createdAt: at, startedAt: at, endedAt: at, error: 'boom for frank@example.com' },
  })

  const client = new TestMcpClient(sb.env, 'antigravity', sb.repo)
  t.after(() => client.close())
  await client.init()

  const first = await client.call('ai_team_app_poll', { selectedJobId: id })
  assert.ok(!first.isError, first.content[0].text)
  const snap = first.structuredContent
  const all = JSON.stringify({ jobs: snap.jobs, detail: { ...snap.detail, steps: undefined } })
  for (const leak of ['@example.com', 'abcdefghijklmnopqrstuvwxyz0123456789', 'sk-ant-api03']) assert.ok(!all.includes(leak), `board leaked ${leak}`)
  const job = snap.jobs.find((j) => j.id === id)
  assert.match(job.title, /\[email\]/)
  assert.equal(job.note, 'last note by [email]')
  const d = snap.detail
  assert.match(d.prompt, /for \[email\]/)
  assert.match(d.prompt, /Bearer \[token\]/)
  assert.match(d.prompt, /key \[token\]/)
  // final.md wins verbatim (own heading + "model:" / "sessionId:" tail kept); stats & usage still come from result.json
  assert.equal(d.parsedFinal.reply, reply.replace('carol@example.com', '[email]'))
  assert.equal(d.parsedFinal.stats, '3s')
  assert.equal(d.parsedFinal.usageDelta, '5h 10%→12% · 7d 3%→3%')
  // changedFiles: uri from the git repo root (job sent from a subdirectory), with #, ?, space and CJK escaped
  const repoRoot = realpathSync(sb.repo)
  assert.equal(d.changedFiles[0].uri, pathToFileURL(join(repoRoot, 'pkg/dir with space/a#b?c 中文.txt')).href)
  assert.match(d.changedFiles[0].uri, /%20.*%23.*%3F/)
  assert.equal(fileURLToPath(d.changedFiles[0].uri), join(repoRoot, 'pkg/dir with space/a#b?c 中文.txt'))
  assert.equal(d.changedFiles[1].uri, 'file:///abs/x.txt')
  // Empty segment in an antigravity path neither throws nor invents a project
  const j2 = snap.jobs.find((j) => j.id === id2)
  assert.ok(j2 && j2.project, 'job with empty path segment is listed')

  // Step paging: batches of at most ~160 steps, offsets chain without gaps, nothing lost
  const got = []
  let r = d
  let rounds = 0
  for (;;) {
    rounds++
    assert.ok(r.steps.length <= 160, `batch too big: ${r.steps.length}`)
    got.push(...r.steps)
    if (!r.hasMore) break
    assert.ok(rounds < 10, 'paging never ends')
    r = (await client.call('ai_team_app_poll', { selectedJobId: id, stepOffset: r.offset })).structuredContent.detail
  }
  assert.equal(rounds, 3)
  assert.deepEqual(got.map((x) => x.text), Array.from({ length: 400 }, (_, i) => (i === 7 ? 'step 7 mail [email]' : `step ${i}`)))
  assert.equal(new Set(got.map((x) => x.at)).size, 400)
  // The half-written last line is not consumed and does not count as "more"
  const size = statSync(join(dir, 'stdout.log')).size
  assert.equal(r.offset, size - Buffer.byteLength(partial))
  assert.equal(r.hasMore, false)
  appendFileSync(join(dir, 'stdout.log'), 'sage","text":"step 400"}}\n')
  const tail = (await client.call('ai_team_app_poll', { selectedJobId: id, stepOffset: r.offset })).structuredContent.detail
  assert.deepEqual(tail.steps.map((x) => x.text), ['step 400'])
  assert.equal(tail.hasMore, false)

  // Without final.md, the old result.json stripping still applies
  unlinkSync(join(dir, 'final.md'))
  const viaText = (await client.call('ai_team_app_poll', { selectedJobId: id })).structuredContent.detail.parsedFinal
  assert.equal(viaText.reply, 'ignored')
  // Failed job: error summary scrubbed too
  const failed = (await client.call('ai_team_app_poll', { selectedJobId: id2 })).structuredContent.detail
  assert.equal(failed.parsedFinal.reply, '')
  assert.match(failed.parsedFinal.errorSummary, /boom for \[email\]/)
  // A log over the 2 MiB window: the first read starts at its tail on a whole line, then pages to the end
  const id3 = 'codex-20261202-101012-dddddd'
  const big = Array.from({ length: 2200 }, (_, i) => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: `big ${i} ${'x'.repeat(940)}` } }))
  writeFakeJob(sb.jobsDir, id3, {
    'job.json': { id: id3, bridge: 'codex', args: { seat: 'codex', task: 'big log', cwd: sb.repo } },
    'status.json': { id: id3, bridge: 'codex', state: 'done', createdAt: at, startedAt: at, endedAt: at },
    'stdout.log': `${big.join('\n')}\n`,
  })
  const nums = []
  let b = (await client.call('ai_team_app_poll', { selectedJobId: id3 })).structuredContent.detail
  for (let i = 0; ; i++) {
    nums.push(...b.steps.map((x) => Number(/^big (\d+) x+$/.exec(x.text)?.[1] ?? NaN)))
    if (!b.hasMore) break
    assert.ok(i < 30, 'big log paging never ends')
    b = (await client.call('ai_team_app_poll', { selectedJobId: id3, stepOffset: b.offset })).structuredContent.detail
  }
  assert.ok(nums[0] > 0, 'tail jump skipped the old head')
  assert.deepEqual(nums, Array.from({ length: 2200 - nums[0] }, (_, i) => nums[0] + i))
  assert.equal(b.offset, statSync(join(sb.jobsDir, id3, 'stdout.log')).size)

  // A job id that no longer exists: no detail (the board shows its own empty state)
  const gone = await client.call('ai_team_app_poll', { selectedJobId: 'codex-20200101-000000-cccccc' })
  assert.equal(gone.structuredContent.detail, null)
})

test('build-board.mjs regenerates board-app.html with the inlined SDK + board script and no external resources', async (t) => {
  const out = execFileSync(process.execPath, [BUILD_BOARD_PATH], { encoding: 'utf8' })
  assert.match(out, /wrote .*board-app\.html/)
  const html = readFileSync(BOARD_HTML, 'utf8')
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  assert.equal(scripts.length, 2)
  scripts.forEach((code, i) => new vm.Script(code, { filename: `board-script-${i}.js` }))
  assert.match(scripts[0], /window\.__MCP_EXT_APPS__ = \{ App: Ld, applyDocumentTheme: qv, applyHostStyleVariables: Lv \}/)
  assert.ok(scripts[0].length > 500_000, 'SDK bundle is inlined in full')
  for (const marker of ['ai_team_app_poll', 'ai_team_app_cancel', 'com.google.antigravity/toggle-aux-pane', '展开完整任务书', '执行轨迹', '★ 首选', 'pickRank', 'parsedFinal']) {
    assert.ok(scripts[1].includes(marker), `board.js missing ${marker}`)
  }
  assert.match(html, /<style>[\s\S]*--c[\s\S]*<\/style>/)
  assert.ok(!/<(?:script|link|img|iframe)\b[^>]*\b(?:src|href)\s*=/i.test(html), 'no external script/link tags')
  assert.ok(!/(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i.test(html), 'no external URLs')
  assert.ok(!/@import|url\(\s*["']?https?:/i.test(html.slice(html.indexOf('<style>'), html.indexOf('</style>'))), 'no external css')

  // The SDK + board boot without a host: App instance created, #app skeleton rendered
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)
  const elements = new Map()
  const fakeEl = (sel) => {
    if (!elements.has(sel)) elements.set(sel, { innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0, setAttribute() {}, getAttribute() { return null }, querySelector: () => null, classList: { toggle() {}, add() {}, remove() {} } })
    return elements.get(sel)
  }
  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    URL,
    TextEncoder,
    TextDecoder,
    AbortController,
    window: {},
    document: { getElementById: (id) => fakeEl(`#${id}`), querySelector: (sel) => fakeEl(sel), querySelectorAll: () => [], addEventListener() {} },
    Element: class {},
  }
  ctx.window.parent = { postMessage() {} }
  ctx.window.addEventListener = () => {}
  ctx.window.removeEventListener = () => {}
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(scripts[0], ctx)
  assert.equal(typeof ctx.window.__MCP_EXT_APPS__.App, 'function')
  ctx.window.__MCP_EXT_APPS__.App = class { connect() { return Promise.reject(new Error('no host in test')) } }
  vm.runInContext(scripts[1], ctx)
  assert.match(fakeEl('#app').innerHTML, /job-list[\s\S]*job-detail/)
  assert.match(fakeEl('.bar-row').innerHTML, /AI Team 协同看板/)
})

test('board.js: hasMore keeps pulling step batches, missing job shows an empty state, isError marks the poll failed', async () => {
  execFileSync(process.execPath, [BUILD_BOARD_PATH], { encoding: 'utf8' })
  const html = readFileSync(BOARD_HTML, 'utf8')
  const [sdk, board] = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  const elements = new Map()
  const fakeEl = (sel) => {
    if (!elements.has(sel)) elements.set(sel, { innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0, setAttribute() {}, getAttribute() { return null }, querySelector: () => null, classList: { toggle() {}, add() {}, remove() {} } })
    return elements.get(sel)
  }
  let onClick = null
  const ctx = {
    console, setTimeout, clearTimeout, setInterval: () => 0, URL, TextEncoder, TextDecoder, AbortController,
    window: {},
    document: { getElementById: (id) => fakeEl(`#${id}`), querySelector: (sel) => fakeEl(sel), querySelectorAll: () => [], addEventListener(type, fn) { if (type === 'click') onClick = fn } },
    Element: class {},
  }
  ctx.window.parent = { postMessage() {} }
  ctx.window.addEventListener = () => {}
  ctx.window.removeEventListener = () => {}
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(sdk, ctx)
  const calls = []
  const replies = []
  ctx.window.__MCP_EXT_APPS__.App = class {
    connect() { return Promise.resolve() }
    getHostContext() { return null }
    request() { return Promise.resolve({}) }
    callServerTool({ arguments: args }) { calls.push(args); const f = replies.shift(); return Promise.resolve(f ? f(args) : { structuredContent: {} }) }
  }
  const A = 'codex-20261202-101010-aaaaaa'
  const jobA = { id: A, root: '/r', seat: 'codex', state: 'done', title: 'A', project: 'p', accountShort: 'Codex 1', accountKey: 'codex:acc1' }
  const detailA = (steps, offset, hasMore) => ({
    ...jobA, cwd: '/r', prompt: 'task', steps, offset, hasMore, parsedFinal: { reply: 'ok' },
    changedFiles: [{ path: 'a#b.txt', status: 'modified', uri: 'file:///r/a%23b.txt' }],
  })
  replies.push(() => ({ structuredContent: { jobs: [jobA], projects: [], totalCount: 1, detail: detailA([{ kind: 'say', text: 's1', at: '0.0' }], 100, true) } }))
  replies.push(() => ({ structuredContent: { jobs: [jobA], projects: [], totalCount: 1, detail: detailA([{ kind: 'say', text: 's2', at: '100.0' }], 200, false) } }))
  vm.runInContext(board, ctx)
  await until(() => calls.length >= 2, 3_000, 'hasMore follow-up poll')
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(calls.length, 2, 'no extra polls once caught up')
  assert.equal(calls[0].stepOffset, 0)
  assert.deepEqual([calls[1].stepOffset, calls[1].selectedJobId], [100, A])
  const detailHtml = () => fakeEl('.job-detail').innerHTML
  assert.match(detailHtml(), /data-open-uri="file:\/\/\/r\/a%23b\.txt"/)
  assert.match(detailHtml(), /执行轨迹 \(2\)/)

  // Tool-level error: the live dot turns red instead of the error being swallowed
  const target = (map) => Object.assign(new ctx.Element(), { closest: (sel) => map[sel] || null })
  const attrEl = (attrs) => ({ getAttribute: (k) => attrs[k] ?? null, setAttribute() {} })
  replies.push(() => ({ isError: true, content: [{ type: 'text', text: 'ai-team error: boom' }] }))
  await onClick({ target: target({ '[data-action]': attrEl({ 'data-action': 'refresh' }) }), stopPropagation() {} })
  await until(() => /live-dot err/.test(fakeEl('.bar-row').innerHTML), 3_000, 'poll error dot')

  // Audit target that no longer exists: empty state, never the previous job's detail / cancel button
  const gone = 'codex-20200101-000000-cccccc'
  replies.push(() => ({ structuredContent: { jobs: [jobA], projects: [], totalCount: 1, detail: null } }))
  await onClick({ target: target({ '[data-job-id]': attrEl({ 'data-job-id': gone, 'data-job-root': '' }) }), stopPropagation() {} })
  assert.ok(!detailHtml().includes(A), 'placeholder does not keep the previous job')
  await until(() => detailHtml().includes('找不到该任务记录（可能已清理）'), 3_000, 'missing job empty state')
  assert.equal(calls[calls.length - 1].selectedJobId, gone)
  assert.ok(!detailHtml().includes('data-cancel-id'))
})


// ---------- Grok 4.7 subscription credits + local web board (HTTP mode) ----------

function bootBoardScript({ fetchImpl, location, reply } = {}) {
  const html = readFileSync(BOARD_HTML, 'utf8')
  const [sdk, board] = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  const elements = new Map()
  const fakeEl = (sel) => {
    if (!elements.has(sel)) elements.set(sel, { innerHTML: '', scrollTop: 0, scrollHeight: 0, clientHeight: 0, setAttribute() {}, getAttribute() { return null }, querySelector: () => null, classList: { toggle() {}, add() {}, remove() {} } })
    return elements.get(sel)
  }
  const ctx = {
    console, setTimeout, clearTimeout, setInterval: () => 0, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController,
    window: {},
    document: { getElementById: (id) => fakeEl(`#${id}`), querySelector: (sel) => fakeEl(sel), querySelectorAll: () => [], addEventListener() {} },
    Element: class {},
  }
  if (fetchImpl) ctx.fetch = fetchImpl
  if (location) ctx.window.location = location
  ctx.window.parent = { postMessage() {} }
  ctx.window.addEventListener = () => {}
  ctx.window.removeEventListener = () => {}
  ctx.globalThis = ctx
  vm.createContext(ctx)
  vm.runInContext(sdk, ctx)
  const calls = []
  ctx.window.__MCP_EXT_APPS__.App = class {
    connect() { return Promise.resolve() }
    getHostContext() { return null }
    request() { return Promise.resolve({}) }
    callServerTool(req) { calls.push(req); return Promise.resolve(reply ? reply(req) : { structuredContent: {} }) }
  }
  vm.runInContext(board, ctx)
  return { fakeEl, calls }
}

test('grok credits: billing endpoint feeds task_status / board poll / quota card; 401 marks auth_expired; token and email never leak', async (t) => {
  const TOKEN = 'xai-grok-sub-token-SHOULD-NEVER-LEAK-0123456789'
  const EMAIL = 'grok-owner@example.com'
  const start = new Date(Date.now() - 2 * 86_400_000).toISOString()
  const end = new Date(Date.now() + 30 * 3_600_000).toISOString()
  const seen = []
  const mock = createHttpServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization })
    if (req.url.startsWith('/expired')) { res.writeHead(401); return res.end('{}') }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ config: { creditUsagePercent: 20, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start, end } } }))
  })
  await new Promise((r) => mock.listen(0, '127.0.0.1', r))
  t.after(() => mock.close())
  const billing = `http://127.0.0.1:${mock.address().port}`

  const withGrokLogin = (sb) => {
    const grokHome = join(sb.base, 'home', '.grok')
    mkdirSync(grokHome, { recursive: true })
    writeFileSync(join(grokHome, 'auth.json'), JSON.stringify({
      'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828': { key: ` ${TOKEN} `, auth_mode: 'oauth', email: EMAIL },
    }))
    return join(sb.base, 'home', '.cache', 'ai-team-accounts', '_grok_usage.json')
  }

  // 1) 20% used this week
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)
  const cachePath = withGrokLogin(sb)
  const client = new TestMcpClient({ ...sb.env, GROK_BILLING_URL: `${billing}/ok` }, 'antigravity', sb.repo)
  t.after(() => client.close())
  await client.init()
  const st = await client.call('task_status', {})
  const g = st.structuredContent.seats.grok
  assert.equal(g.status, 'ready')
  assert.equal(g.periodLabel, '7d')
  assert.equal(g.usedPercent, 20)
  assert.equal(g.remainingPercent, 80)
  assert.equal(g.resetsAt, new Date(Date.parse(end)).toISOString())
  assert.deepEqual([g.running, g.maxConcurrent, g.defaultModel, g.mode], [0, 2, 'grok-4.7', 'read-only'])
  const text = st.content[0].text
  assert.match(text, /- Grok 4\.7: 7d 20% \(remaining 80%, resets [^)]+\); running 0\/2; CLI: installed/)
  assert.match(text, /Web Dashboard: http:\/\/127\.0\.0\.1:7312\/ \(open via node ".*mcp-jobs\/board\/open\.mjs"\)/)
  assert.equal(seen[0].auth, `Bearer ${TOKEN}`)
  const poll = await client.call('ai_team_app_poll', {})
  assert.deepEqual(poll.structuredContent.accounts.seats.grok, g)
  assert.equal(seen.length, 1, 'fresh cache: no second billing request within 15 min')
  for (const blob of [text, JSON.stringify(st.structuredContent), JSON.stringify(poll.structuredContent), readFileSync(cachePath, 'utf8')]) {
    assert.ok(!blob.includes(TOKEN) && !blob.includes(EMAIL), 'grok token / email must not leak')
  }

  // The quota card renders a 7d meter for Grok
  execFileSync(process.execPath, [BUILD_BOARD_PATH], { encoding: 'utf8' })
  const ui = bootBoardScript({ reply: () => ({ structuredContent: { accounts: poll.structuredContent.accounts, jobs: [], projects: [], totalCount: 0, detail: null } }) })
  await until(() => /Grok 4\.7/.test(ui.fakeEl('.quota').innerHTML) && ui.fakeEl('.quota').innerHTML.includes('width:20%'), 3_000, 'grok meter')
  const quota = ui.fakeEl('.quota').innerHTML
  assert.match(quota, /acct-card mini has-meter[\s\S]*Grok 4\.7[\s\S]*xhigh · 只读 · 0\/2[\s\S]*<span class="k">7d<\/span>/)
  assert.match(quota, /剩余 80%/)

  // 2) Login expired (401)
  const sb2 = makeFixtureSandbox()
  t.after(sb2.cleanup)
  const cache2 = withGrokLogin(sb2)
  const c2 = new TestMcpClient({ ...sb2.env, GROK_BILLING_URL: `${billing}/expired` }, 'antigravity', sb2.repo)
  t.after(() => c2.close())
  await c2.init()
  const st2 = await c2.call('task_status', {})
  const g2 = st2.structuredContent.seats.grok
  assert.equal(g2.status, 'auth_expired')
  assert.equal(g2.usedPercent, null)
  assert.equal(g2.remainingPercent, null)
  assert.match(st2.content[0].text, /Grok 4\.7: login expired/)
  assert.ok(!readFileSync(cache2, 'utf8').includes(TOKEN))
  const ui2 = bootBoardScript({ reply: () => ({ structuredContent: { accounts: st2.structuredContent, jobs: [], projects: [], totalCount: 0, detail: null } }) })
  await until(() => /sdot auth_expired[\s\S]*Grok 4\.7[\s\S]*登录失效/.test(ui2.fakeEl('.quota').innerHTML), 3_000, 'grok auth_expired card')

  // 3) Offline (GROK_BILLING_URL=off): no request, card falls back to the compact tag
  const before = seen.length
  const sb3 = makeFixtureSandbox()
  t.after(sb3.cleanup)
  withGrokLogin(sb3)
  const c3 = new TestMcpClient(sb3.env, 'antigravity', sb3.repo)
  t.after(() => c3.close())
  await c3.init()
  const g3 = (await c3.call('task_status', {})).structuredContent.seats.grok
  assert.equal(seen.length, before)
  assert.deepEqual([g3.status, g3.usedPercent, g3.resetsAt], ['ready', null, null])
})

test('web board (HTTP mode): GET / serves the full board, /api/ai-team/* need the board header, reveal-file only for changed files', async (t) => {
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)
  execFileSync(process.execPath, [BUILD_BOARD_PATH], { encoding: 'utf8' })
  const at = new Date().toISOString()
  const id = 'codex-20261212-101010-aaaaaa'
  writeFakeJob(sb.jobsDir, id, {
    'job.json': { id, bridge: 'codex', args: { seat: 'codex', mode: 'workspace-write', task: 'edit hello', cwd: sb.repo } },
    'status.json': { id, bridge: 'codex', seat: 'codex', state: 'done', title: 'edit hello', createdAt: at, startedAt: at, endedAt: at },
    'lineage.json': { seat: 'codex', mode: 'workspace-write', changedFiles: [{ path: 'hello.txt', status: 'modified' }] },
    'result.json': { text: '## Codex final message\ndone', isError: false },
  })

  const probe = createHttpServer()
  await new Promise((r) => probe.listen(0, '127.0.0.1', r))
  const port = probe.address().port
  await new Promise((r) => probe.close(r))
  const child = spawn(process.execPath, [WEB_BOARD_SERVER, '--port', String(port), '--root', sb.jobsDir, '--no-discover'], {
    env: { ...process.env, ...sb.env }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => { try { child.kill('SIGTERM') } catch {} })
  const base = `http://127.0.0.1:${port}`
  await until(async () => { try { return (await fetch(`${base}/api/ai-team/health`)).ok } catch { return false } }, 10_000, 'web board up')

  const page = await fetch(`${base}/`)
  assert.equal(page.status, 200)
  assert.match(page.headers.get('content-type'), /text\/html/)
  const html = await page.text()
  assert.match(html, /<title>AI Team 协同看板<\/title>/)
  assert.ok(html.includes('/api/ai-team/poll') && html.includes('ai_team_app_poll'))
  assert.match(await (await fetch(`${base}/legacy`)).text(), /app\.js/)

  const post = (path, body, headers = { 'x-ai-team-board': '1' }) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  })
  assert.equal((await post('/api/ai-team/poll', {}, {})).status, 403)
  assert.equal((await post('/api/ai-team/cancel', { job_id: id }, {})).status, 403)
  assert.equal((await post('/api/ai-team/reveal-file', { job_id: id, uri: 'file:///etc/passwd' }, {})).status, 403)
  assert.equal((await post('/api/ai-team/poll', 'x'.repeat(70 * 1024))).status, 413)

  const r = await post('/api/ai-team/poll', { filter: 'all', selectedJobId: id })
  assert.equal(r.status, 200)
  const { structuredContent: sc } = await r.json()
  assert.ok(sc.accounts?.seats?.claude && sc.accounts.seats.grok, 'accounts')
  assert.deepEqual(sc.jobs.map((j) => j.id), [id])
  assert.equal(sc.detail.id, id)
  const goodUri = sc.detail.changedFiles[0].uri
  assert.equal(goodUri, pathToFileURL(join(realpathSync(sb.repo), 'hello.txt')).href)

  // A root outside the configured ones is ignored; only the job's own changed files can be revealed
  assert.equal((await post('/api/ai-team/reveal-file', { job_id: id, root: sc.detail.root, uri: 'file:///etc/passwd' })).status, 404)
  assert.equal((await post('/api/ai-team/reveal-file', { job_id: id, root: sc.detail.root, uri: `${goodUri}/../../x` })).status, 404)
  assert.equal((await post('/api/ai-team/reveal-file', { job_id: 'codex-20200101-000000-bbbbbb', uri: goodUri })).status, 404)
  assert.equal((await post('/api/ai-team/reveal-file', { job_id: id, root: '/', uri: goodUri.replace('hello', 'other') })).status, 404)
  const c = await (await post('/api/ai-team/cancel', { job_id: id, root: sc.detail.root })).json()
  assert.deepEqual([c.ok, c.isError], [true, false])
  assert.match(c.message, /already done/)

  // board.js in HTTP mode: polls same-origin /api/ai-team/poll with the board header, reads ?filter / ?job_id
  const fetched = []
  const ui = bootBoardScript({
    location: { protocol: 'http:', search: `?filter=failed&job_id=${id}` },
    fetchImpl: async (url, init) => {
      fetched.push({ url, init })
      return { ok: true, status: 200, json: async () => ({ structuredContent: { ...sc, jobs: [] } }) }
    },
  })
  await until(() => fetched.length >= 1, 3_000, 'http poll')
  assert.equal(ui.calls.length, 0, 'no MCP App calls in HTTP mode')
  assert.equal(fetched[0].url, '/api/ai-team/poll')
  assert.equal(fetched[0].init.method, 'POST')
  assert.equal(fetched[0].init.headers['x-ai-team-board'], '1')
  const sent = JSON.parse(fetched[0].init.body)
  assert.deepEqual([sent.filter, sent.selectedJobId], ['failed', id])
  await until(() => ui.fakeEl('.job-detail').innerHTML.includes('点击在访达中定位'), 3_000, 'http-mode open hint')
})

// ---------- Claude 1h hot-cache auto-resume & expired-session compact handoff ----------

/**
 * A fake Claude CLI that, like the real one, keeps `<configDir>/projects/<cwd>/<sid>.jsonl`, fails `--resume`
 * of an unknown session with "No conversation found", and reports per-turn usage. Prompt switches:
 * `SLEEP_MS=n` (hold the run), `CTX=n` (context tokens of the turn), `WRITE_TO=path` (a Write tool_use in the
 * session file), `FAIL_ON_RESUME` (any resume errors out), `BASH<<cmd>>` (a Bash tool call reported before
 * that failure). Every run is logged to `log` as one JSON line.
 */
function addSessionClaude(sb) {
  const bin = join(sb.base, 'bins', 'fake-claude-sessions')
  const log = join(sb.base, 'claude-runs.jsonl')
  writeFileSync(bin, `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
const args = process.argv.slice(2)
const prompt = readFileSync(0, 'utf8')
const configDir = process.env.CLAUDE_CONFIG_DIR || ''
const acct = basename(configDir || 'default').replace(/^\\.claude-/, '')
const ri = args.indexOf('--resume')
const resume = ri >= 0 ? args[ri + 1] : ''
const cwd = process.cwd()
appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ acct, resume, prompt, cwd }) + '\\n')
const projects = join(configDir, 'projects')
const find = (sid) => {
  try { for (const d of readdirSync(projects)) { const p = join(projects, d, sid + '.jsonl'); if (existsSync(p)) return p } } catch {}
  return ''
}
const out = (ev) => console.log(JSON.stringify(ev))
if (resume && (!find(resume) || prompt.includes('FAIL_ON_RESUME'))) {
  const bash = /BASH<<(.+?)>>/.exec(prompt)?.[1]
  if (bash) out({ type: 'assistant', session_id: resume, message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: bash } }] } })
  out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'No conversation found with session ID: ' + resume })
  process.exit(1)
}
const sleepMs = Number(/SLEEP_MS=(\\d+)/.exec(prompt)?.[1] || 0)
const ctx = Number(/CTX=(\\d+)/.exec(prompt)?.[1] || 1500)
const writeTo = /WRITE_TO=(\\S+)/.exec(prompt)?.[1] || ''
const sid = resume || randomUUID()
const file = find(sid) || join(projects, cwd.replace(/[^A-Za-z0-9]/g, '-'), sid + '.jsonl')
const reply = 'Fake reply on ' + acct + (resume ? ' resumed ' + resume : ' fresh')
const usage = { input_tokens: 10, cache_creation_input_tokens: ctx - 10 - 500, cache_read_input_tokens: 500, output_tokens: 20 }
setTimeout(() => {
  const content = [{ type: 'text', text: reply }]
  if (writeTo) content.unshift({ type: 'tool_use', id: 'tu1', name: 'Write', input: { file_path: writeTo, content: 'x' } })
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, [
    { type: 'user', sessionId: sid, cwd, message: { role: 'user', content: prompt } },
    { type: 'assistant', sessionId: sid, message: { model: 'claude-opus-5-5', content, usage } },
  ].map((x) => JSON.stringify(x)).join('\\n') + '\\n')
  out({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-opus-5-5' })
  out({ type: 'assistant', session_id: sid, message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: reply }], usage } })
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, num_turns: 1, result: reply })
}, sleepMs)
`)
  chmodSync(bin, 0o755)
  return {
    env: { ...sb.env, CLAUDE_CLI_PATH: bin, FAKE_CLAUDE_LOG: log },
    runs: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    statePath: join(sb.base, 'home', '.cache', 'ai-team-accounts', '_claude_accounts.json'),
  }
}

async function runClaudeJob(client, args, timeoutSec = 20) {
  const started = await client.call('delegate_task', { seat: 'claude', ...args })
  assert.ok(!started.isError, started.content[0].text)
  const id = started.structuredContent.jobs[0].id
  const done = await client.call('task_wait', { job_id: id, timeoutSec })
  return { id, done, job: done.structuredContent.jobs[0], text: done.content[0].text }
}

test('claude-mcp accounts: recordSession keeps old fields + sanitizes meta; compact handoff extraction is bounded and safe', () => {
  const state = { accounts: {}, sessions: {} }
  recordSession(state, 's1', 'acc1', 1000)
  assert.deepEqual(state.sessions.s1, { account: 'acc1', at: 1000 })
  recordSession(state, 's1', 'acc2', 2000, { cwd: '/tmp/x/../y', model: ' claude-opus-5-5 ', mode: 'read-only', contextTokens: 1234.7, isError: false, inUse: true, inUseAt: 1999 })
  assert.deepEqual(state.sessions.s1, { account: 'acc2', at: 2000, cwd: '/tmp/y', model: 'claude-opus-5-5', mode: 'read-only', contextTokens: 1234, isError: false, inUse: true, inUseAt: 1999 })
  recordSession(state, 's1', 'acc2', 3000, { mode: 'worktree', contextTokens: -5, inUse: false })
  assert.equal(state.sessions.s1.mode, 'read-only')
  assert.equal(state.sessions.s1.contextTokens, 1234)
  assert.equal(state.sessions.s1.inUse, false)
  assert.equal(state.sessions.s1.at, 3000)
  recordSession(state, '', 'acc1', 1)
  assert.deepEqual(Object.keys(state.sessions), ['s1'])

  const dir = mkdtempSync(join(tmpdir(), 'ai-team-handoff-'))
  try {
    assert.equal(extractCompactSessionHandoff(join(dir, 'missing.jsonl')), '')
    const f = join(dir, 's.jsonl')
    const ev = [
      { type: 'user', isMeta: true, message: { content: 'meta caveat' } },
      { type: 'user', message: { content: [{ type: 'tool_result', content: 'tool out' }] } },
      { type: 'user', message: { content: [{ type: 'text', text: `Build the parser for alice@example.com ${'p'.repeat(2000)}` }] } },
      { type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', name: 'Write', input: { file_path: '/r/a.ts' } }, { type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] } },
      { type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/r/a.ts' } }, { type: 'tool_use', name: 'NotebookEdit', input: { notebook_path: '/r/n.ipynb' } }] } },
      { type: 'assistant', isSidechain: true, message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: '/r/sidechain.ts' } }, { type: 'text', text: 'sidechain text' }] } },
      { type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Parser done; key sk-ant-api03-SECRETSECRET' }] } },
      { type: 'assistant', isApiErrorMessage: true, message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 500' }] } },
    ]
    writeFileSync(f, `${ev.map((e) => JSON.stringify(e)).join('\n')}\n{broken json\n`)
    const h = extractCompactSessionHandoff(f)
    assert.match(h, /^## Initial task\nBuild the parser for \[email\] p+\n\n## Files changed \(2\)\n- \/r\/a\.ts\n- \/r\/n\.ipynb\n\n## Last conclusion\nParser done; key \[token\]$/)
    // Scrubbed first, then cut: the task is exactly 1200 characters of already-scrubbed text
    assert.equal(/## Initial task\n([^\n]*)/.exec(h)[1].length, 1200)
    assert.ok(!h.includes('meta caveat') && !h.includes('tool out') && !h.includes('sidechain') && !h.includes('API Error'))
    assert.equal(extractCompactSessionHandoff(f, { maxChars: 50 }).length, 50)

    // Over 64 MB: head 512 KB gives only the first task (+ files), tail 512 KB only files + last reply;
    // the cut half-lines at both window edges and the middle are never parsed
    const line = (ev) => `${JSON.stringify(ev)}\n`
    const pad = (ev, bytes) => line({ ...ev, pad: 'x'.repeat(bytes) })
    const big = join(dir, 'big.jsonl')
    writeFileSync(big, line({ type: 'user', message: { content: 'first big task' } }))
    appendFileSync(big, pad({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: '/r/mid.ts' } }, { type: 'text', text: 'MIDDLE-NEVER-READ' }] } }, 600 * 1024))
    truncateSync(big, 65 * 1024 * 1024)
    appendFileSync(big, `\n${line({ type: 'user', message: { content: 'TAIL USER IS NOT THE TASK' } })}`)
    appendFileSync(big, line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: '/r/z.ts' } }, { type: 'text', text: 'big final' }] } }))
    assert.equal(extractCompactSessionHandoff(big), '## Initial task\nfirst big task\n\n## Files changed (1)\n- /r/z.ts\n\n## Last conclusion\nbig final')
    // A head with no complete user line: the tail's user message is never promoted to "Initial task"
    const headless = join(dir, 'headless.jsonl')
    writeFileSync(headless, pad({ type: 'user', message: { content: 'cut head user' } }, 700 * 1024))
    truncateSync(headless, 65 * 1024 * 1024)
    appendFileSync(headless, `\n${line({ type: 'user', message: { content: 'TAIL USER IS NOT THE TASK' } })}${line({ type: 'assistant', message: { content: [{ type: 'text', text: 'tail reply' }] } })}`)
    assert.equal(extractCompactSessionHandoff(headless), '## Last conclusion\ntail reply')
    // Window edges exactly on line boundaries: the first head line ends at byte 512 KiB, the tail window starts
    // right after a newline. Neither whole line is dropped.
    const aligned = join(dir, 'aligned.jsonl')
    const userBase = { type: 'user', message: { content: 'aligned task' } }
    const userLine = JSON.stringify({ ...userBase, pad: 'x'.repeat(512 * 1024 - Buffer.byteLength(JSON.stringify({ ...userBase, pad: '' }))) })
    assert.equal(Buffer.byteLength(userLine), 512 * 1024)
    writeFileSync(aligned, `${userLine}\n`)
    truncateSync(aligned, 65 * 1024 * 1024 - 1)
    appendFileSync(aligned, '\n')
    const firstTail = line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: '/r/aligned.ts' } }] } })
    const lastBase = { type: 'assistant', message: { content: [{ type: 'text', text: 'aligned final' }] } }
    appendFileSync(aligned, firstTail + line({ ...lastBase, pad: 'x'.repeat(512 * 1024 - Buffer.byteLength(firstTail) - Buffer.byteLength(line({ ...lastBase, pad: '' }))) }))
    assert.equal(statSync(aligned).size, 65 * 1024 * 1024 + 512 * 1024)
    assert.equal(extractCompactSessionHandoff(aligned), '## Initial task\naligned task\n\n## Files changed (1)\n- /r/aligned.ts\n\n## Last conclusion\naligned final')

    // Scrub before cutting: a cut that would leave "sk-ABCDEFG" (too short for the scrub pattern) leaks nothing
    const secret = `${'a'.repeat(1189)} sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345 after`
    assert.match(scrub(secret.slice(0, 1200)), /sk-ABCDEFG$/, 'cut-then-scrub would leak the token prefix')
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
    const cut = join(dir, 'cut.jsonl')
    writeFileSync(cut, [
      line({ type: 'user', message: { content: secret } }),
      line({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: `${'b'.repeat(3499)}😀 tail` }] } }),
    ].join(''))
    const hc = extractCompactSessionHandoff(cut)
    assert.ok(!hc.includes('sk-A'), 'no token fragment survives')
    assert.ok(hc.startsWith(`## Initial task\n${'a'.repeat(1189)} [token] af\n`), 'scrubbed first, then cut at 1200')
    assert.equal(/## Last conclusion\n(.*)$/s.exec(hc)[1], 'b'.repeat(3499))
    assert.ok(!lone.test(hc))
    const emo = join(dir, 'emoji.jsonl')
    writeFileSync(emo, line({ type: 'user', message: { content: '😀'.repeat(10) } }))
    const he = extractCompactSessionHandoff(emo, { maxChars: '## Initial task\n'.length + 3 })
    assert.equal(he, '## Initial task\n😀')
    assert.ok(!lone.test(he))
    assert.equal(safeTruncate('ab😀', 3), 'ab')
    assert.equal(safeTruncate('ab😀', 4), 'ab😀')
    assert.equal(safeTruncate('abc', 10), 'abc')

    // Symlinked session files / project dirs are skipped by the lookup, like the handoff reader rejects them
    const cfg = join(dir, 'cfg')
    const outside = join(dir, 'outside')
    mkdirSync(join(cfg, 'projects', 'p'), { recursive: true })
    mkdirSync(outside)
    writeFileSync(join(cfg, 'projects', 'p', 'real-sid.jsonl'), line({ type: 'user', message: { content: 'real' } }))
    writeFileSync(join(outside, 'via-dir.jsonl'), line({ type: 'user', message: { content: 'outside' } }))
    writeFileSync(join(outside, 'via-file.jsonl'), line({ type: 'user', message: { content: 'outside' } }))
    symlinkSync(join(outside, 'via-file.jsonl'), join(cfg, 'projects', 'p', 'via-file.jsonl'))
    symlinkSync(outside, join(cfg, 'projects', 'linked'))
    assert.equal(findSessionFile(cfg, 'real-sid'), join(cfg, 'projects', 'p', 'real-sid.jsonl'))
    assert.equal(findSessionFile(cfg, 'via-file'), '')
    assert.equal(findSessionFile(cfg, 'via-dir'), '')
    assert.equal(extractCompactSessionHandoff(join(cfg, 'projects', 'p', 'via-file.jsonl')), '')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('claude hot cache (opt-in CLAUDE_AUTO_HOT_RESUME=1): same cwd auto-resumes on the owning account; freshSession, mode, >80k context and failed resume start fresh', async (t) => {
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)
  const fx = addSessionClaude(sb)
  const client = new TestMcpClient({ ...fx.env, CLAUDE_AUTO_HOT_RESUME: '1' }, 'antigravity', sb.repo)
  t.after(() => client.close())
  await client.init()

  // 1) First run pinned to acc2 (acc1 ranks first for auto picks)
  const first = await runClaudeJob(client, { account: 'acc2', cwd: sb.repo, task: 'first task' })
  assert.ok(!first.done.isError, first.text)
  const s1 = first.job.sessionId
  assert.match(s1, /^[0-9a-f-]{36}$/)
  assert.equal(first.job.account, 'acc2')
  let st = JSON.parse(readFileSync(fx.statePath, 'utf8'))
  assert.deepEqual(
    { ...st.sessions[s1], at: 0 },
    { account: 'acc2', at: 0, cwd: realpathSync(sb.repo), model: 'claude-opus-5-5', mode: 'workspace-write', contextTokens: 1500, isError: false, inUse: false, inUseAt: 0, inUseBy: '' },
  )

  // 2) Same cwd, no sessionId, account auto: resumes s1 on acc2 instead of the higher-ranked acc1
  const second = await runClaudeJob(client, { cwd: sb.repo, task: 'second task' })
  assert.ok(!second.done.isError, second.text)
  let runs = fx.runs()
  assert.deepEqual([runs.at(-1).acct, runs.at(-1).resume], ['acc2', s1])
  assert.equal(second.job.sessionId, s1)
  assert.equal(second.job.account, 'acc2')
  assert.match(second.text, new RegExp(`\\[ai-team\\] hot-cache auto-resumed session ${s1} \\(0m old\\) on acc2`))
  st = JSON.parse(readFileSync(fx.statePath, 'utf8'))
  assert.equal(st.sessions[s1].inUse, false)

  // The board reply is the model's text only, with or without final.md
  const reply = `Fake reply on acc2 resumed ${s1}`
  const viaMd = (await client.call('ai_team_app_poll', { selectedJobId: second.id })).structuredContent.detail.parsedFinal
  assert.equal(viaMd.reply, reply)
  unlinkSync(join(sb.jobsDir, second.id, 'final.md'))
  const viaText = (await client.call('ai_team_app_poll', { selectedJobId: second.id })).structuredContent.detail.parsedFinal
  assert.equal(viaText.reply, reply)
  assert.equal(viaText.errorSummary, '')

  // 3) freshSession: true skips the warm session; combining it with sessionId is rejected
  const fresh = await runClaudeJob(client, { cwd: sb.repo, freshSession: true, task: 'fresh please' })
  assert.ok(!fresh.done.isError, fresh.text)
  assert.equal(fx.runs().at(-1).resume, '')
  assert.notEqual(fresh.job.sessionId, s1)
  assert.ok(!/hot-cache auto-resumed/.test(fresh.text))
  const clash = await client.call('delegate_task', { seat: 'claude', cwd: sb.repo, sessionId: s1, freshSession: true, task: 'x' })
  assert.equal(clash.isError, true)
  assert.match(clash.content[0].text, /conflicting parameters/)

  // 4) Another mode never reuses a writer's session
  const ro = await runClaudeJob(client, { cwd: sb.repo, mode: 'read-only', task: 'look only' })
  assert.ok(!ro.done.isError, ro.text)
  assert.equal(fx.runs().at(-1).resume, '')

  // 5) The newest warm session fails to resume before writing anything: dropped, job rerun fresh and succeeds
  const s3 = fresh.job.sessionId
  const before = fx.runs().length
  const flaky = await runClaudeJob(client, { cwd: sb.repo, task: 'FAIL_ON_RESUME go' })
  assert.ok(!flaky.done.isError, flaky.text)
  runs = fx.runs().slice(before)
  assert.deepEqual(runs.map((r) => r.resume), [s3, ''])
  assert.match(flaky.text, new RegExp(`hot-cache auto-resume of session ${s3} on acc\\d failed before writing; retried as a fresh session`))
  st = JSON.parse(readFileSync(fx.statePath, 'utf8'))
  assert.equal(st.sessions[s3].isError, true)
  assert.equal(st.sessions[s3].inUse, false)

  // 6) A session whose context grew past CLAUDE_HOT_CACHE_MAX_CONTEXT (default 80k; hard ceiling 180k < 200k 2x cliff) is not resumed
  const big = join(sb.repo, 'big')
  mkdirSync(big)
  const huge = await runClaudeJob(client, { cwd: big, task: 'CTX=90000 load everything' })
  assert.ok(!huge.done.isError, huge.text)
  st = JSON.parse(readFileSync(fx.statePath, 'utf8'))
  assert.equal(st.sessions[huge.job.sessionId].contextTokens, 90000)
  const after = await runClaudeJob(client, { cwd: big, task: 'next step' })
  assert.ok(!after.done.isError, after.text)
  assert.equal(fx.runs().at(-1).resume, '')
  assert.notEqual(after.job.sessionId, huge.job.sessionId)

  // Even if CLAUDE_HOT_CACHE_MAX_CONTEXT is set above 200k, the 180k hard ceiling blocks 2x long-context auto-resumes
  const cappedClient = new TestMcpClient({ ...fx.env, CLAUDE_AUTO_HOT_RESUME: '1', CLAUDE_HOT_CACHE_MAX_CONTEXT: '500000' }, 'antigravity', sb.repo)
  t.after(() => cappedClient.close())
  await cappedClient.init()
  const over200k = join(sb.repo, 'over200k')
  mkdirSync(over200k)
  const sOver = await runClaudeJob(cappedClient, { cwd: over200k, task: 'CTX=190000 near cliff' })
  const afterOver = await runClaudeJob(cappedClient, { cwd: over200k, task: 'must not auto-resume' })
  assert.equal(fx.runs().at(-1).resume, '')
  assert.notEqual(afterOver.job.sessionId, sOver.job.sessionId)

  // 7) A recorded session whose .jsonl is gone is never auto-resumed (no "No conversation found")
  const gone = join(sb.repo, 'gone')
  mkdirSync(gone)
  const g1 = await runClaudeJob(client, { cwd: gone, task: 'one' })
  const file = execFileSync('find', [join(sb.base, 'home'), '-name', `${g1.job.sessionId}.jsonl`], { encoding: 'utf8' }).trim()
  unlinkSync(file)
  const g2 = await runClaudeJob(client, { cwd: gone, task: 'two' })
  assert.ok(!g2.done.isError, g2.text)
  assert.equal(fx.runs().at(-1).resume, '')
})

test('claude hot cache (opt-in CLAUDE_AUTO_HOT_RESUME=1): two concurrent jobs in one cwd never claim the same warm session', async (t) => {
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)
  const fx = addSessionClaude(sb)
  const client = new TestMcpClient({ ...fx.env, CLAUDE_AUTO_HOT_RESUME: '1' }, 'antigravity', sb.repo)
  t.after(() => client.close())
  await client.init()

  const seed = await runClaudeJob(client, { cwd: sb.repo, task: 'seed' })
  const s1 = seed.job.sessionId
  const before = fx.runs().length
  const started = await client.call('delegate_task', {
    tasks: [
      { seat: 'claude', cwd: sb.repo, task: 'SLEEP_MS=2500 a' },
      { seat: 'claude', cwd: sb.repo, task: 'SLEEP_MS=2500 b' },
    ],
  })
  assert.ok(!started.isError, started.content[0].text)
  const ids = started.structuredContent.jobs.map((j) => j.id)
  const done = await client.call('task_wait', { job_ids: ids, timeoutSec: 30 })
  assert.ok(!done.isError, done.content[0].text)
  const runs = fx.runs().slice(before)
  assert.equal(runs.length, 2)
  assert.deepEqual(runs.map((r) => r.resume).sort(), ['', s1])
  const sids = done.structuredContent.jobs.map((j) => j.sessionId)
  assert.equal(new Set(sids).size, 2)
  assert.ok(sids.includes(s1))
  const st = JSON.parse(readFileSync(fx.statePath, 'utf8'))
  assert.ok(sids.every((sid) => st.sessions[sid].inUse === false))
})

test('claude expired sessionId: fresh session with compact handoff, auto moves off a cooling account, forceResume resumes raw', async (t) => {
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)
  const fx = addSessionClaude(sb)
  const client = new TestMcpClient(fx.env, 'antigravity', sb.repo)
  t.after(() => client.close())
  await client.init()

  const first = await runClaudeJob(client, { account: 'acc1', cwd: sb.repo, task: 'Initial: build the importer WRITE_TO=/abs/src/importer.ts' })
  assert.ok(!first.done.isError, first.text)
  const s1 = first.job.sessionId
  const sessionFile = execFileSync('find', [join(sb.base, 'home'), '-name', `${s1}.jsonl`], { encoding: 'utf8' }).trim()
  assert.ok(sessionFile)

  // Age the session by 2 h (state + file mtime) and put its owner acc1 in cooldown
  const old = Date.now() - 2 * 3600_000
  const st = JSON.parse(readFileSync(fx.statePath, 'utf8'))
  st.sessions[s1].at = old
  st.accounts.acc1 = { ...(st.accounts.acc1 || {}), cooldownUntil: Date.now() + 3600_000 }
  writeFileSync(fx.statePath, JSON.stringify(st))
  utimesSync(sessionFile, old / 1000, old / 1000)

  // 1) account auto: no --resume, handoff injected, runs on the healthy acc2
  const auto = await runClaudeJob(client, { sessionId: s1, account: 'auto', cwd: sb.repo, task: 'Follow-up: add tests' })
  assert.ok(!auto.done.isError, auto.text)
  let run = fx.runs().at(-1)
  assert.deepEqual([run.acct, run.resume], ['acc2', ''])
  assert.ok(run.prompt.startsWith(`[Prior Session Compact Handoff — session ${s1} expired (120m > 55m 1h cache TTL); started fresh session to avoid full history re-cache]\n## Initial task\nInitial: build the importer`), run.prompt)
  assert.match(run.prompt, /## Files changed \(1\)\n- \/abs\/src\/importer\.ts/)
  assert.match(run.prompt, /## Last conclusion\nFake reply on acc1 fresh\n\n---\n\nFollow-up: add tests/)
  assert.match(auto.text, new RegExp(`\\(session ${s1} cache expired after 120m; started fresh session with compact handoff\\)`))
  assert.equal(auto.job.account, 'acc2')
  assert.notEqual(auto.job.sessionId, s1)

  // 2) sessionId without account behaves like auto once expired
  const bare = await runClaudeJob(client, { sessionId: s1, cwd: sb.repo, task: 'bare follow-up' })
  assert.ok(!bare.done.isError, bare.text)
  assert.deepEqual([fx.runs().at(-1).acct, fx.runs().at(-1).resume], ['acc2', ''])

  // 3) Pinned to its owner: still a fresh session with the handoff, on acc1 (manual pins ignore cooldown)
  const pinned = await runClaudeJob(client, { sessionId: s1, account: 'acc1', cwd: sb.repo, task: 'pinned follow-up' })
  assert.ok(!pinned.done.isError, pinned.text)
  run = fx.runs().at(-1)
  assert.deepEqual([run.acct, run.resume], ['acc1', ''])
  assert.match(run.prompt, /^\[Prior Session Compact Handoff — session /)

  // 4) forceResume: raw --resume of the expired session, no handoff
  const forced = await runClaudeJob(client, { sessionId: s1, account: 'acc1', forceResume: true, cwd: sb.repo, task: 'forced follow-up' })
  assert.ok(!forced.done.isError, forced.text)
  run = fx.runs().at(-1)
  assert.deepEqual([run.acct, run.resume], ['acc1', s1])
  assert.ok(!run.prompt.includes('Prior Session Compact Handoff'))
  assert.ok(!/cache expired/.test(forced.text))
  assert.equal(forced.job.sessionId, s1)
})

test('claude mayWrote: only one plain read-only command counts as read-only; claim tokens stop ABA releases', () => {
  for (const ro of ['cat a.txt', 'git status', 'ls -la src', 'rg foo src', 'git diff HEAD~1', "bash -lc 'cat a.txt'", `cat ${'a'.repeat(400)}.txt`]) {
    assert.equal(isReadOnlyBashCommand(ro), true, ro)
  }
  for (const rw of [
    'echo x > a.txt', 'cat a >> b', 'git status && rm x', 'ls; rm -rf x', 'cat a | tee b', 'ls || touch x', 'echo $(rm x)',
    'echo `rm x`', 'cat a\nrm b', "sed -i 's/a/b/' f", "sed -ie 's/a/b/' f", "sed --in-place 's/a/b/' f",
    'git diff --output=x.patch', "git diff '--output=fixture.patch'", 'git diff "--output" x.patch', "rg '--pre=sh' foo",
    'git log --output x.txt', 'find . -name "*.tmp" -delete', 'find . -exec rm {} +', 'tree -o out.txt',
    'npm test', 'rm x', '', "sed -n '1,5p' f.txt", "sed -n '1w out.txt' f.txt", 'find . -name x', 'tree', 'rg -o foo', 'rg --pre ./run.sh foo',
    `cat a.txt${' '.repeat(400)}> out.txt`,
  ]) {
    assert.equal(isReadOnlyBashCommand(rw), false, rw)
  }

  const t0 = 1_000_000_000_000
  const st = { accounts: {}, sessions: { s: { account: 'acc1', at: t0 } } }
  assert.equal(claimSessionRecord(st, 's', 'A', t0), true)
  assert.deepEqual([st.sessions.s.inUse, st.sessions.s.inUseBy, st.sessions.s.inUseAt], [true, 'A', t0])
  assert.equal(sessionHeldByOther(st.sessions.s, 'A', t0 + 1), false)
  assert.equal(sessionHeldByOther(st.sessions.s, 'B', t0 + 1), true)
  assert.equal(sessionHeldByOther(st.sessions.s, '', t0 + 1), true)
  assert.equal(st.sessions.s.inUsePid, process.pid)
  assert.equal(claimSessionRecord(st, 's', 'B', t0 + 3600_000), false, 'live claim is exclusive')
  assert.equal(claimSessionRecord(st, 's', 'B', t0 + 3 * 3600_000), false, 'a 3 h job (max timeout) keeps its claim')
  // A's claim goes stale (> 3h10m); B takes over; A's late release must not free B's claim
  assert.equal(claimSessionRecord(st, 's', 'B', t0 + 4 * 3600_000), true)
  assert.equal(st.sessions.s.at, t0 + 4 * 3600_000, 'claiming refreshes last activity')
  assert.equal(releaseSessionRecord(st, 's', 'A'), false)
  assert.deepEqual([st.sessions.s.inUse, st.sessions.s.inUseBy], [true, 'B'])
  assert.equal(releaseSessionRecord(st, 's', 'B'), true)
  assert.deepEqual([st.sessions.s.inUse, st.sessions.s.inUseAt, st.sessions.s.inUseBy, st.sessions.s.inUsePid], [false, 0, '', 0])
  assert.equal(releaseSessionRecord(st, 's', ''), false)
  // A session known only from its .jsonl gets a bare record so the claim still locks it
  assert.equal(claimSessionRecord(st, 'new', 'C', t0), false)
  assert.equal(claimSessionRecord(st, 'new', 'C', t0, 'acc2'), true)
  assert.deepEqual(st.sessions.new, { account: 'acc2', at: t0, inUse: true, inUseAt: t0, inUseBy: 'C', inUsePid: process.pid })
  // A claim whose worker process is gone is free at once, however fresh
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid
  const now = Date.now()
  st.sessions.dead = { account: 'acc1', at: now, inUse: true, inUseAt: now, inUseBy: 'D', inUsePid: deadPid }
  assert.equal(sessionHeldByOther(st.sessions.dead, 'E', now), false)
  assert.equal(claimSessionRecord(st, 'dead', 'E', now), true)
  st.sessions.live = { account: 'acc1', at: now, inUse: true, inUseAt: now, inUseBy: 'L', inUsePid: process.pid }
  assert.equal(sessionHeldByOther(st.sessions.live, 'E', now), true)
  // Even if worker inUsePid died, an orphan detached CLI process group in cli-groups still holds the claim
  const gdir = mkdtempSync(join(tmpdir(), 'ai-team-grp-'))
  const orphan = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { detached: true, stdio: 'ignore' })
  try {
    writeFileSync(join(gdir, 'cli-groups'), `${orphan.pid} 0\n`)
    st.sessions.orphan = { account: 'acc1', at: now, inUse: true, inUseAt: now, inUseBy: 'O', inUsePid: deadPid, inUseJobDir: gdir }
    assert.equal(sessionHeldByOther(st.sessions.orphan, 'E', now), true, 'live orphan CLI group keeps session locked')
    process.kill(-orphan.pid, 'SIGKILL')
  } finally {
    try { process.kill(-orphan.pid, 'SIGKILL') } catch {}
    rmSync(gdir, { recursive: true, force: true })
  }
  // Legacy claim without a token still blocks until stale
  st.sessions.old = { account: 'acc1', at: t0, inUse: true, inUseAt: t0 }
  assert.equal(sessionHeldByOther(st.sessions.old, 'X', t0 + 1), true)

  // MAX_SESSIONS (1000) eviction drops the oldest idle records, never a claimed one
  const dir = mkdtempSync(join(tmpdir(), 'ai-team-evict-'))
  try {
    const path = join(dir, 'state.json')
    const sessions = {}
    for (let i = 0; i < 1001; i++) sessions[`s${i}`] = { account: 'acc1', at: t0 + i }
    sessions.s0.inUse = true
    writeFileSync(path, JSON.stringify({ accounts: {}, sessions }))
    stateStore(path).update(() => {})
    const kept = JSON.parse(readFileSync(path, 'utf8')).sessions
    assert.equal(Object.keys(kept).length, 1000)
    assert.ok(kept.s0, 'claimed session survives')
    assert.ok(!kept.s1, 'oldest idle session evicted')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('claude session claims: explicit sessionId waits for a live claim, never frees a claim it lost, redirects block hot retry', async (t) => {
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)
  const fx = addSessionClaude(sb)
  const store = stateStore(fx.statePath)
  const client = new TestMcpClient({ ...fx.env, CLAUDE_AUTO_HOT_RESUME: '1' }, 'antigravity', sb.repo)
  t.after(() => client.close())
  await client.init()

  const seed = await runClaudeJob(client, { account: 'acc1', cwd: sb.repo, task: 'seed' })
  const s1 = seed.job.sessionId
  const hold = (by, at = Date.now(), pid = undefined) => store.update((s) => { Object.assign(s.sessions[s1], { inUse: true, inUseAt: at, inUseBy: by, ...(pid ? { inUsePid: pid } : {}) }) })
  const free = () => store.update((s) => { Object.assign(s.sessions[s1], { inUse: false, inUseAt: 0, inUseBy: '' }) })
  const rec = () => store.read().sessions[s1]

  // 1) Another live job holds s1: explicit resumes (auto and pinned) wait, then run once it is released
  for (const account of [undefined, 'acc1']) {
    hold('other-job')
    const before = fx.runs().length
    const started = await client.call('delegate_task', { seat: 'claude', cwd: sb.repo, sessionId: s1, task: 'resume me', ...(account ? { account } : {}) })
    assert.ok(!started.isError, started.content[0].text)
    const id = started.structuredContent.jobs[0].id
    await until(async () => {
      const r = await client.call('ai_team_app_poll', { selectedJobId: id })
      return /waiting for session .* \(in use by another job\)/.test(r.structuredContent.jobs.find((j) => j.id === id)?.note || '')
    }, 10_000, `waiting note (${account || 'auto'})`)
    assert.equal(fx.runs().length, before, 'did not run while the session was held')
    assert.equal(rec().inUseBy, 'other-job')
    free()
    const done = await client.call('task_wait', { job_id: id, timeoutSec: 20 })
    assert.ok(!done.isError, done.content[0].text)
    assert.deepEqual([fx.runs().at(-1).resume, fx.runs().length], [s1, before + 1])
    assert.deepEqual([rec().inUse, rec().inUseBy], [false, ''])
  }

  // 2) A stale claim (> 3h10m) or a fresh one whose worker process is gone does not block
  for (const [by, at, pid] of [['crashed-job', Date.now() - 4 * 3600_000], ['dead-worker', Date.now(), spawnSync(process.execPath, ['-e', '']).pid]]) {
    hold(by, at, pid)
    const stale = await runClaudeJob(client, { cwd: sb.repo, sessionId: s1, task: `after ${by}` })
    assert.ok(!stale.done.isError, stale.text)
    assert.equal(fx.runs().at(-1).resume, s1)
    assert.deepEqual([rec().inUse, rec().inUseBy], [false, ''])
  }

  // 3) ABA: our claim is taken over mid-run; our late settle/finally must leave the new holder's claim intact
  const before = fx.runs().length
  const started = await client.call('delegate_task', { seat: 'claude', cwd: sb.repo, sessionId: s1, task: 'SLEEP_MS=2500 long resume' })
  const id = started.structuredContent.jobs[0].id
  await until(() => fx.runs().length > before, 10_000, 'run started')
  assert.equal(rec().inUse, true)
  assert.match(rec().inUseBy, /^claude-.+-\d+-\d+$/)
  assert.ok(Number.isInteger(rec().inUsePid) && rec().inUsePid > 0 && rec().inUsePid !== process.pid)
  hold('thief')
  const done = await client.call('task_wait', { job_id: id, timeoutSec: 20 })
  assert.ok(!done.isError, done.content[0].text)
  assert.deepEqual([rec().inUse, rec().inUseBy], [true, 'thief'])
  free()

  // 4) An auto-resumed session that failed after `echo x > a.txt` may have written: no fresh rerun
  const n = fx.runs().length
  const redirect = await runClaudeJob(client, { cwd: sb.repo, task: 'FAIL_ON_RESUME BASH<<echo x > a.txt>>' })
  assert.equal(redirect.done.isError, true)
  assert.deepEqual(fx.runs().slice(n).map((r) => r.resume), [s1])
  assert.ok(!/retried as a fresh session/.test(redirect.text))
  // ...while a plain read-only command before the failure still allows the rerun
  const s2 = (await runClaudeJob(client, { cwd: sb.repo, freshSession: true, task: 'new warm one' })).job.sessionId
  const m = fx.runs().length
  const ro = await runClaudeJob(client, { cwd: sb.repo, task: 'FAIL_ON_RESUME BASH<<git status>>' })
  assert.ok(!ro.done.isError, ro.text)
  assert.deepEqual(fx.runs().slice(m).map((r) => r.resume), [s2, ''])
  // ...and the redirect is judged on the full command, not the 300-character display copy
  const s3 = ro.job.sessionId
  const k = fx.runs().length
  const longCmd = await runClaudeJob(client, { cwd: sb.repo, task: `FAIL_ON_RESUME BASH<<cat a.txt${' '.repeat(400)}> out.txt>>` })
  assert.equal(longCmd.done.isError, true)
  assert.deepEqual(fx.runs().slice(k).map((r) => r.resume), [s3])

  // 5) The wait for a held session stops at timeoutMs (auto and pinned) and never starts the CLI late
  hold('other-job')
  const j = fx.runs().length
  const timed = await client.call('delegate_task', {
    tasks: [
      { seat: 'claude', cwd: sb.repo, sessionId: s1, timeoutMs: 10_000, task: 'too late auto' },
      { seat: 'claude', cwd: sb.repo, sessionId: s1, account: 'acc1', timeoutMs: 10_000, task: 'too late pinned' },
    ],
  })
  const timedIds = timed.structuredContent.jobs.map((x) => x.id)
  const timedDone = await client.call('task_wait', { job_ids: timedIds, timeoutSec: 30 })
  for (const x of timedDone.structuredContent.jobs) assert.equal(x.state, 'failed')
  assert.match(timedDone.content[0].text, /Timed out[^\n]*session/)
  assert.equal(fx.runs().length, j, 'CLI never started')
  assert.equal(rec().inUseBy, 'other-job')
  free()
})

test('board: a reply that mentions "[ai-team] " is not cut; only the exact hot-cache trailer is machine tail', async (t) => {
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)
  const at = new Date().toISOString()
  const body = 'Intro line\n[ai-team] is the name of our bridge\nmore body\n[ai-team] hot-cache auto-resumed lookalike in prose'
  const quoted = 'The trailer looks like:\n[ai-team] hot-cache auto-resumed session 0f3c (3m old) on acc1\nand that is all.'
  const tail = '\n\nsessionId: 0f3c\nmodel: claude-opus-5-5, effort high; 1 turns; 2.0 s wall\n\n[claude-mcp] account: acc1; 5h: 1%→2% (resets 14:00); 7d: 1%→1%\n\n[ai-team] hot-cache auto-resumed session 0f3c (3m old) on acc1'
  const jobs = {
    'claude-20261202-101010-aaaaaa': `## Claude final message\n${body}${tail}`,
    'claude-20261202-101011-bbbbbb': '## Claude final message\nbody text\n[ai-team] signing off',
    'claude-20261202-101012-cccccc': '## Claude final message\nshort reply\n\n[ai-team] hot-cache auto-resumed session 0f3c (12m old) on acc2',
    'claude-20261202-101013-dddddd': `## Claude final message\n${quoted}${tail}`,
  }
  for (const [id, text] of Object.entries(jobs)) {
    writeFakeJob(sb.jobsDir, id, {
      'job.json': { id, bridge: 'claude', args: { seat: 'claude', mode: 'workspace-write', task: 'x', cwd: sb.repo, model: 'claude-opus-5-5' } },
      'status.json': { id, bridge: 'claude', seat: 'claude', state: 'done', createdAt: at, startedAt: at, endedAt: at },
      'result.json': { text, isError: false },
    })
  }
  const client = new TestMcpClient(sb.env, 'antigravity', sb.repo)
  t.after(() => client.close())
  await client.init()
  const reply = async (id) => (await client.call('ai_team_app_poll', { selectedJobId: id })).structuredContent.detail.parsedFinal.reply
  assert.equal(await reply('claude-20261202-101010-aaaaaa'), body)
  assert.equal(await reply('claude-20261202-101011-bbbbbb'), 'body text\n[ai-team] signing off')
  assert.equal(await reply('claude-20261202-101012-cccccc'), 'short reply')
  assert.equal(await reply('claude-20261202-101013-dddddd'), quoted)
})

test('claude quota controls: auto hot-resume off by default, medium default effort, >=70% high-water single concurrency, and exact meter ledger', async (t) => {
  const sb = makeFixtureSandbox()
  t.after(sb.cleanup)
  const meterBin = join(sb.base, 'bins', 'fake-claude-meter')
  const runLog = join(sb.base, 'meter-runs.jsonl')
  writeFileSync(meterBin, `#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
const args = process.argv.slice(2)
const prompt = readFileSync(0, 'utf8')
const configDir = process.env.CLAUDE_CONFIG_DIR || ''
const acct = basename(configDir || 'default').replace(/^\\.claude-/, '')
const entry = process.env.CLAUDE_CODE_ENTRYPOINT || 'sdk-cli'
const ei = args.indexOf('--effort')
const effort = ei >= 0 ? args[ei + 1] : ''
const ri = args.indexOf('--resume')
const resume = ri >= 0 ? args[ri + 1] : ''
const sleepMs = Number(/SLEEP_MS=(\\d+)/.exec(prompt)?.[1] || 0)
const cumCost = Number(/COST=([\\d.]+)/.exec(prompt)?.[1] || 1.0)
const fhStart = Number(/FH1=([\\d.]+)/.exec(prompt)?.[1] || 0.20)
const fhEnd = Number(/FH2=([\\d.]+)/.exec(prompt)?.[1] || 0.225)
const resetSec = Math.floor(Date.now() / 1000) + 7200
const sid = resume || randomUUID()
const cwd = process.cwd()
const startedAt = Date.now()
setTimeout(() => {
  const endedAt = Date.now()
  appendFileSync(process.env.FAKE_METER_LOG, JSON.stringify({ acct, entry, effort, resume, sid, startedAt, endedAt }) + '\\n')
  const file = join(configDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), sid + '.jsonl')
  mkdirSync(dirname(file), { recursive: true })
  const usage = {
    input_tokens: 20,
    cache_creation_input_tokens: 12000,
    cache_read_input_tokens: 50000,
    output_tokens: 1500,
    output_tokens_details: { thinking_tokens: 400 },
    cache_creation: { ephemeral_1h_input_tokens: 12000, ephemeral_5m_input_tokens: 0 },
  }
  appendFileSync(file, JSON.stringify({ type: 'user', sessionId: sid, message: { content: prompt } }) + '\\n')
  const out = (ev) => console.log(JSON.stringify(ev))
  out({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-opus-5-5' })
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: fhStart, resetsAt: resetSec }, seven_day: { utilization: 0.10, resetsAt: resetSec + 86400 } } } })
  out({ type: 'assistant', session_id: sid, message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Metered reply on ' + acct }], usage } })
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: fhEnd, resetsAt: resetSec }, seven_day: { utilization: 0.11, resetsAt: resetSec + 86400 } } } })
  out({ type: 'result', subtype: 'success', is_error: false, session_id: sid, num_turns: 2, total_cost_usd: cumCost, usage, result: 'Metered reply on ' + acct })
}, sleepMs)
`)
  chmodSync(meterBin, 0o755)

  const stateDir = join(sb.base, 'home', '.cache', 'ai-team-accounts')
  const statePath = join(stateDir, '_claude_accounts.json')
  const ledgerPath = join(stateDir, 'claude-usage-ledger.jsonl')
  const client = new TestMcpClient({ ...sb.env, CLAUDE_CLI_PATH: meterBin, FAKE_METER_LOG: runLog }, 'antigravity', sb.repo)
  t.after(() => client.close())
  await client.init()
  const readRuns = () => readFileSync(runLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const readLedger = () => readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))

  // 1) Seed pre-run 5h=20% on acc2; first job pinned to acc2 uses default effort=medium and entrypoint=ai-call
  const resetSec = Math.floor(Date.now() / 1000) + 7200
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(statePath, JSON.stringify({
    accounts: {
      acc1: { usage: { used5h: 10, reset5h: resetSec, used7d: 5, reset7d: resetSec + 86400, updatedAt: Date.now() } },
      acc2: { usage: { used5h: 20, reset5h: resetSec, used7d: 10, reset7d: resetSec + 86400, updatedAt: Date.now() } },
    },
    sessions: {},
  }))

  const j1 = await runClaudeJob(client, { account: 'acc2', cwd: sb.repo, task: 'COST=1.0 FH1=0.205 FH2=0.225 first clean' })
  assert.ok(!j1.done.isError, j1.text)
  assert.equal(readRuns()[0].effort, 'medium')
  assert.equal(readRuns()[0].entry, 'ai-call')
  assert.match(j1.text, /\[claude-mcp\] meter: entrypoint=ai-call; account=acc2; turn_cost=\$1\.0000; 5h_exact=20\.0%→22\.5% \(Δ\+2\.5%, 2\.50%\/\$1\); overlap=clean/)
  // Board strips the [claude-mcp] meter trailer cleanly
  unlinkSync(join(sb.jobsDir, j1.id, 'final.md'))
  const p1 = (await client.call('ai_team_app_poll', { selectedJobId: j1.id })).structuredContent.detail.parsedFinal
  assert.equal(p1.reply, 'Metered reply on acc2')

  // 2) Second job in the SAME cwd with NO sessionId: auto hot-resume is OFF by default -> fresh session on higher-ranked acc1 (also labeled ai-call!)
  const j2 = await runClaudeJob(client, { cwd: sb.repo, effort: 'high', task: 'COST=0.80 FH1=0.11 FH2=0.155 fresh on acc1' })
  assert.ok(!j2.done.isError, j2.text)
  assert.equal(readRuns()[1].acct, 'acc1')
  assert.equal(readRuns()[1].resume, '')
  assert.equal(readRuns()[1].effort, 'high')
  assert.equal(readRuns()[1].entry, 'ai-call')
  assert.notEqual(j2.job.sessionId, j1.job.sessionId)

  // 3) Explicit sessionId resume on j1 (acc2): cumulative total_cost_usd=2.50 -> turnCostUsd is incremental $1.50 (not $2.50!)
  const j3 = await runClaudeJob(client, { sessionId: j1.job.sessionId, cwd: sb.repo, task: 'COST=2.50 FH1=0.23 FH2=0.263 explicit resume' })
  assert.ok(!j3.done.isError, j3.text)
  assert.equal(readRuns()[2].resume, j1.job.sessionId)
  const led3 = readLedger().at(-1)
  assert.equal(led3.turnCostUsd, 1.5)
  assert.equal(led3.sessionTotalCostUsd, 2.5)
  assert.equal(led3.delta5h, 3.8) // 22.5% -> 26.3%
  assert.equal(led3.pct5hPerUsd, 2.53)
  assert.equal(led3.concurrentOverlap, false)
  const lin3 = JSON.parse(readFileSync(join(sb.jobsDir, j3.id, 'lineage.json'), 'utf8'))
  assert.equal(lin3.claudeMeter.turnCostUsd, 1.5)
  assert.equal(lin3.claudeMeter.entrypoint, 'ai-call')

  // 4) High-water >=70%: raise acc1 to 75% (cap drops 2 -> 1), keep acc2 at 26.3% (cap=2)
  const stNow = JSON.parse(readFileSync(statePath, 'utf8'))
  stNow.accounts.acc1.usage = { used5h: 75, reset5h: resetSec, used7d: 5, reset7d: resetSec + 86400, updatedAt: Date.now() }
  writeFileSync(statePath, JSON.stringify(stNow))
  const snap = (await client.call('task_status', {})).structuredContent
  assert.equal(snap.seats.claude.defaultEffort, 'medium')
  assert.equal(snap.seats.claude.accounts.find((a) => a.name === 'acc1').maxConcurrent, 1)
  assert.equal(snap.seats.claude.accounts.find((a) => a.name === 'acc2').maxConcurrent, 2)

  // Two concurrent jobs pinned to acc1 (75% >= 70%) MUST serialize (never overlap!) instead of double-crashing into 100%
  const beforePin = readRuns().length
  const pinBatch = await client.call('delegate_task', {
    tasks: [
      { seat: 'claude', account: 'acc1', cwd: sb.repo, task: 'SLEEP_MS=1200 FH1=0.76 FH2=0.78 pin1' },
      { seat: 'claude', account: 'acc1', cwd: sb.repo, task: 'SLEEP_MS=1200 FH1=0.78 FH2=0.80 pin2' },
    ],
  })
  const pinDone = await client.call('task_wait', { job_ids: pinBatch.structuredContent.jobs.map((j) => j.id), timeoutSec: 20 })
  assert.ok(!pinDone.isError, pinDone.content[0].text)
  const [pRun1, pRun2] = readRuns().slice(beforePin)
  assert.ok(pRun2.startedAt >= pRun1.endedAt - 50, `expected serialized runs at >=70% high-water, got ${pRun1.endedAt} vs ${pRun2.startedAt}`)

  // Meanwhile on low-water acc2 (26.3% < 70%), two concurrent jobs run in parallel AND are flagged overlap=concurrent (pct5hPerUsd=null)
  const beforePar = readRuns().length
  const parBatch = await client.call('delegate_task', {
    tasks: [
      { seat: 'claude', account: 'acc2', cwd: sb.repo, task: 'SLEEP_MS=2500 COST=1.0 FH1=0.27 FH2=0.31 par1' },
      { seat: 'claude', account: 'acc2', cwd: sb.repo, task: 'SLEEP_MS=2500 COST=1.0 FH1=0.28 FH2=0.31 par2' },
    ],
  })
  const parDone = await client.call('task_wait', { job_ids: parBatch.structuredContent.jobs.map((j) => j.id), timeoutSec: 20 })
  assert.ok(!parDone.isError, parDone.content[0].text)
  const [cRun1, cRun2] = readRuns().slice(beforePar)
  assert.ok(cRun2.startedAt < cRun1.endedAt, 'low-water acc2 still runs 2 jobs concurrently')
  const parLedgers = readLedger().slice(-2)
  assert.ok(parLedgers.every((x) => x.concurrentOverlap === true && x.pct5hPerUsd === null))
})
