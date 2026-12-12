/**
 * Background-job layer shared by the stdio MCP bridges in ../*-mcp.
 *
 * Why: a tool call that blocks for 15+ minutes can be dropped by the MCP
 * client ("Tool result missing due to internal error", 2026-10-24), and the
 * result is lost with it. Here every call becomes a job:
 *
 *   <p>_start   -> returns a job_id at once
 *   <p>_wait    -> blocks at most ~4 min, returns the result or "still running" + progress
 *   <p>_result  -> result of a finished job (no job_id: recent jobs)
 *   <p>_cancel  -> stops a queued or running job
 *   <p>_run     -> start + one wait; short tasks finish inside it, long ones return a job_id
 *
 * Each job runs in its own detached worker process (this same server.mjs with
 * `--job-worker <dir>`), stdout/stderr going to files, so it survives the MCP
 * server exiting or restarting. State lives on disk in <jobsRoot>/<job_id>/:
 *   job.json (normalized args), status.json, stdout.log, stderr.log,
 *   worker.log, worker.pid, worker.json, worker-gate, cli-groups, result.json, final.md
 *
 * Concurrency: slot lock files in <jobsRoot>/_slots/<bridge>/; queued workers
 * take a slot oldest-first. Idempotency: <jobsRoot>/_keys/ maps a caller key to
 * a job, so a retried start returns the same job instead of opening a new one.
 * Both are "lock files": created whole with link() (never half-written), owned
 * by a random token, and only removed by their owner or, once the owner is
 * dead, by the single process that wins the reclaim claim for that token.
 *
 * Process identity is pid + start time (`ps -o lstart`), so a reused pid is not
 * mistaken for a live worker or CLI.
 *
 * Design ideas (no code copied) from benzkittisak/claude-codex-mcp (start /
 * wait / await-any, serial queue, persisted jobs), Rakeen70210/peer-agents-mcp
 * (background jobs polled by id) and maikunari/grok-mcp (background mode plus
 * a result tool).
 */

import {
  appendFileSync, closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_PROTOCOL_VERSION = '2024-11-05'
const WAIT_DEFAULT_SEC = 240
const WAIT_MAX_SEC = 280
const RUN_WAIT_SEC = 240
const PROGRESS_EVERY_MS = 15_000
const QUEUE_POLL_MS = 2_000
const KEEP_DAYS = 14
const TERMINAL = new Set(['done', 'failed', 'cancelled', 'lost'])
const RESTARTABLE = new Set(['failed', 'cancelled', 'lost'])
// A job published without a worker pid (the MCP server died before spawning it) is lost after this.
const SPAWN_GRACE_MS = Number(process.env.AI_JOBS_SPAWN_GRACE_MS) || 30_000
// Lock files are written whole, so an unreadable one older than this is debris from older code.
const HALF_LOCK_MS = 10_000
// Stopping a process group: TERM, wait up to STOP_TERM_MS for it to empty, then KILL and wait STOP_KILL_MS.
const STOP_TERM_MS = 4_000
const STOP_KILL_MS = 3_000
// A lost job keeps being checked for leftover CLI groups this long (groups can be recorded late).
const LOST_RECHECK_MS = 10 * 60_000
const GROUPS_FILE = 'cli-groups'
// Created once per job, atomically, by whichever comes first: the worker starting up, or a reader
// giving up on a worker that has not shown itself within SPAWN_GRACE_MS. The loser backs off.
const START_GATE = 'worker-gate'
// A cancelled worker whose CLI groups survive KILL keeps its slot and KILLs again this often.
const CANCEL_RETRY_MS = 2_000
// Records "<pgid> <start time>" before exec'ing the CLI, so the group is on disk before the CLI runs.
const GROUP_WRAPPER = String.raw`printf '%s %s\n' "$$" "$(LC_ALL=C /bin/ps -o lstart= -p $$ 2>/dev/null)" >> "$0"; exec "$@"`

// ---------- small file helpers ----------

function readJson(path, fallback = null) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return fallback }
}

function writeJsonAtomic(path, value) {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(tmp, path)
}

