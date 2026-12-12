// Tests for the relay image bridge (IM1: relay-images.mjs + image-relay-server.mjs). Fake fetch only; files under /tmp.
// Run: node --test codex-mcp/test/relay.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildRequest, generateRelay, classify, pickModel, relayConfig, scrubKey } from '../relay-images.mjs'
import { executeRelay } from '../image-relay-server.mjs'

const BASE = '/tmp/codeximg-relay-test'
const PNG = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64')
const KEY = 'sk-TESTKEY1234567890abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH'
const CFG = { url: 'https://relay.example/v1', model: 'gpt-image-2', key: KEY }
const res = (status, body) => ({ status, ok: status < 400, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) })
const ok = (n = 1) => res(200, { data: Array.from({ length: n }, () => ({ b64_json: PNG })), usage: { input_tokens: 7, output_tokens: 9 } })

function setup() {
  rmSync(BASE, { recursive: true, force: true }); mkdirSync(BASE, { recursive: true })
  const ref = join(BASE, 'style_ref.png'); writeFileSync(ref, Buffer.from(PNG, 'base64'))
  const ref2 = join(BASE, 'part.jpg'); writeFileSync(ref2, Buffer.from('ffd8ff', 'hex'))
  const keyFile = join(BASE, 'key2'); writeFileSync(keyFile, KEY + '\n')
  return { ref, ref2, keyFile }
}

test('edits: multipart with model, unchanged prompt, one image[] per reference, n, size', async () => {
  const { ref, ref2 } = setup()
  const prompt = '  A 2x2 sheet.\nKeep  spacing exactly. '
  let seen
  const r = await generateRelay({ prompt, n: 2, size: '1024x1024', imagePaths: [ref, ref2] }, CFG, { fetchImpl: async (url, init) => { seen = { url, init }; return ok(2) } })
  assert.equal(r.ok, true); assert.equal(r.b64s.length, 2)
  assert.equal(seen.url, 'https://relay.example/v1/images/edits')
  assert.equal(seen.init.method, 'POST')
  const f = seen.init.body
  assert.ok(f instanceof FormData)
  assert.equal(f.get('model'), 'gpt-image-2')
  assert.equal(f.get('prompt'), prompt)
  const imgs = f.getAll('image[]')
  assert.equal(imgs.length, 2)
  assert.equal(imgs[0].name, 'style_ref.png'); assert.equal(imgs[0].type, 'image/png')
  assert.equal(imgs[1].type, 'image/jpeg')
  assert.deepEqual(Buffer.from(await imgs[0].arrayBuffer()), readFileSync(ref))
  assert.equal(f.get('n'), '2'); assert.equal(f.get('size'), '1024x1024')
  assert.equal(f.get('quality'), null); assert.equal(f.get('background'), null)
  assert.equal(seen.init.headers.Authorization, `Bearer ${KEY}`)
})

test('generations: JSON body without references; quality/background only when given', async () => {
  let seen
  await generateRelay({ prompt: 'cat', n: 1, size: '1536x1024', quality: 'high', background: 'opaque' }, CFG, { fetchImpl: async (url, init) => { seen = { url, init }; return ok() } })
  assert.equal(seen.url, 'https://relay.example/v1/images/generations')
  assert.equal(seen.init.headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(seen.init.body), { model: 'gpt-image-2', prompt: 'cat', n: 1, size: '1536x1024', quality: 'high', background: 'opaque' })
  const b = buildRequest({ prompt: 'x', n: 3, size: 'auto' }, CFG)
  assert.deepEqual(JSON.parse(b.init.body), { model: 'gpt-image-2', prompt: 'x', n: 3, size: 'auto' })
})

test('errors: 401/403 auth, 429 quota, 503 + no accounts + timeout overload, 400/404 bad', async () => {
  const kind = async (status, body = 'x') => (await generateRelay({ prompt: 'p', n: 1 }, CFG, { fetchImpl: async () => res(status, body) })).kind
  assert.equal(await kind(401), 'auth')
  assert.equal(await kind(403), 'auth')
  assert.equal(await kind(429), 'quota')
  assert.equal(await kind(503, { error: { message: 'No available compatible accounts', type: 'api_error' } }), 'overload')
  assert.equal(await kind(200, { error: { message: 'No available compatible accounts' } }), 'overload')
  assert.equal(await kind(400), 'bad')
  assert.equal(await kind(404), 'bad')
  assert.equal(classify(502), 'overload')
  const hang = (url, init) => new Promise((_, no) => init.signal.addEventListener('abort', () => no(Object.assign(new Error('aborted'), { name: 'AbortError' }))))
  const t = await generateRelay({ prompt: 'p', n: 1 }, CFG, { fetchImpl: hang, timeoutMs: 30 })
  assert.equal(t.kind, 'overload'); assert.equal(t.message, 'timeout')
})

test('model: caller gpt-image-* wins, anything else uses the relay default', () => {
  assert.equal(pickModel('gpt-image-2.5-flare', 'gpt-image-2'), 'gpt-image-2.5-flare')
  assert.equal(pickModel('gpt-6.1-terra', 'gpt-image-2'), 'gpt-image-2')
  assert.equal(pickModel(undefined, 'gpt-image-2'), 'gpt-image-2')
  const c = relayConfig({})
  assert.equal(c.url, ''); assert.equal(c.keyFile, ''); assert.equal(c.model, 'gpt-image-2') // no default relay or key file
  assert.equal(relayConfig({ CODEXIMG_RELAY_URL: 'http://x/v1/', CODEXIMG_RELAY_MODEL: 'gpt-image-1' }).url, 'http://x/v1')
})

