// Fault-injection preload: NODE_OPTIONS="--import <this file>" FI_RULES='[...]'.
// Patches node:fs / node:child_process functions (and process.kill) and re-syncs the ESM named
// exports, so it works on any version of jobs.mjs without code changes. Only active in *server.mjs
// processes (MCP server or its job workers) and in slot-race.mjs.
// Rule: { name, fn: 'openSync' | ['statSync','readFileSync'] | 'process.kill', match: [substrings
//   all present in the JSON of the arguments], role: 'server'|'worker'|undefined,
//   when: 'before'|'after', nth: fire on the nth matching call (default 1),
//   action: 'kill' | 'sleep' (ms) | 'badcmd' | 'gate' | 'shgate' | 'swallow' }
// Each rule fires once per process ('swallow' every time). 'after' also fires when the call throws.
// Every firing is logged to FI_LOG as "<pid> <role> <action> <fn> #<name> <args>", so a test can
// require that its injection really happened.
// Gates (sync barriers, files in FI_GATES): 'gate' writes <name>.hit and blocks the process until
//   <name>.go exists. 'shgate' (spawn of /bin/sh -c) makes the shell write its pid to <name>.hit
//   and wait for <name>.go before running its script. 'swallow' (process.kill) drops TERM/KILL sent
//   to a process group (negative pid) while <name>.go does not exist.
import { createRequire, syncBuiltinESMExports } from 'node:module'
const require = createRequire(import.meta.url)
const rules = JSON.parse(process.env.FI_RULES || '[]')
const script = process.argv[1] || ''
const role = process.argv.includes('--job-worker') ? 'worker' : 'server'
if (rules.length && /(server|slot-race)\.mjs$/.test(script)) {
  const fs = require('node:fs')
  const cp = require('node:child_process')
  const { join } = require('node:path')
  const gates = process.env.FI_GATES || '/tmp'
  const gateMax = Number(process.env.FI_GATE_MAX_MS) || 60_000
  const fired = new Set()
  const seen = new Map()
  const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  const log = (r, i, a) => {
    if (process.env.FI_LOG) fs.appendFileSync(process.env.FI_LOG, `${process.pid} ${role} ${r.action} ${[].concat(r.fn).join('/')} #${r.name || i} ${JSON.stringify(a).slice(0, 160)}\n`)
  }
  const goFile = (r, i) => join(gates, `${r.name || i}.go`)
  const act = (r, i) => {
    if (r.action === 'kill') process.kill(process.pid, 'SIGKILL')
    if (r.action === 'sleep') sleepSync(r.ms)
    if (r.action === 'gate') {
      fs.writeFileSync(join(gates, `${r.name || i}.hit`), String(process.pid))
      const end = Date.now() + gateMax
      while (!fs.existsSync(goFile(r, i)) && Date.now() < end) sleepSync(20)
    }
  }
  rules.forEach((r, i) => {
    if (r.role && r.role !== role) return
    if (r.fn === 'process.kill') {
      const orig = process.kill.bind(process)
      process.kill = (pid, sig = 'SIGTERM') => {
        if (pid < 0 && ['SIGTERM', 'SIGKILL'].includes(sig) && !fs.existsSync(goFile(r, i))) { log(r, i, [pid, sig]); return true }
        return orig(pid, sig)
      }
      return
    }
    for (const fn of [].concat(r.fn)) {
      const mod = fn in cp ? cp : fs
      const orig = mod[fn]
      mod[fn] = function (...a) {
        let hit = false
        if (!fired.has(i)) {
          const s = JSON.stringify(a, (k, v) => (typeof v === 'object' && v && !Array.isArray(v) && k !== '' ? undefined : v))
          if (r.match.every((m) => s.includes(m))) {
            const n = (seen.get(i) || 0) + 1
            seen.set(i, n)
            hit = n === (r.nth || 1)
          }
          if (hit) { fired.add(i); log(r, i, a) }
        }
        if (hit && r.action === 'badcmd') a[0] = '/nonexistent/fi-badcmd'
        if (hit && r.action === 'shgate' && Array.isArray(a[1]) && a[1][0] === '-c') {
          const hitF = join(gates, `${r.name || i}.hit`)
          a[1] = ['-c', `echo $$ > '${hitF}'; while [ ! -e '${goFile(r, i)}' ]; do sleep 0.05; done; ${a[1][1]}`, ...a[1].slice(2)]
        }
        if (hit && r.when === 'before') act(r, i)
        try { return orig.apply(this, a) } finally { if (hit && r.when !== 'before') act(r, i) }
      }
    }
  })
  syncBuiltinESMExports()
}
