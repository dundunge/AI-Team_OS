// Offline tests for the two agy accounts (sub / key) of the three gemini bridges.
// Uses fake-agy.mjs; never runs the real agy, never reads the real key file
// (GEMINI_API_KEY_FILE points into the temp dir) and never calls Google.
// Run: node --test "AI Team/gemini-mcp/test/"
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(here, '..')
const FAKE_AGY = join(here, 'fake-agy.mjs')
const BASE = join(tmpdir(), `gemini-acct-test-${process.pid}`)
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
chmodSync(FAKE_AGY, 0o755)
after(() => rmSync(BASE, { recursive: true, force: true }))

let caseNo = 0
function setup({ sub = 'ok', key = 'ok', apiKey = 'test-key-1234', extra = {} } = {}) {
  const dir = join(BASE, `case-${++caseNo}`)
  mkdirSync(join(dir, 'jobs'), { recursive: true })
  mkdirSync(join(dir, 'work'), { recursive: true })
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    AI_BRIDGE_PROXY: 'off',
    AGY_CLI_PATH: FAKE_AGY,
    FAKE_AGY_MODE: sub,
    FAKE_AGY_KEY_MODE: key,
    FAKE_AGY_LOG: join(dir, 'agy.log'),
    AI_JOBS_DIR: join(dir, 'jobs'),
    GEMINI_DEFAULT_CWD: join(dir, 'work'),
    AGY_KEY_LEDGER: join(dir, 'ledger.jsonl'),
    AGY_KEY_AUTO: '1',
    GEMINI_API_KEY_FILE: join(dir, 'no-key-file'),
    GOOGLE_API_KEY: 'should-be-dropped',
    ...(apiKey ? { GEMINI_API_KEY: apiKey } : {}),
    ...extra,
  }
  const lines = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [])
  return { dir, env, work: join(dir, 'work'), ledger: () => lines(env.AGY_KEY_LEDGER), calls: () => lines(env.FAKE_AGY_LOG) }
}

function server(entry, env) {
  const child = spawn(process.execPath, [join(ROOT, entry)], { env, stdio: ['pipe', 'pipe', 'pipe'] })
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
    async call(name, args) {
      const m = await rpc('tools/call', { name, arguments: args })
      return { text: m.result?.content?.map((c) => c.text).join('\n') || JSON.stringify(m), isError: !!m.result?.isError }
    },
    close() { child.stdin.end(); child.kill() },
  }
}
async function run(entry, env, tool, args) {
  const s = server(entry, env)
  try { return await s.call(tool, args) } finally { s.close() }
}

// ---------- unit ----------
test('agyDownReason / keyStatus / baseModelOf / keyEnv', async () => {
  const { agyDownReason, keyStatus, baseModelOf, keyEnv } = await import('../api.mjs')
  const quota = { code: 1, stderr: 'error: You have exhausted your quota on this model.', result: { status: 'ERROR', error: 'x' } }
  assert.match(agyDownReason(quota), /exhausted your quota/)
  assert.equal(agyDownReason(quota, { failed: false }), '', 'a finished answer never counts')
  assert.match(agyDownReason({ code: 1, stderr: '', result: { status: 'ERROR', error: 'authentication failed or timed out' } }), /authentication failed/)
  assert.equal(agyDownReason({ code: 1, stderr: 'error: something else broke', result: { status: 'ERROR', error: 'internal error' } }), '')
  assert.deepEqual(keyStatus({ GEMINI_API_KEY: ' k1 ' }), { key: 'k1', source: '环境变量 GEMINI_API_KEY' })
  assert.equal(keyStatus({ GEMINI_BRIDGE_API_KEY: 'k2', GEMINI_API_KEY: 'k1' }).key, 'k2')
  assert.equal(baseModelOf('gemini-4-carbon-high'), 'gemini-4-carbon')
  assert.equal(baseModelOf('gemini-4-hydrogen'), 'gemini-4-hydrogen')
  const e = keyEnv({ GEMINI_BRIDGE_API_KEY: 'k2', GOOGLE_API_KEY: 'g', PATH: '/bin' })
  assert.equal(e.GEMINI_API_KEY, 'k2')
  assert.equal(e.GOOGLE_API_KEY, undefined, 'agy would prefer GOOGLE_API_KEY, so it is dropped')
})