test('executeRelay: same result format as codeximg, files <name>_01.png..., backend relay', async () => {
  const { ref, keyFile } = setup()
  const env = { CODEXIMG_RELAY_KEY_FILE: keyFile, CODEXIMG_RELAY_URL: 'https://relay.example/v1' }
  const outDir = join(BASE, 'out')
  const r = await executeRelay({ prompt: 'brass gear', n: 2, size: '1024x1024', imagePaths: [ref], outDir, name: 'p4_04_gear' }, { env, fetchImpl: async () => ok(2), isCancelled: () => false, note: () => {} })
  assert.equal(r.isError, false)
  assert.ok(existsSync(join(outDir, 'p4_04_gear_01.png')) && existsSync(join(outDir, 'p4_04_gear_02.png')))
  assert.match(r.text, /^## Generated images \(2\)\n/)
  assert.match(r.text, /## Prompt as the image tool saw it \(中转原样\)\n1\. brass gear\n2\. brass gear/)
  assert.match(r.text, /\n\[codeximg\] backend: relay; model: gpt-image-2; size: 1024x1024$/)
})

test('key never appears in any output (errors echoing it, thrown errors, success)', async () => {
  const { ref, keyFile } = setup()
  const env = { CODEXIMG_RELAY_KEY_FILE: keyFile, CODEXIMG_RELAY_URL: 'https://relay.example/v1' }
  const opts = (fetchImpl) => ({ env, fetchImpl, isCancelled: () => false, note: () => {} })
  const a = { prompt: 'p', n: 1, size: 'auto', imagePaths: [ref], outDir: join(BASE, 'o2'), name: 'k' }
  const echo = async (url, init) => res(401, `bad token ${init.headers.Authorization} key=${KEY.slice(3)} full=${KEY}`)
  const thrower = async () => { throw new Error(`connect failed for ${KEY}`) }
  const outs = [
    (await executeRelay(a, opts(echo))).text,
    (await executeRelay(a, opts(thrower))).text,
    (await executeRelay(a, opts(async () => ok()))).text,
    (await executeRelay(a, opts(async () => res(503, KEY)))).text,
    (await generateRelay(a, CFG, { fetchImpl: echo })).message,
    scrubKey(`x ${KEY} y`, null),
  ]
  for (const t of outs) {
    assert.ok(!t.includes(KEY), t)
    assert.ok(!t.includes(KEY.slice(3, 40)), t)
  }
  assert.match(outs[0], /Relay request failed \(auth\)/)
  const missing = await executeRelay(a, { ...opts(async () => ok()), env: { CODEXIMG_RELAY_KEY_FILE: join(BASE, 'nope'), CODEXIMG_RELAY_URL: 'https://relay.example/v1' } })
  assert.equal(missing.isError, true)
})

test('relay URL / key file not configured: refuses before any fetch', async () => {
  const keyFile = join(BASE, 'key-unset'); writeFileSync(keyFile, KEY + '\n')
  let called = 0
  const fetchImpl = async () => { called++; return res(200, '{}') }
  const a = { prompt: 'p', n: 1, size: 'auto', imagePaths: [], outDir: join(BASE, 'o3'), name: 'u' }
  const noUrl = await executeRelay(a, { env: { CODEXIMG_RELAY_KEY_FILE: keyFile }, fetchImpl, isCancelled: () => false, note: () => {} })
  assert.equal(noUrl.isError, true); assert.match(noUrl.text, /CODEXIMG_RELAY_URL/)
  const noKey = await executeRelay(a, { env: { CODEXIMG_RELAY_URL: 'https://relay.example/v1' }, fetchImpl, isCancelled: () => false, note: () => {} })
  assert.equal(noKey.isError, true); assert.match(noKey.text, /CODEXIMG_RELAY_KEY_FILE/)
  assert.equal(called, 0)
})

test('server starts over stdio as codeximgr (path with a space) and lists its tools', async () => {
  const { spawn } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const server = fileURLToPath(new URL('../image-relay-server.mjs', import.meta.url))
  const child = spawn(process.execPath, [server], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, AI_JOBS_DIR: join(BASE, 'jobs') } })
  const out = await new Promise((done, fail) => {
    let buf = ''
    const t = setTimeout(() => fail(new Error(`no reply: ${buf}`)), 5000)
    child.stdout.on('data', (c) => { buf += c; if (buf.split('\n').length > 2) { clearTimeout(t); done(buf) } })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`)
  })
  child.stdin.end(); child.kill()
  const names = JSON.parse(out.split('\n')[1]).result.tools.map((x) => x.name)
  assert.deepEqual(names.sort(), ['codeximgr_cancel', 'codeximgr_result', 'codeximgr_run', 'codeximgr_start', 'codeximgr_wait'])
  assert.match(JSON.parse(out.split('\n')[0]).result.serverInfo.name, /codex-image-relay/)
})
