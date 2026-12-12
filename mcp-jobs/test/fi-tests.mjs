#!/usr/bin/env node
// Fault-injection acceptance for the P1 fixes (P1-1..8, P2-13) and the
// re-review fixes F2, F3, F4.
// usage: node fi-tests.mjs <before|pref234|after> [case ...]
//   before = the frozen pre-P1-fix copy in /tmp/p1fix-before, pref234 = the frozen copy from just
//   before the F2/F3/F4 fix in /tmp/f234fix-before, after = this checkout.
// Each case reports bug: true when the audited failure shows up. Fake CLIs only, no real model.
// Waits look at status.json `state`, never at reply text. Everything runs under /tmp/p1fix-fi/<impl>/.
// A case whose fault injection did not fire (fi-hook log) counts as ERROR, not as a pass.
// Exit code: 0 all OK, 1 some BUG, 2 some ERROR (or no case ran).
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const impl = process.argv[2]
const FROZEN = { before: '/tmp/p1fix-before', pref234: '/tmp/f234fix-before' }
if (!['before', 'pref234', 'after'].includes(impl)) { console.error('usage: fi-tests.mjs <before|pref234|after> [case ...]'); process.exit(2) }
const only = process.argv.slice(3)
const AI = FROZEN[impl] || resolve(here, '../..')
const BASE = `/tmp/p1fix-fi/${impl}`
const NODE = process.execPath
const FAKE = join(here, 'fake-cli.sh')
const FAKE_MJS = join(here, 'fake-cli.mjs')
rmSync(BASE, { recursive: true, force: true })
mkdirSync(BASE, { recursive: true })
const HOOK = '/tmp/p1fix-fi/fi-hook.mjs' // NODE_OPTIONS cannot take a path with spaces
copyFileSync(join(here, 'fi-hook.mjs'), HOOK)
const TERMINAL = ['done', 'failed', 'cancelled', 'lost']
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
const alive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const mk = (sub) => { const d = join(BASE, sub); mkdirSync(d, { recursive: true }); return d }
const idOf = (text, p) => text?.match(new RegExp(`${p}-\\d{8}-\\d{6}-[0-9a-f]{6}`))?.[0]
const jobs = (root, p) => { try { return readdirSync(root).filter((n) => n.startsWith(`${p}-`)).sort() } catch { return [] } }
const st = (root, id) => readJson(join(root, id, 'status.json')) || {}
const pidsIn = (file, tag) => { try { return readFileSync(file, 'utf8').split('\n').filter((l) => l.startsWith(`${tag} `)).map((l) => Number(l.split(' ')[1])) } catch { return [] } }
const toKill = new Set() // test-owned pids to clean up at the end

function baseEnv(extra = {}) {
  const env = { ...process.env }
  for (const k of Object.keys(env)) if (/^(GROK|GEMINI|CODEX|DSH|AGY)_|^AI_JOBS_|^FI_|^FAKE_|^NODE_OPTIONS$/.test(k)) delete env[k]
  return {
    ...env, GROK_CLI_PATH: FAKE, AGY_CLI_PATH: FAKE, CODEX_CLI_PATH: FAKE, FAKE_NODE: NODE,
    DSH_NODE_PATH: NODE, DSH_CLI_PATH: FAKE_MJS, DSH_ROOT: here, ...extra,
  }
}
// The running case: its fault-injection log, gate dir and the injections it must see fire.
const cur = { name: '', expect: [] }
const fiLog = () => join(BASE, `fi-${cur.name}.log`)
const gateDir = () => join(BASE, `gates-${cur.name}`)
// Rule extras used here only: group (any rule of the group may fire), minHits (default 1).
const withFI = (env, rules) => {
  for (const r of rules) cur.expect.push({ name: r.name, group: r.group || r.name, min: r.minHits || 1 })
  mkdirSync(gateDir(), { recursive: true })
  return { ...env, NODE_OPTIONS: `--import ${HOOK}`, FI_RULES: JSON.stringify(rules), FI_LOG: fiLog(), FI_GATES: gateDir() }
}
const hitLines = (name) => { try { return readFileSync(fiLog(), 'utf8').split('\n').filter((l) => l.includes(` #${name} `)) } catch { return [] } }
// Sync barriers: wait until a gate is reached (returns the pid that reached it), then open it.
async function gateHit(name, ms) {
  const f = join(gateDir(), `${name}.hit`)
  return until(() => { try { return Number(readFileSync(f, 'utf8').trim()) || 0 } catch { return 0 } }, ms)
}
const openGate = (name) => writeFileSync(join(gateDir(), `${name}.go`), '')

