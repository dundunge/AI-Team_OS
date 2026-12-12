// node:test entry for mcp-jobs: `node --test mcp-jobs/test/` (run from the repo root).
// 1. the fault-injection acceptance (fi-tests.mjs after: fake CLIs through the grok/codex bridges)
// 2. the opt-in cancel wrap-up hook cfg.cancelGraceMs (AUDIT_分工调整_DSH多承担.md §3-1), through a
//    minimal bridge (grace-bridge.mjs); without the option the worker exits as before.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }

test('故障注入验收 fi-tests.mjs after：全部 OK', { timeout: 15 * 60_000 }, async () => {
  const out = []
  const code = await new Promise((ok) => {
    // node --test sets NODE_TEST_CONTEXT for child processes; inherited by the servers and workers
    // that fi-tests spawns it changes how they run (P1-4 then fails in 1 s), so run it as it runs standalone.
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const c = spawn(process.execPath, [join(HERE, 'fi-tests.mjs'), 'after'], { stdio: ['ignore', 'pipe', 'pipe'], env })
    c.stdout.on('data', (d) => out.push(String(d)))
    c.stderr.on('data', (d) => out.push(String(d)))
    c.on('exit', ok)
  })
  const text = out.join('')
  assert.equal(code, 0, text.slice(-4000))
  assert.match(text, /summary \(after\): \d+ OK, 0 BUG, 0 ERROR/)
})

function session(env) {
  const child = spawn(process.execPath, [join(HERE, 'grace-bridge.mjs')], { stdio: ['pipe', 'pipe', 'pipe'], env })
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

async function cancelRun({ graceMs, wrapMs }) {
  const jobs = mkdtempSync(join(tmpdir(), 'jobs-grace-'))
  const env = { ...process.env, AI_JOBS_DIR: jobs, WRAP_MS: String(wrapMs) }
  if (graceMs !== undefined) env.GRACE_MS = String(graceMs)
  else delete env.GRACE_MS
  const s = session(env)
  try {
    await s.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } })
    const started = (await s.rpc('tools/call', { name: 'gr_start', arguments: { task: 'x' } })).result.content[0].text
    const id = /(gr-\d{8}-\d{6}-[0-9a-f]{6})/.exec(started)[1]
    const dir = join(jobs, id)
    for (let i = 0; readJson(join(dir, 'status.json'))?.state !== 'running'; i++) { assert.ok(i < 200, 'never running'); await sleep(100) }
    const t0 = Date.now()
    await s.rpc('tools/call', { name: 'gr_cancel', arguments: { job_id: id } })
    for (let i = 0; readJson(join(dir, 'status.json'))?.state !== 'cancelled'; i++) { assert.ok(i < 200, 'never cancelled'); await sleep(50) }
    const ms = Date.now() - t0
    const reply = (await s.rpc('tools/call', { name: 'gr_result', arguments: { job_id: id } })).result.content[0].text
    return { ms, dir, reply, result: readJson(join(dir, 'result.json')), hasFinal: existsSync(join(dir, 'final.md')) }
  } finally {
    s.close()
  }
}

test('取消收尾钩子：没设 cancelGraceMs（codex、grok 的情形）→ 照旧立刻退出，不写结果', { timeout: 60_000 }, async () => {
  const r = await cancelRun({ wrapMs: 300 })
  assert.equal(r.result, null)
  assert.equal(r.hasFinal, false)
  assert.match(r.reply, /no result: the job ended as cancelled/)
})

test('取消收尾钩子：cancelGraceMs 内收尾完 → 结果落成 result.json / final.md，状态仍是 cancelled', { timeout: 60_000 }, async () => {
  const r = await cancelRun({ graceMs: 3_000, wrapMs: 300 })
  assert.deepEqual(r.result, { text: 'wrapped up after cancel', isError: true })
  assert.equal(readFileSync(join(r.dir, 'final.md'), 'utf8'), 'wrapped up after cancel\n')
  assert.match(r.reply, /^wrapped up after cancel\n\n\[gr-mcp\] job_id: gr-\S+; cancelled$/)
})

test('取消收尾钩子：执行器超过 cancelGraceMs 还没收尾 → 到点就退出，不等它', { timeout: 60_000 }, async () => {
  const r = await cancelRun({ graceMs: 500, wrapMs: 5_000 })
  assert.equal(r.result, null)
  assert.ok(r.ms < 4_000, `cancel took ${r.ms} ms`)
})