function fileSize(path) {
  try { return statSync(path).size } catch { return 0 }
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function fmtSec(ms) {
  const s = Math.round(ms / 1000)
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`
}

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// ---------- process identity ----------

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

/** Start time of a process as `ps` prints it, '' if unknown. */
function procStart(pid) {
  try {
    return execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch { return '' }
}

let ownStart
const myStart = () => (ownStart ??= procStart(process.pid))

/** Is `pid` still the process recorded with start time `start`? (No start: older records, pid only.) */
function sameProcess(pid, start) {
  if (!pidAlive(pid)) return false
  if (!start) return true
  const now = procStart(pid)
  return now ? now === start : pidAlive(pid)
}

/**
 * Does process group `pgid` (recorded with its leader's start time) still exist and belong to us?
 * A group id is not reused while the group has members; if the leader pid is alive with another
 * start time, our group is gone and the pid was reused.
 */
function groupAlive(pgid, start) {
  if (!groupExists(pgid)) return false
  if (start && pidAlive(pgid)) {
    const now = procStart(pgid)
    if (now && now !== start) return false
  }
  return true
}

function groupExists(pgid) {
  try { process.kill(-pgid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

/** CLI process groups of a job: cli-groups lines plus childGroups from status files of older code. */
function readGroups(dir, st) {
  const out = new Map()
  for (const g of st?.childGroups || []) if (Number.isInteger(g)) out.set(g, '')
  let raw = ''
  try { raw = readFileSync(join(dir, GROUPS_FILE), 'utf8') } catch {}
  for (const line of raw.split('\n')) {
    const m = /^(\d+)\s*(.*)$/.exec(line.trim())
    if (m) out.set(Number(m[1]), m[2].trim())
  }
  return [...out].map(([pgid, start]) => ({ pgid, start }))
}

// TERM the live groups, wait for them to empty, KILL what is left, wait again. Yields sleep
// lengths so the same steps run blocking (readers) or async (the worker, which must keep
// reaping its own children). Returns the pgids still alive at the end.
function* stopSteps(groups, termMs, killMs) {
  let live = groups.filter((g) => groupAlive(g.pgid, g.start)).map((g) => g.pgid)
  for (const [sig, ms] of [['SIGTERM', termMs], ['SIGKILL', killMs]]) {
    if (!live.length) return []
    for (const g of live) { try { process.kill(-g, sig) } catch {} }
    const end = Date.now() + ms
    for (;;) {
      live = live.filter(groupExists)
      if (!live.length || Date.now() >= end) break
      yield 100
    }
  }
  return live
}

function stopGroupsSync(groups, termMs = STOP_TERM_MS, killMs = STOP_KILL_MS) {
  const it = stopSteps(groups, termMs, killMs)
  for (let r = it.next(); ; r = it.next()) { if (r.done) return r.value; sleepSync(r.value) }
}

async function stopGroups(groups, termMs = STOP_TERM_MS, killMs = STOP_KILL_MS) {
  const it = stopSteps(groups, termMs, killMs)
  for (let r = it.next(); ; r = it.next()) { if (r.done) return r.value; await new Promise((ok) => setTimeout(ok, r.value)) }
}

// ---------- lock files (slots, idempotency keys) ----------

const newToken = () => `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`

function lockInfo(path) {
  let st, raw
  try { st = statSync(path); raw = readFileSync(path, 'utf8') } catch { return null }
  let o = null
  try { o = JSON.parse(raw) } catch {}
  if (!o || typeof o !== 'object') o = null
  return { o, token: typeof o?.token === 'string' ? o.token : `raw-${st.ino}-${st.mtimeMs}-${raw.length}`, mtimeMs: st.mtimeMs }
}

/** Create `path` with its full content in one step; false if it already exists. */
function createLock(path, value) {
  const tmp = `${path}.${process.pid}.${randomBytes(3).toString('hex')}.new`
  writeFileSync(tmp, JSON.stringify(value))
  try { linkSync(tmp, path); return true } catch (e) { if (e.code === 'EEXIST') return false; throw e } finally { try { unlinkSync(tmp) } catch {} }
}

/** Remove our own lock; never someone else's. */
function releaseLock(path, token) {
  if (lockInfo(path)?.token === token) { try { unlinkSync(path) } catch {} }
}

/** Slot and claim locks hold { pid, start }: dead when that process is gone (or the file is old debris). */
function ownerDead(info) {
  if (!Number.isInteger(info.o?.pid)) return Date.now() - info.mtimeMs > HALF_LOCK_MS
  return !sameProcess(info.o.pid, info.o.start)
}

/**
 * Remove a lock that isDead(info) judges abandoned. Only the process that creates the claim file
 * for this exact token may unlink it, and it re-reads first: a lock that someone already replaced
 * has another token and stays.
 */
function removeDeadLock(path, isDead) {
  const info = lockInfo(path)
  if (!info || !isDead(info)) return false
  const claim = `${path}.reclaim-${createHash('sha256').update(info.token).digest('hex').slice(0, 16)}`
  if (!createLock(claim, { pid: process.pid, start: myStart(), token: newToken() })) {
    // Someone else is reclaiming, or died while doing it; then its claim is dead too.
    const c = lockInfo(claim)
    if (c && ownerDead(c)) releaseLock(claim, c.token)
    return false
  }
  try {
    const again = lockInfo(path)
    if (again?.token !== info.token) return false
    try { unlinkSync(path) } catch {}
    return true
  } finally { try { unlinkSync(claim) } catch {} }
}

// ---------- worker side: tracked spawn ----------

// One job per worker process, so a module-level context is enough.
let workerCtx = null

/**
 * Drop-in for child_process.spawn inside a bridge's execute(): runs the CLI in
 * its own process group (recorded on disk before the CLI starts), tees its
 * stdout/stderr (decoded as UTF-8) to the job's log files, counts output lines
 * for progress, and lets cancel kill it. Outside a worker it is plain spawn.
 */
export function spawnLogged(cmd, args, opts) {
  if (!workerCtx) return spawn(cmd, args, opts)
  const ctx = workerCtx
  if (ctx.cancelled) throw new Error('job was cancelled')
  const child = spawn('/bin/sh', ['-c', GROUP_WRAPPER, join(ctx.dir, GROUPS_FILE), cmd, ...args], { ...opts, detached: true })
  // Its group id is its pid from this moment on, before the wrapper gets to record it: cancel uses this.
  if (child.pid) { ctx.children.add(child); child.once('exit', () => ctx.children.delete(child)) }
  const killOne = child.kill.bind(child)
  child.kill = (sig = 'SIGTERM') => {
    try { process.kill(-child.pid, sig); return true } catch { return killOne(sig) }
  }
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', (c) => {
    appendFileSync(join(ctx.dir, 'stdout.log'), c)
    ctx.lines += c.split('\n').length - 1
    ctx.lastActivity = Date.now()
    if (ctx.describe) {
      for (const line of c.split('\n')) {
        const note = line.trim() ? ctx.describe(line) : ''
        if (note) ctx.note = note.slice(0, 200)
      }
    }
  })
  child.stderr?.on('data', (c) => { appendFileSync(join(ctx.dir, 'stderr.log'), c); ctx.lastActivity = Date.now() })
  return child
}

/**
 * Hard stop for a bridge's own timeout: TERM the child's process group, KILL it
 * `graceMs` later, and if 'close' still has not come `giveUpMs` after that (a
 * process that left the group keeps the pipe open), destroy the pipes and call
 * onGiveUp so the bridge can return anyway. When the child closes, whatever is
 * still in its group (descendants ignoring TERM) is KILLed at once.
 */
export function stopChild(child, onGiveUp, graceMs = 5_000, giveUpMs = 5_000) {
  let giveUp
  const kill = setTimeout(() => {
    try { child.kill('SIGKILL') } catch {}
    giveUp = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); onGiveUp() }, giveUpMs)
  }, graceMs)
  child.once('close', () => {
    clearTimeout(kill)
    clearTimeout(giveUp)
    if (child.pid && groupExists(child.pid)) { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
  })
  try { child.kill('SIGTERM') } catch {}
}

/** True once the job was cancelled; bridges with retry loops check it before starting another CLI. */
export function jobCancelled() {
  return !!workerCtx?.cancelled
}

/** Free-form progress note from a bridge (e.g. "fell back to glm-5.3-flash"). */
export function setProgressNote(note) {
  if (workerCtx) { workerCtx.note = String(note).slice(0, 200); workerCtx.flush() }
}

/** Directory of the current job (for temp files), or '' outside a worker. */
export function currentJobDir() {
  return workerCtx?.dir || ''
}

// ---------- the bridge ----------

/** The five tools of a bridge; depends only on cfg, so the front process (below) can list them too. */
function toolList(cfg) {
  const startSchema = {
    ...cfg.inputSchema,
    properties: {
      ...cfg.inputSchema.properties,
      idempotencyKey: { type: 'string', description: 'Optional. Same key again (e.g. on retry) returns the existing job instead of starting a new one, unless that job failed or was cancelled.' },
    },
  }
  const idProps = {
    job_id: { type: 'string', description: 'Job id from the start tool.' },
    job_ids: { type: 'array', items: { type: 'string' }, description: 'Several job ids: returns as soon as any one finishes.' },
  }
  const TOOLS = [
    {
      name: `${cfg.prefix}_start`,
      description: `${cfg.description} Starts a background job and returns a job_id at once; the job survives MCP restarts and session loss. At most ${cfg.maxConcurrent} run at once, others queue. Then call ${cfg.prefix}_wait.`,
      inputSchema: startSchema,
    },
    {
      name: `${cfg.prefix}_wait`,
      description: `Wait for a ${cfg.prefix} job (blocks at most ~4 min, default 240 s). Returns the full result if it finished, otherwise "still running" with progress; then call again.`,
      inputSchema: { type: 'object', properties: { ...idProps, timeoutSec: { type: 'integer', minimum: 1, maximum: WAIT_MAX_SEC, description: `Max seconds to block. Default ${WAIT_DEFAULT_SEC}.` } } },
    },
    {
      name: `${cfg.prefix}_result`,
      description: `Result (or current status) of a ${cfg.prefix} job, without waiting. Works after MCP restarts. Without job_id: lists recent jobs.`,
      inputSchema: { type: 'object', properties: { job_id: idProps.job_id } },
    },
    {
      name: `${cfg.prefix}_cancel`,
      description: `Cancel a queued or running ${cfg.prefix} job (kills the CLI process).`,
      inputSchema: { type: 'object', properties: { job_id: idProps.job_id }, required: ['job_id'] },
    },
    {
      name: `${cfg.prefix}_run`,
      description: `Compatibility: ${cfg.prefix}_start plus one wait of up to ${RUN_WAIT_SEC / 60} min. Short tasks return the result directly; longer ones return a job_id to pass to ${cfg.prefix}_wait. For anything that may take minutes, prefer ${cfg.prefix}_start + ${cfg.prefix}_wait.`,
      inputSchema: startSchema,
    },
  ]
  return TOOLS
}

/**
 * Front process for a bridge registered once for all projects (user scope), switched on by
 * AI_BRIDGE_ROOTS=1 in the registration's env.
 *
 * A project's own .mcp.json names the project in <X>_DEFAULT_CWD; a global registration cannot, and
 * the directory the server is started in is not reliable either (the desktop app can start a session
 * in ~/.claude/spares/... and move it to the project afterwards). So this process answers
 * initialize / tools/list itself and creates nothing on disk. On the first tools/call it asks the
 * client for its roots (MCP roots/list), starts the real server with cwd = that project directory,
 * and from then on only passes lines through in both directions. No roots from the client: the
 * directory this process was started in is used, as before.
 */
function runFront(cfg, scriptPath) {
  const TOOLS = toolList(cfg)
  const write = (m) => process.stdout.write(`${JSON.stringify(m)}\n`)
  const ROOTS_ID = `${cfg.prefix}-front-roots`
  const INIT_ID = `${cfg.prefix}-front-init`
  const ROOTS_WAIT_MS = 5_000
  let initParams = null
  let clientHasRoots = false
  let child = null
  let childReady = false
  let starting = false
  let stdinEnded = false
  let rootsWaiter = null
  const queue = []

  const askRoots = () => new Promise((ok) => {
    if (!clientHasRoots) return ok('')
    const timer = setTimeout(() => { rootsWaiter = null; ok('') }, ROOTS_WAIT_MS)
    rootsWaiter = (msg) => {
      clearTimeout(timer)
      rootsWaiter = null
      let dir = ''
      try { const uri = msg.result?.roots?.[0]?.uri; if (typeof uri === 'string' && uri.startsWith('file://')) dir = fileURLToPath(uri) } catch {}
      ok(dir)
    }
    write({ jsonrpc: '2.0', id: ROOTS_ID, method: 'roots/list' })
  })

  async function startChild() {
    let dir = await askRoots()
    let isDir = false
    try { isDir = !!dir && statSync(dir).isDirectory() } catch {}
    if (!isDir) dir = process.cwd()
    process.stderr.write(`[${cfg.name}] project directory: ${dir}\n`)
    const env = { ...process.env }
    delete env.AI_BRIDGE_ROOTS
    const c = spawn(process.execPath, [scriptPath], { cwd: dir, env, stdio: ['pipe', 'pipe', 'inherit'] })
    child = c
    let buf = ''
    c.stdout.setEncoding('utf8')
    c.stdout.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!childReady) {
          let m = null
          try { m = JSON.parse(line) } catch {}
          if (m?.id === INIT_ID) {
            childReady = true
            c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
            for (const q of queue.splice(0)) c.stdin.write(`${q}\n`)
            if (stdinEnded) c.stdin.end()
          }
          continue
        }
        process.stdout.write(`${line}\n`)
      }
    })
    const fail = (why) => {
      // Calls the real server never answered get an error instead of hanging.
      for (const q of queue.splice(0)) { try { const m = JSON.parse(q); if (m.id !== undefined) write({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: `${cfg.name}: ${why}` } }) } catch {} }
    }
    c.on('error', (err) => { fail(`could not start the server: ${err?.message || err}`); process.exit(1) })
    c.on('close', (code) => { fail(`server exited (code ${code})`); process.exit(code ?? 1) })
    c.stdin.on('error', () => {})
    c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: INIT_ID, method: 'initialize', params: initParams || { protocolVersion: DEFAULT_PROTOCOL_VERSION, capabilities: {} } })}\n`)
  }

  function onLine(line) {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.id === ROOTS_ID && msg.method === undefined) { rootsWaiter?.(msg); return }
    if (childReady) { child.stdin.write(`${line}\n`); return }
    const { id, method, params } = msg
    if (method === 'initialize') {
      initParams = params || null
      clientHasRoots = !!params?.capabilities?.roots
      return write({ jsonrpc: '2.0', id, result: {
        protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: cfg.name, version: cfg.version },
        instructions: cfg.instructions,
      } })
    }
    if (id === undefined) return // notifications
    if (method === 'ping') return write({ jsonrpc: '2.0', id, result: {} })
    if (method === 'tools/list') return write({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
    if (method === 'tools/call') {
      queue.push(line)
      if (!starting) { starting = true; startChild().catch((err) => { process.stderr.write(`[${cfg.name}] ${err?.stack || err}\n`); process.exit(1) }) }
      return
    }
    return write({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } })
  }

  process.stdin.setEncoding('utf8')
  let inbuf = ''
  process.stdin.on('data', (chunk) => {
    inbuf += chunk
    let nl
    while ((nl = inbuf.indexOf('\n')) >= 0) {
      const line = inbuf.slice(0, nl).trim()
      inbuf = inbuf.slice(nl + 1)
      if (line) onLine(line)
    }
  })
  process.stdin.on('end', () => {
    stdinEnded = true
    if (!starting) process.exit(0)
    if (childReady) child.stdin.end()
  })
}

