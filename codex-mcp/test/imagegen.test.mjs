// Tests for the direct image tool (imagegen.mjs + image-server.mjs). Fake HTTP server only; fake homes under /tmp.
// Run: node --test codex-mcp/test/imagegen.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSse, buildBody, generateOne, readAuth, safeBase } from '../imagegen.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const SERVER = resolve(here, '../image-server.mjs')
const BASE = '/tmp/codexing-test'
const PNG = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64')
const sse = (b64) => `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', item: { type: 'image_generation_call', result: b64, revised_prompt: 'rp' } })}\n\n`

test('parseSse: image, error, empty', () => {
  assert.equal(parseSse(sse(PNG)).b64, PNG)
  assert.equal(parseSse('data: {"type":"error","error":{"code":"server_is_overloaded","message":"x"}}\n').error.code, 'server_is_overloaded')
  assert.equal(parseSse('').b64, '')
})

test('buildBody: forced tool, size, reference image', () => {
  mkdirSync(BASE, { recursive: true })
  const ref = join(BASE, 'ref.png'); writeFileSync(ref, Buffer.from(PNG, 'base64'))
  const b = buildBody({ prompt: 'cat', size: '1024x1536', imagePaths: [ref] })
  assert.deepEqual(b.tool_choice, { type: 'image_generation' })
  assert.equal(b.tools[0].size, '1024x1536')
  assert.equal(b.input[0].content[0].text, 'cat')
  assert.match(b.input[0].content[1].image_url, /^data:image\/png;base64,/)
  assert.equal(buildBody({ prompt: 'x', size: 'auto' }).tools[0].size, undefined)
})

test('generateOne: classifies status codes', async () => {
  const mk = (status, text = '') => async () => ({ status, ok: status < 400, headers: { get: () => '5' }, text: async () => text })
  const auth = { token: 't', accountId: 'a' }
  assert.equal((await generateOne(auth, {}, { fetchImpl: mk(401) })).kind, 'auth')
  assert.equal((await generateOne(auth, {}, { fetchImpl: mk(429) })).kind, 'quota')
  assert.equal((await generateOne(auth, {}, { fetchImpl: mk(503, 'x') })).kind, 'overload')
  assert.equal((await generateOne(auth, {}, { fetchImpl: mk(200, sse(PNG)) })).ok, true)
  assert.equal((await generateOne(auth, {}, { fetchImpl: mk(200, 'data: {"type":"response.failed","response":{"error":{"code":"moderation_blocked","message":"m"}}}\n') })).kind, 'bad')
})

test('readAuth / safeBase', () => {
  assert.equal(readAuth('/nonexistent'), null)
  assert.equal(safeBase('../a b/c.png'), 'c')
})

function rpc(child, id, method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  return new Promise((ok) => {
    const on = (d) => { for (const l of d.toString().split('\n')) { try { const m = JSON.parse(l); if (m.id === id) { child.stdout.off('data', on); ok(m) } } catch {} } }
    child.stdout.on('data', on)
  })
}

test('e2e: account 1 gets 401, account 2 produces 2 PNGs', async () => {
  const dir = join(BASE, 'e2e'); rmSync(dir, { recursive: true, force: true })
  for (const n of ['a1', 'a2']) {
    mkdirSync(join(dir, `.codex-${n}`), { recursive: true })
    writeFileSync(join(dir, `.codex-${n}`, 'auth.json'), JSON.stringify({ tokens: { access_token: `tok-${n}`, account_id: n } }))
  }
  const seen = []
  const srv = createServer((req, res) => {
    seen.push(req.headers.authorization)
    if (req.headers.authorization === 'Bearer tok-a1') { res.writeHead(401).end('no'); return }
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse(PNG))
  })
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok))
  const url = `http://127.0.0.1:${srv.address().port}/r`
  const work = join(dir, 'work'); mkdirSync(work, { recursive: true })
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, HOME: dir, CODEX_ACCOUNTS: 'a1,a2', CODEX_DEFAULT_CWD: work, AI_JOBS_DIR: join(work, 'jobs'), CODEXIMG_URL: url },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  try {
    await rpc(child, 1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } })
    const start = await rpc(child, 2, 'tools/call', { name: 'codeximg_start', arguments: { prompt: 'a cat', n: 2, name: 'cat', outDir: 'out' } })
    const id = /codeximg-\d{8}-\d{6}-[0-9a-f]{6}/.exec(JSON.stringify(start))[0]
    const wait = await rpc(child, 3, 'tools/call', { name: 'codeximg_wait', arguments: { job_id: id, timeoutSec: 30 } })
    const text = wait.result.content[0].text
    assert.ok(!wait.result.isError, text)
    assert.match(text, /cat_01\.png/); assert.match(text, /cat_02\.png/)
    assert.deepEqual(readdirSync(join(work, 'out')).sort(), ['cat_01.png', 'cat_02.png'])
    assert.equal(readFileSync(join(work, 'out/cat_01.png')).subarray(0, 4).toString('hex'), '89504e47')
    assert.equal(seen.filter((s) => s === 'Bearer tok-a1').length, 1)
  } finally { child.kill(); srv.close() }
})