// ---------- review bridge ----------
test('看图 auto：sub 额度用完 → 同一提示词换 key 号重跑、记账；追问回 key 号', async () => {
  const c = setup({ sub: 'quota' })
  writeFileSync(join(c.work, 'a.png'), PNG)
  const r = await run('server.mjs', c.env, 'gemini_run', { task: '这张图对吗？', images: ['a.png'] })
  assert.equal(r.isError, false, r.text)
  assert.match(r.text, /AGY OK key/)
  assert.match(r.text, /account: key \(Gemini API key; sub could not run it: .*exhausted your quota/)
  const calls = c.calls()
  assert.deepEqual(calls.map((x) => x.account), ['sub', 'key'])
  assert.equal(calls[1].settings.modelProvider, 'gemini')
  assert.equal(calls[1].keySet, true)
  assert.equal(calls[1].googleKeySet, false)
  assert.equal(calls[0].settings, null, 'sub runs without --settings, as before')
  const noSettings = (args) => args.filter((x, i) => x !== '--settings' && args[i - 1] !== '--settings')
  assert.deepEqual(noSettings(calls[1].args), calls[0].args, 'same model and flags on both accounts')
  const rows = c.ledger()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].bridge, 'gemini')
  assert.equal(rows[0].model, 'gemini-4-hydrogen-medium')
  // hydrogen $1.5/$7.5 per M: 1000 in, 500 out (thinking 300 is inside output)
  assert.equal(rows[0].usd, 0.00525)
  assert.doesNotMatch(readFileSync(c.env.AGY_KEY_LEDGER, 'utf8'), /test-key-1234/)

  const sid = r.text.match(/sessionId: (conv-key-\d+)/)?.[1]
  assert.ok(sid, r.text)
  const c2 = { ...c, env: { ...c.env, FAKE_AGY_MODE: 'ok' } }
  const r2 = await run('server.mjs', c2.env, 'gemini_run', { task: '再看看', sessionId: sid })
  assert.equal(r2.isError, false, r2.text)
  assert.equal(c.calls().at(-1).account, 'key', 'a key conversation goes back to key even when sub is fine')
  assert.equal(c.calls().length, 3)
})

test('看图：sub 正常不碰 key；其他错误不换号；sub 会话追问撞额度换 key 接着聊', async () => {
  let c = setup()
  let r = await run('server.mjs', c.env, 'gemini_run', { task: 'hi' })
  assert.match(r.text, /AGY OK sub/)
  assert.match(r.text, /account: sub \(subscription\)/)
  assert.deepEqual(c.calls().map((x) => x.account), ['sub'])
  assert.equal(c.ledger().length, 0)
  const sid = r.text.match(/sessionId: (conv-sub-\d+)/)?.[1]
  c.env.FAKE_AGY_MODE = 'quota'
  r = await run('server.mjs', c.env, 'gemini_run', { task: '追问', sessionId: sid })
  assert.equal(r.isError, false, r.text)
  const last = c.calls().slice(-2)
  assert.deepEqual(last.map((x) => x.account), ['sub', 'key'])
  assert.ok(last[1].args.includes(sid), 'key run continues the same conversation')

  c = setup({ sub: 'broken' })
  r = await run('server.mjs', c.env, 'gemini_run', { task: 'hi' })
  assert.equal(r.isError, true)
  assert.deepEqual(c.calls().map((x) => x.account), ['sub'])
})