/**
 * @param {object} cfg
 *   name        server name, e.g. 'grok-mcp'
 *   prefix      tool prefix, e.g. 'grok'
 *   version     server version
 *   jobsRoot    dir for job state (e.g. <project>/tmp/ai-jobs); made absolute here and handed to
 *               workers as AI_JOBS_DIR, so every worker of every server shares one root
 *   maxConcurrent  slots for this bridge
 *   instructions   MCP initialize instructions
 *   description    what the bridge does (start/run tool description head)
 *   inputSchema    schema of the task arguments (shared by _start and _run)
 *   prepare(args)  -> { args } normalized args, or { error } (runs in the server, synchronously checks inputs)
 *   execute(args)  -> Promise<{ text, isError, final? }> (runs in the worker)
 *   describe(line) -> optional one-line progress note from a stdout line
 *   title(args)    -> optional short label for job lists
 *   recentExtra()  -> optional text appended to <prefix>_result without job_id (codex: account status)
 *   cancelGraceMs  -> optional. On cancel, once the CLI groups are gone, give execute() up to this
 *                     long to wrap up (e.g. save its own records); a { text } it returns in that
 *                     time is saved as result.json / final.md of the cancelled job. Unset (codex,
 *                     grok): the worker exits right after stopping the groups, as before.
 */