async function waitState(root, id, states, ms) {
  const end = Date.now() + ms
  for (;;) {
    const s = st(root, id).state
    if (states.includes(s) || Date.now() >= end) return s
    await sleep(200)
  }
}
async function until(fn, ms) {
  const end = Date.now() + ms
  for (;;) { const v = fn(); if (v || Date.now() >= end) return v; await sleep(200) }
}

class Server {
  constructor(bridge, env, cwd = BASE) {
    this.p = spawn(NODE, [join(AI, `${bridge}-mcp/server.mjs`)], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    this.buf = ''; this.waiters = new Map(); this.next = 1; this.exited = false; this.stderr = ''
    this.p.stdin.on('error', () => {})
    this.p.stderr.on('data', (c) => { this.stderr += c })
    this.p.stdout.on('data', (c) => {
      this.buf += c
      let nl
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        let m; try { m = JSON.parse(this.buf.slice(0, nl)) } catch {}
        this.buf = this.buf.slice(nl + 1)
        if (m?.id !== undefined) { this.waiters.get(m.id)?.(m); this.waiters.delete(m.id) }
      }
    })
    this.p.on('exit', () => { this.exited = true; for (const w of this.waiters.values()) w(null); this.waiters.clear() })
  }
  waitId(id, ms) {
    return new Promise((r) => {
      if (this.exited) return r(null)
      const t = setTimeout(() => { this.waiters.delete(id); r(null) }, ms)
      this.waiters.set(id, (m) => { clearTimeout(t); r(m) })
    })
  }
  rpc(method, params, ms = 60_000) {
    const id = this.next++
    const w = this.waitId(id, ms)
    if (!this.exited) this.p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return w
  }
  init() { return this.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fi', version: '0' } }, 10_000) }
  async call(name, args, ms = 60_000) { const m = await this.rpc('tools/call', { name, arguments: args }, ms); return m?.result?.content?.[0]?.text ?? null }
  close() { try { this.p.stdin.end() } catch {} ; setTimeout(() => { try { this.p.kill('SIGKILL') } catch {} }, 1500).unref() }
}
async function server(bridge, env, cwd) { const s = new Server(bridge, env, cwd); await s.init(); return s }

// ---------- cases ----------

const cases = {
  // Worker re-derives the jobs root from its cwd (the job dir) when no absolute root is configured.
  async 'P1-1'() {
    const cwd = mk('p1-1/cwd'); const root = join(cwd, 'tmp/ai-jobs')
    const s = await server('grok', baseEnv({ FAKE_SLEEP: '5' }), cwd) // no GROK_DEFAULT_CWD, no AI_JOBS_DIR
    const a = idOf(await s.call('grok_start', { task: 'p1-1 a' }), 'grok')
    const b = idOf(await s.call('grok_start', { task: 'p1-1 b' }), 'grok')
    s.close()
    const sa = await waitState(root, a, TERMINAL, 40_000); const sb = await waitState(root, b, TERMINAL, 40_000)
    const A = st(root, a); const B = st(root, b)
    const overlap = Date.parse(A.startedAt) < Date.parse(B.endedAt) && Date.parse(B.startedAt) < Date.parse(A.endedAt)
    const nested = existsSync(join(root, a, 'tmp/ai-jobs/_slots'))
    return { bug: overlap || nested, detail: `grok max 1; states ${sa}/${sb}; ran at the same time=${overlap}; nested _slots inside job dir=${nested}` }
  },

  // Two reclaimers of the same dead slot lock; A pauses right after reading the old holder.
  async 'P1-2'() {
    const dir = mk('p1-2'); const slot = join(dir, '0'); const out = join(dir, 'out.log')
    const deadPid = Number(spawnSync(NODE, ['-e', 'process.stdout.write(String(process.pid))']).stdout)
    writeFileSync(slot, JSON.stringify({ job: 'old', pid: deadPid }))
    const run = (env) => new Promise((r) => spawn(NODE, [join(here, 'slot-race.mjs'), impl, join(AI, 'mcp-jobs/jobs.mjs'), slot, '3000', out], { env, stdio: 'inherit' }).on('exit', r))
    const pa = run(withFI(baseEnv(), [{ name: 'p1-2-pause', fn: 'readFileSync', match: [slot], when: 'after', action: 'sleep', ms: 1500 }]))
    await sleep(500)
    const pb = run(baseEnv())
    await Promise.all([pa, pb])
    const lines = readFileSync(out, 'utf8').trim().split('\n')
    const got = lines.filter((l) => l.endsWith('acquired')).length
    return { bug: got !== 1, detail: `holders of one slot: ${got} (${lines.map((l) => l.split(' ').slice(1).join(' ')).join('; ')})` }
  },

  // Worker dies right after creating its slot lock (old: openSync wx, before writing the pid).
  async 'P1-3'() {
    const root = mk('p1-3'); const env = baseEnv({ AI_JOBS_DIR: root, FAKE_SLEEP: '2' })
    const s1 = await server('grok', withFI(env, [
      { name: 'p1-3-open', group: 'p1-3-crash', fn: 'openSync', match: ['/_slots/grok/', 'wx'], role: 'worker', when: 'after', action: 'kill' },
      { name: 'p1-3-link', group: 'p1-3-crash', fn: 'linkSync', match: ['/_slots/grok/0"'], role: 'worker', when: 'after', action: 'kill' },
    ]))
    const a = idOf(await s1.call('grok_start', { task: 'p1-3 crash' }), 'grok')
    await until(() => st(root, a).workerPid && !alive(st(root, a).workerPid), 10_000)
    const slotRaw = (() => { try { return JSON.stringify(readFileSync(join(root, '_slots/grok/0'), 'utf8')) } catch { return '(none)' } })()
    s1.close()
    const s2 = await server('grok', env)
    const b = idOf(await s2.call('grok_start', { task: 'p1-3 next' }), 'grok')
    const sb = await waitState(root, b, TERMINAL, 25_000)
    s2.close()
    return { bug: sb !== 'done', detail: `slot file after crash: ${slotRaw.slice(0, 90)}; next job after 25 s: ${sb}` }
  },

  // Half-written lock left by older code: an empty slot file, 60 s old.
  async 'P1-3b'() {
    const root = mk('p1-3b'); const env = baseEnv({ AI_JOBS_DIR: root, FAKE_SLEEP: '2' })
    mkdirSync(join(root, '_slots/grok'), { recursive: true })
    const slot = join(root, '_slots/grok/0'); writeFileSync(slot, ''); const t = new Date(Date.now() - 60_000); utimesSync(slot, t, t)
    const s = await server('grok', env)
    const a = idOf(await s.call('grok_start', { task: 'p1-3b' }), 'grok')
    const sa = await waitState(root, a, TERMINAL, 25_000)
    s.close()
    return { bug: sa !== 'done', detail: `empty 60 s old slot file; job after 25 s: ${sa}` }
  },

  // MCP server killed after publishing the job (and its idempotency key) but before spawning the worker.
  async 'P1-4'() {
    const root = mk('p1-4'); const env = baseEnv({ AI_JOBS_DIR: root, FAKE_SLEEP: '1', AI_JOBS_SPAWN_GRACE_MS: '3000' })
    const s1 = await server('grok', withFI(env, [{ name: 'p1-4-kill', fn: 'spawn', match: ['--job-worker'], role: 'server', when: 'before', action: 'kill' }]))
    const r1 = await s1.call('grok_start', { task: 'p1-4 orphan', idempotencyKey: 'p1-4-key' }, 5_000)
    const a = jobs(root, 'grok')[0]
    const s2 = await server('grok', env)
    const b = idOf(await s2.call('grok_start', { task: 'p1-4 next' }), 'grok')
    const sb = await waitState(root, b, TERMINAL, 20_000)
    const retry = idOf(await s2.call('grok_start', { task: 'p1-4 retry', idempotencyKey: 'p1-4-key' }), 'grok')
    await s2.call('grok_result', { job_id: a })
    const sa = st(root, a).state
    if (retry && retry !== a) await waitState(root, retry, TERMINAL, 15_000)
    s2.close()
    return { bug: sb !== 'done' || sa !== 'lost', detail: `server reply ${r1 === null ? 'none (killed)' : 'came'}; orphan job ${sa}; next job after 20 s: ${sb}; retry with same key ${retry === a ? 'reused the orphan' : 'got a new job'}` }
  },

  // spawn of the worker fails (ENOENT): needs an 'error' listener and a failed state.
  async 'P1-4b'() {
    const root = mk('p1-4b'); const env = baseEnv({ AI_JOBS_DIR: root })
    const s = await server('grok', withFI(env, [{ name: 'p1-4b-badcmd', fn: 'spawn', match: ['--job-worker'], role: 'server', action: 'badcmd' }]))
    const text = await s.call('grok_start', { task: 'p1-4b' }, 10_000)
    const a = idOf(text, 'grok') || jobs(root, 'grok')[0]
    await sleep(2_000)
    const sa = st(root, a).state; const up = !s.exited
    s.close()
    return { bug: sa !== 'failed' || !up, detail: `job state ${sa}; MCP server ${up ? 'still up' : 'crashed'}; reply ${text ? 'came' : 'none'}` }
  },

  // Two MCP servers start the same idempotencyKey at the same time (both pause after looking the key up).
  async 'P1-5'() {
    const root = mk('p1-5'); const env = baseEnv({ AI_JOBS_DIR: root, FAKE_SLEEP: '2' })
    const fi = withFI(env, [{ name: 'p1-5-pause', minHits: 2, fn: ['statSync', 'readFileSync'], match: ['/_keys/'], role: 'server', when: 'after', action: 'sleep', ms: 1500 }])
    const [s1, s2] = await Promise.all([server('grok', fi), server('grok', fi)])
    const [t1, t2] = await Promise.all([s1.call('grok_start', { task: 'p1-5', idempotencyKey: 'same' }), s2.call('grok_start', { task: 'p1-5', idempotencyKey: 'same' })])
    const i1 = idOf(t1, 'grok'); const i2 = idOf(t2, 'grok')
    const all = jobs(root, 'grok')
    for (const j of all) await waitState(root, j, TERMINAL, 20_000)
    s1.close(); s2.close()
    return { bug: i1 !== i2 || all.length !== 1, detail: `ids ${i1} / ${i2}; job dirs ${all.length}; ran ${all.filter((j) => st(root, j).startedAt).length}` }
  },

  // Cancel while the CLI has a descendant that ignores TERM and has closed its pipes.
  async 'P1-6'() {
    const root = mk('p1-6'); const pf = join(root, 'pids')
    const s = await server('grok', baseEnv({ AI_JOBS_DIR: root, FAKE_MODE: 'orphan', FAKE_PIDFILE: pf }))
    const a = idOf(await s.call('grok_start', { task: 'p1-6' }), 'grok')
    await until(() => st(root, a).state === 'running' && pidsIn(pf, 'desc').length, 15_000)
    const desc = pidsIn(pf, 'desc')[0]; toKill.add(desc)
    const t0 = Date.now()
    await s.call('grok_cancel', { job_id: a })
    const sa = await waitState(root, a, TERMINAL, 20_000)
    const atCancel = alive(desc); const slotFree = !existsSync(join(root, '_slots/grok/0'))
    await sleep(6_000)
    const later = alive(desc)
    s.close()
    return { bug: atCancel || later, detail: `state ${sa} after ${((Date.now() - 6000 - t0) / 1000).toFixed(1)} s; slot free then=${slotFree}; TERM-ignoring descendant alive when cancelled=${atCancel}, 6 s later=${later}` }
  },

  // DSH: cancel during a model that failed with a RETRYABLE error must not start the next model.
  async 'P1-6b'() {
    const root = mk('p1-6b'); const mark = join(root, 'starts')
    const s = await server('dsh', baseEnv({ AI_JOBS_DIR: root, FAKE_KIND: 'dsh', FAKE_MODE: 'retry429', FAKE_MARK: mark }))
    const a = idOf(await s.call('dsh_start', { task: 'p1-6b', cwd: root }), 'dsh')
    await until(() => existsSync(mark), 15_000)
    await sleep(1_500)
    await s.call('dsh_cancel', { job_id: a })
    const sa = await waitState(root, a, TERMINAL, 20_000)
    await sleep(6_000)
    const n = readFileSync(mark, 'utf8').trim().split('\n').length
    for (const l of readFileSync(mark, 'utf8').trim().split('\n')) toKill.add(Number(l.split(' ')[0]))
    s.close()
    return { bug: n > 1, detail: `state ${sa}; DSH CLI starts after cancel: ${n} (models: ${readFileSync(mark, 'utf8').match(/models\/[\w.-]+/g)?.join(', ')})` }
  },

  // Recorded worker pid now belongs to an unrelated process (pid reuse after reboot).
  async 'P1-7a'() {
    const root = mk('p1-7a')
    const decoy = spawn('/bin/sleep', ['300'], { stdio: 'ignore' }); toKill.add(decoy.pid)
    await sleep(300)
    const id = 'grok-20261024-000000-abcdef'; const dir = join(root, id); mkdirSync(dir)
    const now = new Date().toISOString()
    writeFileSync(join(dir, 'job.json'), JSON.stringify({ id, bridge: 'grok', args: { task: 'x' } }))
    writeFileSync(join(dir, 'status.json'), JSON.stringify({ id, bridge: 'grok', state: 'running', title: 'p1-7a', createdAt: now, startedAt: now, workerPid: decoy.pid, workerStart: 'Thu Jan  1 00:00:00 2026' }))
    const s = await server('grok', baseEnv({ AI_JOBS_DIR: root }))
    await s.call('grok_result', { job_id: id })
    const s1 = st(root, id).state
    const c = await s.call('grok_cancel', { job_id: id })
    await sleep(1_000)
    const decoyAlive = alive(decoy.pid)
    s.close()
    return { bug: s1 !== 'lost' || !decoyAlive, detail: `state ${s1}; cancel said "${c?.split('\n')[0]}"; unrelated process alive after cancel=${decoyAlive}` }
  },

  // Worker killed while its CLI ignores TERM: lost cleanup must escalate to KILL.
  async 'P1-7b'() {
    const root = mk('p1-7b'); const pf = join(root, 'pids')
    const s = await server('grok', baseEnv({ AI_JOBS_DIR: root, FAKE_MODE: 'ignore-term', FAKE_PIDFILE: pf }))
    const a = idOf(await s.call('grok_start', { task: 'p1-7b' }), 'grok')
    await until(() => st(root, a).state === 'running' && pidsIn(pf, 'cli').length, 15_000)
    const cli = pidsIn(pf, 'cli')[0]; toKill.add(cli)
    process.kill(st(root, a).workerPid, 'SIGKILL')
    await sleep(500)
    await s.call('grok_result', { job_id: a }, 30_000)
    const sa = st(root, a).state
    await sleep(1_000)
    const cliAlive = alive(cli)
    s.close()
    return { bug: sa !== 'lost' || cliAlive, detail: `state ${sa}; TERM-ignoring CLI alive after lost cleanup=${cliAlive}` }
  },

  // Worker killed right after spawning the CLI, before it could record the process group.
  async 'P1-7c'() {
    const root = mk('p1-7c'); const pf = join(root, 'pids')
    const env = baseEnv({ AI_JOBS_DIR: root, FAKE_SLEEP: '120', FAKE_PIDFILE: pf })
    const s = await server('grok', withFI(env, [{ name: 'p1-7c-kill', fn: 'spawn', match: ['fake-cli'], role: 'worker', when: 'after', action: 'kill' }]))
    const a = idOf(await s.call('grok_start', { task: 'p1-7c' }), 'grok')
    await until(() => pidsIn(pf, 'cli').length && st(root, a).workerPid && !alive(st(root, a).workerPid), 15_000)
    const cli = pidsIn(pf, 'cli')[0]; toKill.add(cli)
    await sleep(1_000)
    await s.call('grok_result', { job_id: a }, 30_000)
    const sa = st(root, a).state
    await sleep(1_000)
    const cliAlive = alive(cli)
    s.close()
    return { bug: cliAlive, detail: `state ${sa}; CLI alive after lost cleanup=${cliAlive}` }
  },

  // Bridge timeout with a CLI that ignores TERM (grok, codex, gemini), and one whose descendant escapes the group.
  async 'P1-8'() {
    const one = async (bridge, mode) => {
      const root = mk(`p1-8-${bridge}-${mode}`); const pf = join(root, 'pids')
      const s = await server(bridge, baseEnv({ AI_JOBS_DIR: root, FAKE_KIND: bridge, FAKE_MODE: mode, FAKE_PIDFILE: pf }))
      const t0 = Date.now()
      const a = idOf(await s.call(`${bridge}_start`, { task: `p1-8 ${bridge} ${mode}`, timeoutMs: 10_000 }), bridge)
      const limit = (bridge === 'gemini' ? 40 : 10) + 30
      const sa = await waitState(join(root), a, TERMINAL, limit * 1000)
      const secs = ((Date.now() - t0) / 1000).toFixed(0)
      for (const p of [...pidsIn(pf, 'cli'), ...pidsIn(pf, 'desc')]) toKill.add(p)
      const cliAlive = pidsIn(pf, 'cli').some(alive)
      const descAlive = pidsIn(pf, 'desc').some(alive)
      s.close()
      const ok = TERMINAL.includes(sa) && !cliAlive
      return { ok, line: `${bridge}/${mode}: ${sa} after ${secs} s (timeout 10 s${bridge === 'gemini' ? ' + 30 s' : ''}); CLI alive=${cliAlive}${mode === 'escape' ? `; escaped setsid descendant alive=${descAlive}` : ''}` }
    }
    const rs = await Promise.all([one('grok', 'ignore-term'), one('codex', 'ignore-term'), one('gemini', 'ignore-term'), one('grok', 'escape')])
    return { bug: rs.some((r) => !r.ok), detail: rs.map((r) => r.line).join(' | ') }
  },

  // A Chinese character split across two stdin chunks.
  async 'P2-13'() {
    const root = mk('p2-13'); const task = '中文审计：跨块测试'
    const s = await server('grok', baseEnv({ AI_JOBS_DIR: root, FAKE_SLEEP: '1' }))
    const buf = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'grok_start', arguments: { task } } })}\n`)
    const cut = buf.indexOf(Buffer.from('中')) + 1
    const w = s.waitId(99, 10_000)
    s.p.stdin.write(buf.subarray(0, cut)); await sleep(200); s.p.stdin.write(buf.subarray(cut))
    const m = await w
    const a = idOf(m?.result?.content?.[0]?.text, 'grok')
    const got = readJson(join(root, a, 'job.json'))?.args?.task
    await waitState(root, a, TERMINAL, 15_000)
    s.close()
    return { bug: got !== task, detail: `task stored as "${got}"` }
  },

  // F2: server A, starting up, read a key of a deleted job and pauses; B takes that key over for a
  // new job; A's startup cleanup must not then delete B's key (a same-key start would run twice).
  async 'F2'() {
    const root = mk('f2'); const env = baseEnv({ AI_JOBS_DIR: root, FAKE_SLEEP: '2' })
    const key = 'f2-key'
    mkdirSync(join(root, '_keys'), { recursive: true })
    const keyPath = join(root, '_keys', `grok-${createHash('sha256').update(key).digest('hex').slice(0, 24)}.json`)
    writeFileSync(keyPath, JSON.stringify({ job: 'grok-20261001-000000-dead00', key, token: 'f2-old' }))
    const a = new Server('grok', withFI(env, [{ name: 'f2-a-read', fn: 'readFileSync', match: ['/_keys/'], role: 'server', when: 'after', action: 'gate' }]))
    if (!await gateHit('f2-a-read', 15_000)) { a.close(); return { bug: null, detail: 'server A never reached its startup key cleanup' } }
    const b = await server('grok', env)
    const jb = idOf(await b.call('grok_start', { task: 'f2 b', idempotencyKey: key }), 'grok')
    const keyAfterB = readJson(keyPath)?.job
    openGate('f2-a-read')
    await a.init()
    const keyAfterA = readJson(keyPath)?.job
    const jc = idOf(await a.call('grok_start', { task: 'f2 again', idempotencyKey: key }), 'grok')
    for (const j of jobs(root, 'grok')) await waitState(root, j, TERMINAL, 20_000)
    a.close(); b.close()
    if (!jb || keyAfterB !== jb) return { bug: null, detail: `precondition: B's start did not take the key (job ${jb}, key -> ${keyAfterB})` }
    const ran = jobs(root, 'grok').filter((j) => st(root, j).startedAt).length
    return { bug: jc !== jb || ran !== 1, detail: `key after A's cleanup -> ${keyAfterA === jb ? "B's job" : keyAfterA || '(deleted)'}; same-key start again ${jc === jb ? "returned B's job" : 'started a new job'}; jobs run ${ran}` }
  },

  // F3: cancel while the CLI wrapper is spawned but has not recorded its process group yet (the
  // wrapper is held at a gate before its first command). The CLI must never run afterwards.
  async 'F3'() {
    const root = mk('f3'); const pf = join(root, 'pids')
    const s = await server('grok', withFI(baseEnv({ AI_JOBS_DIR: root, FAKE_SLEEP: '120', FAKE_PIDFILE: pf }), [
      { name: 'f3-wrapper', fn: 'spawn', match: ['fake-cli'], role: 'worker', action: 'shgate' },
    ]))
    const a = idOf(await s.call('grok_start', { task: 'f3' }), 'grok')
    const sh = await gateHit('f3-wrapper', 15_000)
    if (!sh) { s.close(); return { bug: null, detail: 'the CLI wrapper never reached its gate' } }
    if (existsSync(join(root, a, 'cli-groups'))) { openGate('f3-wrapper'); s.close(); return { bug: null, detail: 'precondition: group already recorded before cancel' } }
    await s.call('grok_cancel', { job_id: a })
    const sa = await waitState(root, a, TERMINAL, 20_000)
    const slotFree = !existsSync(join(root, '_slots/grok/0'))
    const shAlive = alive(sh)
    openGate('f3-wrapper')
    // Either the wrapper goes on and runs the CLI (which first writes "cli <pid>"), or it is gone.
    await until(() => pidsIn(pf, 'cli').length || !alive(sh), 10_000)
    const cli = pidsIn(pf, 'cli')[0]
    if (cli) toKill.add(cli)
    s.close()
    return { bug: !!cli || sa !== 'cancelled' || shAlive, detail: `state ${sa}; slot free=${slotFree}; unrecorded wrapper alive when cancelled=${shAlive}; CLI ran after cancel=${!!cli}` }
  },

  // F3b: cancel while the CLI group survives KILL (the worker's TERM/KILL to groups are swallowed
  // until the gate opens). The job must not be cancelled, nor its slot freed, while the group lives.
  async 'F3b'() {
    const root = mk('f3b'); const pf = join(root, 'pids'); const slot = join(root, '_slots/grok/0')
    const s = await server('grok', withFI(baseEnv({ AI_JOBS_DIR: root, FAKE_SLEEP: '120', FAKE_PIDFILE: pf }), [
      { name: 'f3b-unkillable', fn: 'process.kill', role: 'worker', action: 'swallow' },
    ]))
    const a = idOf(await s.call('grok_start', { task: 'f3b' }), 'grok')
    await until(() => st(root, a).state === 'running' && pidsIn(pf, 'cli').length && existsSync(join(root, a, 'cli-groups')), 15_000)
    const cli = pidsIn(pf, 'cli')[0]
    if (!cli) { s.close(); return { bug: null, detail: 'the fake CLI never started' } }
    toKill.add(cli)
    await s.call('grok_cancel', { job_id: a })
    const kills = () => hitLines('f3b-unkillable').filter((l) => l.includes('SIGKILL')).length
    // Old code gives up after one TERM/KILL round; the fix keeps killing. Stop at whichever shows first.
    await until(() => TERMINAL.includes(st(root, a).state) || kills() >= 2, 30_000)
    const s1 = st(root, a).state; const held = existsSync(slot); const alive1 = alive(cli)
    openGate('f3b-unkillable')
    const s2 = await waitState(root, a, TERMINAL, 20_000)
    await until(() => !alive(cli), 5_000)
    const alive2 = alive(cli); const free2 = !existsSync(slot)
    s.close()
    const early = TERMINAL.includes(s1) && alive1
    return { bug: early || s2 !== 'cancelled' || alive2 || !free2, detail: `while KILL fails: state ${s1}, slot held=${held}, CLI alive=${alive1}, KILLs sent ${kills()}; after KILL works: state ${s2}, CLI alive=${alive2}, slot free=${free2}` }
  },

  // F4: a worker that comes up after the spawn grace period (its server died before recording the
  // pid) must not be overwritten as lost by a reader that judged it dead a moment earlier.
  async 'F4'() {
    const root = mk('f4'); const env = baseEnv({ AI_JOBS_DIR: root, FAKE_SLEEP: '4', AI_JOBS_SPAWN_GRACE_MS: '2000' })
    const s1 = await server('grok', withFI(env, [
      { name: 'f4-server-dies', fn: 'writeFileSync', match: ['worker.pid'], role: 'server', when: 'before', action: 'kill' },
      { name: 'f4-worker-slow', fn: 'readFileSync', match: ['job.json'], role: 'worker', when: 'before', action: 'gate' },
    ]))
    await s1.call('grok_start', { task: 'f4' }, 5_000)
    const a = jobs(root, 'grok')[0]
    const wpid = await gateHit('f4-worker-slow', 10_000)
    if (!a || !wpid) return { bug: null, detail: 'the worker never reached its start gate' }
    await until(() => Date.now() - Date.parse(st(root, a).createdAt) > 2_500, 5_000)
    // Reader: its 1st status.json read is the startup cleanup, the 2nd is readStatus; pause after that one.
    const s2 = await server('grok', withFI(env, [
      { name: 'f4-reader-pause', fn: 'readFileSync', match: [`${a}/status.json`], role: 'server', when: 'after', nth: 2, action: 'gate' },
    ]))
    const pr = s2.call('grok_result', { job_id: a }, 60_000)
    if (!await gateHit('f4-reader-pause', 10_000)) { openGate('f4-worker-slow'); s2.close(); return { bug: null, detail: 'the reader never paused' } }
    const pre = st(root, a)
    if (pre.state !== 'queued' || pre.workerPid) { openGate('f4-worker-slow'); openGate('f4-reader-pause'); s2.close(); return { bug: null, detail: `precondition: reader saw ${pre.state}, workerPid ${pre.workerPid}` } }
    openGate('f4-worker-slow')
    await until(() => st(root, a).state === 'running' && st(root, a).workerPid, 15_000)
    const mid = st(root, a).state
    openGate('f4-reader-pause')
    await pr
    const after = st(root, a); const workerAlive = alive(wpid)
    await until(() => !alive(wpid), 30_000)
    const fin = st(root, a).state
    s2.close()
    return { bug: after.state === 'lost' || fin !== 'done', detail: `worker published ${mid} while the reader paused; reader then left ${after.state} (worker alive=${workerAlive}); final state ${fin}` }
  },
}

