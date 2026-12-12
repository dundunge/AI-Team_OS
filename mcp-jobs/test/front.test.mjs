// 全局登记用的前置进程（jobs.mjs runFront，AI_BRIDGE_ROOTS=1）：
// 启动目录不是项目时，靠客户端的 roots/list 找到项目，任务目录落在项目里。
// 跑法：node --test mcp-jobs/test/front.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, 'front-bridge.mjs')

// A client that speaks just enough MCP. `roots`: directory to answer roots/list with, '' = the
// client has no roots capability, 'silent' = it claims the capability but never answers.
function client({ startDir, roots, env = {} }) {
  const e = { ...process.env, ...env }
  if (!('AI_JOBS_DIR' in env)) delete e.AI_JOBS_DIR
  const child = spawn(process.execPath, [BRIDGE], { cwd: startDir, stdio: ['pipe', 'pipe', 'pipe'], env: e })
  let buf = ''
  let nextId = 1
  const waiters = new Map()
  const rootsAsked = []
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (c) => {
    buf += c
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1)
      if (m.method === 'roots/list') {
        rootsAsked.push(m.id)
        if (roots !== 'silent') child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { roots: [{ uri: pathToFileURL(roots).href, name: 'p' }] } })}\n`)
        continue
      }
      if (m.id !== undefined && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id) }
    }
  })
  const rpc = (method, params) => new Promise((ok) => { const id = nextId++; waiters.set(id, ok); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`) })
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result
  const init = async () => {
    const r = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: roots ? { roots: { listChanged: true } } : {}, clientInfo: { name: 't', version: '0' } })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    return r.result
  }
  const close = () => new Promise((ok) => { child.on('close', ok); child.stdin.end() })
  return { init, rpc, call, close, rootsAsked }
}

function dirs() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'front-test-')))
  const startDir = join(base, 'spare'); const project = join(base, 'project')
  mkdirSync(startDir); mkdirSync(project)
  return { base, startDir, project }
}

async function runOne(c) {
  const res = await c.call('fr_run', { task: 'x' })
  return res.content[0].text
}

test('前置进程：握手和列工具不落盘、不问 roots；第一次调用才问，任务落在项目目录', { timeout: 60_000 }, async () => {
  const d = dirs()
  const c = client({ startDir: d.startDir, roots: d.project, env: { AI_BRIDGE_ROOTS: '1' } })
  try {
    const init = await c.init()
    assert.equal(init.serverInfo.name, 'fr-mcp')
    assert.equal(init.instructions, 'front test bridge')
    const tools = (await c.rpc('tools/list', {})).result.tools.map((t) => t.name)
    assert.deepEqual(tools, ['fr_start', 'fr_wait', 'fr_result', 'fr_cancel', 'fr_run'])
    assert.equal(c.rootsAsked.length, 0)
    assert.equal(existsSync(join(d.startDir, 'tmp')), false)
    assert.equal(existsSync(join(d.project, 'tmp')), false)

    const text = await runOne(c)
    assert.match(text, new RegExp(`cwd=${d.project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`))
    assert.equal(c.rootsAsked.length, 1)
    assert.equal(existsSync(join(d.project, 'tmp/ai-jobs')), true)
    assert.equal(existsSync(join(d.startDir, 'tmp')), false)

    // 之后的调用直接透传，不再问
    const again = await c.call('fr_result', {})
    assert.match(again.content[0].text, /fr-\d{8}-\d{6}-[0-9a-f]{6}\s+done/)
    assert.equal(c.rootsAsked.length, 1)
  } finally { await c.close(); rmSync(d.base, { recursive: true, force: true }) }
})

test('前置进程：客户端没有 roots 能力 → 用启动目录', { timeout: 60_000 }, async () => {
  const d = dirs()
  const c = client({ startDir: d.startDir, roots: '', env: { AI_BRIDGE_ROOTS: '1' } })
  try {
    await c.init()
    assert.match(await runOne(c), new RegExp(`cwd=${d.startDir}\\b`))
    assert.equal(c.rootsAsked.length, 0)
  } finally { await c.close(); rmSync(d.base, { recursive: true, force: true }) }
})

test('前置进程：客户端不回 roots → 等 5 秒后用启动目录，调用不挂死', { timeout: 60_000 }, async () => {
  const d = dirs()
  const c = client({ startDir: d.startDir, roots: 'silent', env: { AI_BRIDGE_ROOTS: '1' } })
  try {
    await c.init()
    assert.match(await runOne(c), new RegExp(`cwd=${d.startDir}\\b`))
    assert.equal(c.rootsAsked.length, 1)
  } finally { await c.close(); rmSync(d.base, { recursive: true, force: true }) }
})

test('没开 AI_BRIDGE_ROOTS，或者已给 AI_JOBS_DIR：照旧直接起服务，不问 roots', { timeout: 60_000 }, async () => {
  const d = dirs()
  const jobs = join(d.base, 'jobs')
  const a = client({ startDir: d.startDir, roots: d.project })
  const b = client({ startDir: d.startDir, roots: d.project, env: { AI_BRIDGE_ROOTS: '1', AI_JOBS_DIR: jobs } })
  try {
    await a.init(); await b.init()
    assert.match(await runOne(a), new RegExp(`cwd=${d.startDir}\\b`))
    assert.match(await runOne(b), new RegExp(`cwd=${d.startDir}\\b`))
    assert.equal(a.rootsAsked.length + b.rootsAsked.length, 0)
    assert.equal(existsSync(join(d.startDir, 'tmp/ai-jobs')), true)
    assert.equal(existsSync(jobs), true)
  } finally { await a.close(); await b.close(); rmSync(d.base, { recursive: true, force: true }) }
})