export function runBridge(cfg) {
  const scriptPath = process.argv[1]
  const isWorker = process.argv[2] === '--job-worker'
  // Registered for all projects: find the project first, then start the real server there (runFront).
  // An explicit AI_JOBS_DIR already says where jobs go, so nothing needs finding.
  if (!isWorker && process.env.AI_BRIDGE_ROOTS === '1' && !process.env.AI_JOBS_DIR) return runFront(cfg, scriptPath)
  // A worker's root is the parent of its job dir, whatever its cwd or env say.
  const root = isWorker ? dirname(resolve(process.argv[3])) : resolve(cfg.jobsRoot)
  const slotsDir = join(root, '_slots', cfg.prefix)
  const keysDir = join(root, '_keys')
  mkdirSync(slotsDir, { recursive: true })
  mkdirSync(keysDir, { recursive: true })
  // 菜单栏插件（swiftbar/ai-jobs.5s.mjs）按这份登记扫所有项目的任务目录
  // （测试用的临时目录不登记）
  if (!isWorker && !/^(\/private)?\/(tmp|var\/folders)\//.test(root)) {
    try {
      const reg = join(process.env.HOME || '', 'Library/Caches/ai-jobs-bar/roots.json')
      let roots = []
      try { roots = JSON.parse(readFileSync(reg, 'utf8')) } catch {}
      if (Array.isArray(roots) && !roots.includes(root)) {
        mkdirSync(dirname(reg), { recursive: true })
        writeFileSync(reg, JSON.stringify([...roots, root], null, 1))
      }
    } catch {}
  }

  const jobDir = (id) => join(root, id)
  const validId = (id) => typeof id === 'string' && /^[a-z]+-\d{8}-\d{6}-[0-9a-f]{6}$/.test(id) && id.startsWith(`${cfg.prefix}-`)

  const spawnedPid = (id) => { try { return Number(readFileSync(join(jobDir(id), 'worker.pid'), 'utf8')) || 0 } catch { return 0 } }

  // Who should be running this job: the worker's own record, else what the server saw at spawn.
  function workerOf(id, st) {
    if (st.workerPid) return { pid: st.workerPid, start: st.workerStart || '' }
    const w = readJson(join(jobDir(id), 'worker.json'))
    if (w?.pid) return { pid: w.pid, start: w.start || '' }
    const g = readJson(join(jobDir(id), START_GATE))
    if (g?.worker && g.pid) return { pid: g.pid, start: g.start || '' }
    return { pid: spawnedPid(id), start: '' }
  }

  // Status as seen by readers: a queued/running job whose worker is gone (or never started) is "lost".
  function readStatus(id) {
    const dir = jobDir(id)
    const path = join(dir, 'status.json')
    const st = readJson(path)
    if (!st) return null
    if (TERMINAL.has(st.state)) {
      // CLI groups recorded after the job was marked lost (worker killed mid-spawn) still get stopped.
      if (st.state === 'lost' && Date.now() - Date.parse(st.endedAt || 0) < LOST_RECHECK_MS) stopGroupsSync(readGroups(dir, st), 0, 500)
      return st
    }
    let w = workerOf(id, st)
    if (!w.pid) {
      if (Date.now() - Date.parse(st.createdAt || 0) <= SPAWN_GRACE_MS) return st
      // No worker has shown itself in time. Decide it with the worker in one atomic step: if the
      // worker took the start gate first, judge that worker; otherwise it will see our gate and exit.
      const gate = join(dir, START_GATE)
      let won
      try { won = createLock(gate, { lost: true, by: process.pid, at: new Date().toISOString() }) } catch { return st } // job dir just removed
      if (!won) {
        const g = readJson(gate)
        if (g?.worker && g.pid) w = { pid: g.pid, start: g.start || '' }
      }
    }
    if (w.pid && sameProcess(w.pid, w.start)) return st
    // The worker may have finished between our reads.
    const again = readJson(path)
    if (again && TERMINAL.has(again.state)) return again
    const left = stopGroupsSync(readGroups(dir, st))
    st.state = 'lost'
    st.error = w.pid
      ? 'worker process died without writing a result (machine sleep/reboot or killed)'
      : 'worker never started (the MCP server stopped before launching it)'
    st.endedAt = new Date().toISOString()
    if (left.length) st.leftoverGroups = left
    try { writeJsonAtomic(path, st) } catch {}
    return st
  }

  function listJobs() {
    let names = []
    try { names = readdirSync(root) } catch {}
    return names.filter(validId).sort()
  }

  // ---------- worker mode ----------

  async function workerMain(dir) {
    // Once the start gate names us, cancel may signal us before onSignal is installed. Keep running:
    // cancel writes its marker first, and the queue loop below turns that into "cancelled".
    const earlyTerm = () => {}
    process.on('SIGTERM', earlyTerm)
    process.on('SIGINT', earlyTerm)
    const id = basename(dir)
    const statusPath = join(dir, 'status.json')
    const job = readJson(join(dir, 'job.json'))
    const me = { pid: process.pid, start: myStart() }
    // Show ourselves before writing anything. A reader that already gave up on us owns the gate
    // and has marked the job lost; then we must not run it.
    if (!createLock(join(dir, START_GATE), { worker: true, pid: me.pid, start: me.start })) {
      process.stderr.write('worker-gate already taken: the job was judged lost before this worker came up; exiting\n')
      process.exit(0)
    }
    let status = readJson(statusPath) || {}
    // Marked lost or cancelled before we came up: leave it as it is.
    if (TERMINAL.has(status.state)) process.exit(0)
    const save = (patch) => { status = { ...status, ...patch }; writeJsonAtomic(statusPath, status) }
    const slotToken = newToken()
    let slotPath = ''
    const releaseSlot = () => { if (slotPath) { releaseLock(slotPath, slotToken); slotPath = '' } }

    workerCtx = {
      dir, cancelled: false, children: new Set(), lines: 0, lastActivity: Date.now(), note: '', describe: cfg.describe,
      flush: () => {
        if (status.state !== 'running') return
        save({ progress: { outputLines: workerCtx.lines, stdoutBytes: fileSize(join(dir, 'stdout.log')), lastActivityAt: new Date(workerCtx.lastActivity).toISOString(), note: workerCtx.note } })
      },
    }

    let finishing = false
    const finish = (state, extra = {}) => {
      if (finishing) return
      finishing = true
      clearInterval(flushTimer)
      releaseSlot()
      save({ state, endedAt: new Date().toISOString(), ...extra })
    }
    // Cancel: the job only counts as cancelled (and frees its slot) once every CLI group is empty.
    // Groups are the recorded ones plus every wrapper we spawned that has not exited: one that has
    // not recorded itself yet is stopped through its pid (= its group id) before it can exec the CLI.
    // No new CLI starts once `cancelled` is set (spawnLogged throws).
    const cancelGroups = () => {
      const m = new Map(readGroups(dir, status).map((g) => [g.pgid, g]))
      for (const c of workerCtx.children) if (c.exitCode === null && c.signalCode === null && !m.has(c.pid)) m.set(c.pid, { pgid: c.pid, start: '' })
      return [...m.values()]
    }
    const writeResult = (r) => {
      writeJsonAtomic(join(dir, 'result.json'), { text: r.text, isError: !!r.isError, ...(r.meta ? { meta: r.meta } : {}) })
      writeFileSync(join(dir, 'final.md'), `${(r.final ?? r.text) || ''}\n`)
    }
    let executing = null // cfg.execute's promise once it runs (never rejects)
    const onSignal = async () => {
      if (workerCtx.cancelled || finishing) return
      workerCtx.cancelled = true
      let left = await stopGroups(cancelGroups())
      // Groups that outlive KILL keep the job running and its slot taken; KILL them again until gone.
      while (left.length) {
        if (status.state === 'running' || status.state === 'queued') save({ cancelling: `waiting for CLI process groups ${left.join(', ')} to exit after KILL` })
        await new Promise((ok) => setTimeout(ok, CANCEL_RETRY_MS))
        left = await stopGroups(cancelGroups(), 0, STOP_KILL_MS)
      }
      // Opt-in wrap-up (cfg.cancelGraceMs): let execute() return its cancel result before we exit.
      if (executing && cfg.cancelGraceMs > 0) {
        let timer
        const r = await Promise.race([executing, new Promise((ok) => { timer = setTimeout(ok, cfg.cancelGraceMs) })])
        clearTimeout(timer)
        if (r && typeof r.text === 'string') { try { writeResult(r) } catch {} }
      }
      finish('cancelled', { error: 'cancelled by caller', cancelling: undefined })
      process.exit(0)
    }
    process.off('SIGTERM', earlyTerm).on('SIGTERM', onSignal)
    process.off('SIGINT', earlyTerm).on('SIGINT', onSignal)
    process.on('SIGHUP', () => {}) // the MCP server going away must not stop us

    const flushTimer = setInterval(() => workerCtx.flush(), 5_000)
    if (!job) { finish('failed', { error: 'job.json missing' }); return }
    save({ state: 'queued', workerPid: me.pid, workerStart: me.start })

    // Wait for a slot: only the oldest live queued job of this bridge tries.
    for (;;) {
      if (workerCtx.cancelled) return
      if (existsSync(join(dir, 'cancel'))) { finish('cancelled', { error: 'cancelled while queued' }); process.exit(0) }
      const older = listJobs().filter((j) => j < id).some((j) => readStatus(j)?.state === 'queued')
      if (!older) {
        for (let n = 0; n < cfg.maxConcurrent && !slotPath; n++) {
          const p = join(slotsDir, String(n))
          removeDeadLock(p, ownerDead)
          if (createLock(p, { job: id, pid: me.pid, start: me.start, token: slotToken })) slotPath = p
        }
        if (slotPath) break
      }
      await new Promise((r) => setTimeout(r, QUEUE_POLL_MS))
    }
    if (workerCtx.cancelled) return

    workerCtx.lastActivity = Date.now()
    save({ state: 'running', startedAt: new Date().toISOString() })
    executing = (async () => {
      try {
        return await cfg.execute(job.args)
      } catch (err) {
        return { text: `${cfg.name} error: ${err?.stack || err}`, isError: true }
      }
    })()
    const r = await executing
    if (finishing || workerCtx.cancelled) return // the cancel path finishes and exits
    writeResult(r)
    workerCtx.flush()
    finish(r.isError ? 'failed' : 'done')
    process.exit(0)
  }

  if (isWorker) {
    workerMain(resolve(process.argv[3])).catch((err) => { process.stderr.write(`${err?.stack || err}\n`); process.exit(1) })
    return
  }

  // ---------- server mode ----------

  function cleanupOld() {
    const cutoff = Date.now() - KEEP_DAYS * 86_400_000
    for (const id of listJobs()) {
      const st = readJson(join(jobDir(id), 'status.json'))
      const t = Date.parse(st?.endedAt || st?.createdAt || '')
      if (st && TERMINAL.has(st.state) && t < cutoff) rmSync(jobDir(id), { recursive: true, force: true })
    }
    // Keys of deleted jobs go, through the same reclaim protocol as startJob: a key that another
    // server has meanwhile taken over for a new job has a new token and stays.
    const keyOfGoneJob = (info) => (typeof info.o?.job === 'string' ? !existsSync(jobDir(info.o.job)) : Date.now() - info.mtimeMs > HALF_LOCK_MS)
    for (const k of readdirSync(keysDir)) {
      if (k.endsWith('.json')) removeDeadLock(join(keysDir, k), keyOfGoneJob)
    }
  }
  try { cleanupOld() } catch {}

  function queuePosition(id) {
    const queued = listJobs().filter((j) => j < id && readStatus(j)?.state === 'queued')
    return queued.length + 1
  }

  function describeStatus(st) {
    const now = Date.now()
    const lines = [`job_id: ${st.id}`, `state: ${st.state}`]
    if (st.title) lines.push(`task: ${st.title}`)
    if (st.state === 'queued') lines.push(`queued for ${fmtSec(now - Date.parse(st.createdAt))}, position ${queuePosition(st.id)} (max ${cfg.maxConcurrent} running at once)`)
    if (st.startedAt) lines.push(`${st.endedAt ? 'ran' : 'running'} for ${fmtSec((st.endedAt ? Date.parse(st.endedAt) : now) - Date.parse(st.startedAt))}`)
    const p = st.progress
    if (p && !TERMINAL.has(st.state)) {
      lines.push(`output so far: ${p.outputLines} lines, ${p.stdoutBytes} bytes; last activity ${fmtSec(now - Date.parse(p.lastActivityAt))} ago${p.note ? `; ${p.note}` : ''}`)
    }
    if (st.error) lines.push(`error: ${st.error}`)
    if (st.cancelling && !TERMINAL.has(st.state)) lines.push(`cancel requested: ${st.cancelling}`)
    if (st.leftoverGroups?.length) lines.push(`warning: process groups still alive after KILL: ${st.leftoverGroups.join(', ')}`)
    lines.push(`files: ${jobDir(st.id)}`)
    return lines.join('\n')
  }

  function resultFor(id) {
    const st = readStatus(id)
    if (!st) return textResult(`unknown job_id: ${id}`, true)
    if (!TERMINAL.has(st.state)) {
      return textResult(`${describeStatus(st)}\n\nStill ${st.state}. Call ${cfg.prefix}_wait { job_id: "${id}" } to keep waiting.`)
    }
    const r = readJson(join(jobDir(id), 'result.json'))
    if (!r) return textResult(`${describeStatus(st)}\n\n(no result: the job ended as ${st.state})`, true)
    return textResult(`${r.text}\n\n[${cfg.name}] job_id: ${id}; ${st.state}`, r.isError)
  }

  function spawnWorker(dir) {
    const statusPath = join(dir, 'status.json')
    const fail = (err) => {
      const st = readJson(statusPath)
      if (st && !TERMINAL.has(st.state)) writeJsonAtomic(statusPath, { ...st, state: 'failed', error: `could not start the job worker: ${err?.message || err}`, endedAt: new Date().toISOString() })
    }
    const log = openSync(join(dir, 'worker.log'), 'a')
    let child
    try {
      child = spawn(process.execPath, [scriptPath, '--job-worker', dir], {
        detached: true, stdio: ['ignore', log, log], cwd: dir, env: { ...process.env, AI_JOBS_DIR: root },
      })
    } catch (err) { fail(err); return } finally { closeSync(log) }
    child.on('error', fail)
    if (child.pid) {
      // The worker writes its own pid into status.json; these copies cover a worker that dies before that.
      writeFileSync(join(dir, 'worker.pid'), String(child.pid))
      writeJsonAtomic(join(dir, 'worker.json'), { pid: child.pid, start: procStart(child.pid) })
    }
    child.unref()
  }

  // A key stays with its job unless that job failed, was cancelled or lost (or the key file is debris).
  const keyDead = (info) => {
    const job = info.o?.job
    if (typeof job !== 'string') return Date.now() - info.mtimeMs > HALF_LOCK_MS
    const st = validId(job) ? readStatus(job) : null
    return !st || RESTARTABLE.has(st.state)
  }

  function startJob(rawArgs) {
    const prepared = cfg.prepare(rawArgs || {})
    if (prepared.error) return { error: textResult(prepared.error, true) }
    const key = typeof rawArgs?.idempotencyKey === 'string' && rawArgs.idempotencyKey.trim() ? rawArgs.idempotencyKey.trim() : ''
    const keyPath = key ? join(keysDir, `${cfg.prefix}-${createHash('sha256').update(key).digest('hex').slice(0, 24)}.json`) : ''
    const title = (cfg.title ? cfg.title(prepared.args) : String(prepared.args.task || '')).replace(/\s+/g, ' ').slice(0, 120)
    for (let attempt = 0; ; attempt++) {
      if (keyPath) {
        const info = lockInfo(keyPath)
        if (info && !keyDead(info)) return { id: info.o.job, reused: true }
        if (info) removeDeadLock(keyPath, keyDead)
      }
      const id = `${cfg.prefix}-${stamp()}-${randomBytes(3).toString('hex')}`
      const dir = jobDir(id)
      mkdirSync(dir, { recursive: true })
      writeJsonAtomic(join(dir, 'job.json'), { id, bridge: cfg.prefix, args: prepared.args })
      writeJsonAtomic(join(dir, 'status.json'), {
        id, bridge: cfg.prefix, state: 'queued', title, createdAt: new Date().toISOString(), ...(key ? { idempotencyKey: key } : {}),
      })
      // The key is taken in one atomic step before any worker exists; a start that loses the
      // race drops its unspawned job and returns the winner's.
      if (keyPath && !createLock(keyPath, { job: id, key, token: newToken() })) {
        rmSync(dir, { recursive: true, force: true })
        if (attempt >= 5) return { error: textResult('idempotencyKey is busy (concurrent starts kept racing); try again.', true) }
        sleepSync(100)
        continue
      }
      spawnWorker(dir)
      return { id, reused: false }
    }
  }

  async function waitFor(ids, timeoutSec, progressToken) {
    const deadline = Date.now() + timeoutSec * 1000
    let lastProgress = Date.now()
    let tick = 0
    for (;;) {
      const done = ids.find((id) => { const st = readStatus(id); return !st || TERMINAL.has(st.state) })
      if (done) {
        const res = resultFor(done)
        if (ids.length > 1) {
          const others = ids.filter((i) => i !== done).map((i) => `${i}: ${readStatus(i)?.state || 'unknown'}`)
          res.content[0].text = `## Finished: ${done}\n\n${res.content[0].text}${others.length ? `\n\nOther jobs: ${others.join('; ')}` : ''}`
        }
        return res
      }
      if (Date.now() >= deadline) {
        const body = ids.map((id) => describeStatus(readStatus(id))).join('\n\n')
        return textResult(`${body}\n\nNot finished after waiting ${timeoutSec} s. Call ${cfg.prefix}_wait again with the same job_id${ids.length > 1 ? 's' : ''}; the job keeps running meanwhile.`)
      }
      if (progressToken !== undefined && Date.now() - lastProgress >= PROGRESS_EVERY_MS) {
        lastProgress = Date.now()
        tick += 1
        const st = readStatus(ids[0])
        writeMessage({
          jsonrpc: '2.0', method: 'notifications/progress',
          params: { progressToken, progress: tick, message: `${ids[0]} ${st?.state}${st?.progress?.note ? `: ${st.progress.note}` : ''}` },
        })
      }
      await new Promise((r) => setTimeout(r, 1000))
    }
  }

  function cancelJob(id) {
    const st = readStatus(id)
    if (!st) return textResult(`unknown job_id: ${id}`, true)
    if (TERMINAL.has(st.state)) return textResult(`job ${id} already ${st.state}; nothing to cancel.`)
    const statusPath = join(jobDir(id), 'status.json')
    writeFileSync(join(jobDir(id), 'cancel'), new Date().toISOString())
    const w = workerOf(id, st)
    if (w.pid && sameProcess(w.pid, w.start)) {
      try { process.kill(w.pid, 'SIGTERM') } catch {}
      return textResult(`cancel sent to ${id} (was ${st.state}). Check with ${cfg.prefix}_result in a few seconds.`)
    }
    // No worker running yet: settle it here. A worker that still comes up sees the marker and stops.
    const again = readJson(statusPath)
    if (again && !TERMINAL.has(again.state)) writeJsonAtomic(statusPath, { ...again, state: 'cancelled', error: 'cancelled before its worker started', endedAt: new Date().toISOString() })
    return textResult(`job ${id} cancelled (no worker was running).`)
  }

  function recentJobs() {
    const ids = listJobs().slice(-12).reverse()
    let extra = ''
    try { extra = cfg.recentExtra ? String(cfg.recentExtra() || '') : '' } catch (err) { extra = `(status unavailable: ${err?.message || err})` }
    if (!ids.length) return textResult(`no jobs yet.${extra ? `\n\n${extra}` : ''}`)
    return textResult(ids.map((id) => {
      const st = readStatus(id)
      return `- ${id}  ${st?.state}  ${st?.title || ''}`
    }).join('\n') + `\n\nPass job_id to ${cfg.prefix}_result for one job.${extra ? `\n\n${extra}` : ''}`)
  }

  const idList = (a) => {
    const ids = Array.isArray(a.job_ids) ? a.job_ids : a.job_id ? [a.job_id] : []
    return ids.map(String)
  }
  const waitSec = (v, d) => (Number.isFinite(v) ? Math.min(Math.max(Math.round(v), 1), WAIT_MAX_SEC) : d)

  const TOOLS = toolList(cfg)

  async function callTool(name, a, progressToken) {
    const p = cfg.prefix
    if (name === `${p}_start` || name === `${p}_run`) {
      const s = startJob(a)
      if (s.error) return s.error
      if (name === `${p}_start`) {
        return textResult(`${s.reused ? "(existing job for this idempotencyKey)\n" : ""}${describeStatus(readStatus(s.id))}\n\nNext: ${p}_wait { job_id: "${s.id}" }`)
      }
      const res = await waitFor([s.id], RUN_WAIT_SEC, progressToken)
      return res
    }
    if (name === `${p}_wait`) {
      const ids = idList(a)
      if (!ids.length) return textResult('job_id (or job_ids) is required.', true)
      const bad = ids.filter((i) => !validId(i))
      if (bad.length) return textResult(`not a ${p} job id: ${bad.join(', ')}`, true)
      return waitFor(ids, waitSec(a.timeoutSec, WAIT_DEFAULT_SEC), progressToken)
    }
    if (name === `${p}_result`) {
      if (!a.job_id) return recentJobs()
      if (!validId(a.job_id)) return textResult(`not a ${p} job id: ${a.job_id}`, true)
      return resultFor(a.job_id)
    }
    if (name === `${p}_cancel`) {
      if (!validId(a.job_id)) return textResult(`not a ${p} job id: ${a.job_id}`, true)
      return cancelJob(a.job_id)
    }
    return null
  }

  function writeMessage(message) {
    process.stdout.write(`${JSON.stringify(message)}\n`)
  }

  async function handle(msg) {
    const { id, method, params } = msg
    if (method === 'initialize') {
      return writeMessage({ jsonrpc: '2.0', id, result: {
        protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: cfg.name, version: cfg.version },
        instructions: cfg.instructions,
      } })
    }
    if (id === undefined) return // notifications
    if (method === 'ping') return writeMessage({ jsonrpc: '2.0', id, result: {} })
    if (method === 'tools/list') return writeMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } })
    if (method === 'tools/call') {
      let result
      try { result = await callTool(params?.name, params?.arguments || {}, params?._meta?.progressToken) }
      catch (err) { result = textResult(`${cfg.name} error: ${err?.stack || err}`, true) }
      if (!result) return writeMessage({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool: ${params?.name}` } })
      return writeMessage({ jsonrpc: '2.0', id, result })
    }
    return writeMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } })
  }

  // Decode as a UTF-8 stream: a multi-byte character split across two chunks stays intact.
  process.stdin.setEncoding('utf8')
  let inbuf = ''
  process.stdin.on('data', (chunk) => {
    inbuf += chunk
    let nl
    while ((nl = inbuf.indexOf('\n')) >= 0) {
      const line = inbuf.slice(0, nl).trim()
      inbuf = inbuf.slice(nl + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      handle(msg).catch((err) => process.stderr.write(`[${cfg.name}] ${err?.stack || err}\n`))
    }
  })
  // Jobs run in detached workers, so the server can leave as soon as the client does.
  process.stdin.on('end', () => process.exit(0))
}

/**
 * Extra slot pool for a bridge's own scheduling (codex accounts): lock files <dir>/0..max-1 owned by
 * this process, same protocol as the job slots. Returns { path, token } or null when all are taken.
 */
export function tryTakeSlot(dir, max, label = '') {
  mkdirSync(dir, { recursive: true })
  const token = newToken()
  for (let n = 0; n < max; n++) {
    const p = join(dir, String(n))
    removeDeadLock(p, ownerDead)
    if (createLock(p, { label, pid: process.pid, start: myStart(), token })) return { path: p, token }
  }
  return null
}

export function releaseSlotLock(slot) {
  if (slot) releaseLock(slot.path, slot.token)
}

/** Live slots in a pool made by tryTakeSlot (dead owners do not count). */
export function countSlots(dir, max) {
  let n = 0
  for (let i = 0; i < max; i++) {
    const info = lockInfo(join(dir, String(i)))
    if (info && !ownerDead(info)) n++
  }
  return n
}

/**
 * Run fn() while holding the mutex file `path` (synchronous; a dead holder's lock is reclaimed).
 * Throws after timeoutMs without the lock.
 */
export function withFileLock(path, fn, timeoutMs = 20_000) {
  const token = newToken()
  const end = Date.now() + timeoutMs
  while (!createLock(path, { pid: process.pid, start: myStart(), token })) {
    removeDeadLock(path, ownerDead)
    if (Date.now() >= end) throw new Error(`lock busy: ${path}`)
    sleepSync(20 + Math.floor(Math.random() * 30))
  }
  try { return fn() } finally { releaseLock(path, token) }
}

export { readJson, writeJsonAtomic }

/** Lock primitives, exported only for mcp-jobs/test/slot-race.mjs. */
export const lockPrimitivesForTests = { createLock, removeDeadLock, releaseLock, lockInfo, ownerDead }