// ---------- run ----------

const results = []
for (const [name, fn] of Object.entries(cases)) {
  if (only.length && !only.includes(name)) continue
  const t = Date.now()
  cur.name = name; cur.expect = []
  let r
  try { r = await fn() } catch (e) { r = { bug: null, detail: `test error: ${e?.stack || e}` } }
  // Release any gate still closed, then require every injection of the case to have fired.
  try { for (const f of readdirSync(gateDir())) if (f.endsWith('.hit')) writeFileSync(join(gateDir(), f.replace(/\.hit$/, '.go')), '') } catch {}
  const groups = new Map()
  for (const e of cur.expect) { const g = groups.get(e.group) || { names: new Set(), min: 0 }; g.names.add(e.name); g.min = Math.max(g.min, e.min); groups.set(e.group, g) }
  const missed = [...groups].filter(([, g]) => [...g.names].reduce((n, x) => n + hitLines(x).length, 0) < g.min).map(([k, g]) => `${k} (needs ${g.min})`)
  if (missed.length && r.bug !== null) r = { ...r, bug: null, detail: `${r.detail} | injection did not fire: ${missed.join(', ')}` }
  r = { case: name, impl, ...r, secs: Math.round((Date.now() - t) / 1000) }
  results.push(r)
  const line = `${name.padEnd(6)} ${r.bug === null ? 'ERROR' : r.bug ? 'BUG  ' : 'OK   '} (${r.secs} s) ${r.detail}`
  console.log(line)
  appendFileSync(join(BASE, 'results.txt'), `${line}\n`)
}
writeFileSync(join(BASE, 'results.json'), JSON.stringify(results, null, 2))

// Clean up only processes this run started: fake CLIs/descendants and test workers under BASE.
for (const sub of readdirSync(BASE, { recursive: true })) {
  if (!String(sub).endsWith('status.json')) continue
  const s = readJson(join(BASE, sub))
  if (s?.workerPid && alive(s.workerPid) && !TERMINAL.includes(s.state)) toKill.add(s.workerPid)
  const groups = readFileSync(join(BASE, dirname(sub), 'cli-groups'), { encoding: 'utf8', flag: 'a+' }).split('\n').map((l) => Number(l.split(' ')[0])).filter(Boolean)
  for (const g of [...groups, ...(s?.childGroups || [])]) { try { process.kill(-g, 'SIGKILL') } catch {} }
}
for (const p of toKill) { try { process.kill(p, 'SIGKILL') } catch {} }
const count = (v) => results.filter((r) => r.bug === v).length
console.log(`summary (${impl}): ${count(false)} OK, ${count(true)} BUG, ${count(null)} ERROR`)
process.exit(!results.length || count(null) ? 2 : count(true) ? 1 : 0)