test('看图：account=sub 不换号；account=key 直接走 key；没 key 时说明原因', async () => {
  let c = setup({ sub: 'quota' })
  let r = await run('server.mjs', c.env, 'gemini_run', { task: 'hi', account: 'sub' })
  assert.equal(r.isError, true)
  assert.deepEqual(c.calls().map((x) => x.account), ['sub'])

  c = setup({ sub: 'quota' })
  r = await run('server.mjs', c.env, 'gemini_run', { task: 'hi', account: 'key', model: 'gemini-4-carbon-high' })
  assert.equal(r.isError, false, r.text)
  assert.deepEqual(c.calls().map((x) => x.account), ['key'])
  assert.equal(c.ledger()[0].usd, 0.014, 'carbon $4/$20 per M')

  c = setup({ sub: 'auth', apiKey: '' })
  r = await run('server.mjs', c.env, 'gemini_run', { task: 'hi' })
  assert.equal(r.isError, true)
  assert.match(r.text, /key was not tried: 没有 Gemini API key/)
  r = await run('server.mjs', c.env, 'gemini_run', { task: 'hi', account: 'key' })
  assert.equal(r.isError, true)
  assert.match(r.text, /account "key" cannot be used/)
  assert.deepEqual(c.calls().map((x) => x.account), ['sub'])
})

test('月预算：到了就不再换 key 号', async () => {
  const c = setup({ sub: 'quota', extra: { AGY_KEY_MONTH_BUDGET_USD: '1' } })
  writeFileSync(c.env.AGY_KEY_LEDGER, `${JSON.stringify({ at: new Date().toISOString(), bridge: 'gemini', usd: 1.2 })}\n`)
  const r = await run('server.mjs', c.env, 'gemini_run', { task: 'hi' })
  assert.equal(r.isError, true)
  assert.match(r.text, /key was not tried: 本月 key 号已花约 \$1\.2，到了月预算 \$1/)
  assert.deepEqual(c.calls().map((x) => x.account), ['sub'])
})

test('防误花钱：没设 AGY_KEY_AUTO 时 auto 即便有 GEMINI_API_KEY 也不换 key 号', async () => {
  const c = setup({ sub: 'quota', extra: { AGY_KEY_AUTO: '' } })
  const r = await run('server.mjs', c.env, 'gemini_run', { task: 'hi' })
  assert.equal(r.isError, true)
  assert.deepEqual(c.calls().map((x) => x.account), ['sub'])
  assert.deepEqual(c.ledger(), [])
})

// ---------- audit bridge ----------
test('审计：sub 额度用完 → key 号带着同样的只读拒绝规则重跑', async () => {
  const c = setup({ sub: 'quota' })
  const proj = join(c.work, 'proj')
  mkdirSync(proj, { recursive: true })
  writeFileSync(join(proj, 'README.md'), '# demo\n')
  writeFileSync(join(proj, 'a.js'), 'const a = 1\n')
  const r = await run('audit-server.mjs', c.env, 'gemaudit_run', { project: proj, task: '找 bug' })
  assert.equal(r.isError, false, r.text)
  assert.match(r.text, /AGY OK key/)
  const [sub, key] = c.calls()
  assert.equal(sub.account, 'sub')
  assert.equal(key.account, 'key')
  assert.deepEqual(key.settings.permissions, sub.settings.permissions, 'deny rules kept')
  assert.equal(key.settings.modelProvider, 'gemini')
  assert.equal(c.ledger()[0].bridge, 'gemaudit')
})

// ---------- image bridge ----------
test('生图：sub 出图额度用完（回合本身算成功）→ key 号重画，图存进项目', async () => {
  const c = setup({ sub: 'img-quota', extra: { FAKE_AGY_DRAW: '1' } })
  const r = await run('image-server.mjs', c.env, 'gemimg_run', { prompt: '一只橙色的猫', name: 'cat' })
  assert.equal(r.isError, false, r.text)
  assert.deepEqual(c.calls().map((x) => x.account), ['sub', 'key'])
  assert.deepEqual(readdirSync(join(c.work, 'tmp/gemini-images')), ['cat_01.png'])
  assert.match(r.text, /account: key .*picture tokens not included/)
})
