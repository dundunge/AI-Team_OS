/**
 * Codex fallback client of the DSH bridge (v0.9.0): when the whole DeepSeek chain failed, the
 * executor hands the task to the Codex bridge (../codex-mcp/server.mjs) as a real codex job.
 *
 * It talks MCP over stdio to the Codex bridge, started exactly as the project's .mcp.json starts
 * it (command, args, env of mcpServers.codex), with AI_JOBS_DIR set to the DSH jobs root. So the
 * codex job lands in the same tmp/ai-jobs (codex_result sees it), shares the codex slots and the
 * multi-account scheduler (CODEX_ACCOUNTS, 5h pause, capacity switch, relay fallback) — no second
 * account logic here. The codex job runs in its own detached worker: if this DSH worker dies, the
 * codex job keeps running and can be fetched with codex_result.
 *
 * Interface used by dsh-core.mjs (tests inject a fake with the same shape):
 *   start(args)          -> { jobId } or { error }
 *   wait(jobId, sec)     -> { finished, state, text, isError, note }   (never throws; a broken
 *                           bridge gives { finished: true, state: 'unreachable', isError: true })
 *   cancel(jobId)        -> Promise<string>   (only sends the cancel; see jobState)
 *   findByKey(key)       -> codex job_id the job layer recorded for this idempotencyKey, or null
 *   jobState(jobId)      -> { state, leftoverGroups } from the codex job's status.json, or null
 *   abort()              -> SIGKILL the bridge at once (unanswered requests are never handled)
 *   close()
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const CODEX_JOB_ID = /^codex-\d{8}-\d{6}-[0-9a-f]{6}$/
const RPC_TIMEOUT_MS = 30_000
// The stdio bridge may die (crash, killed); it is started again at most this many times per job.
const MAX_RESPAWNS = 2

/**
 * How to start the Codex bridge: the `codex` entry of the project's .mcp.json (command, args, env).
 * Without one there is no fallback ({ error }): a guessed default would run on the relay with
 * none of the account settings (and made the old offline tests call the real Codex, 2026-10-27).
 */
export function codexServerConfig(mcpConfigPath) {
  let conf
  try { conf = JSON.parse(readFileSync(mcpConfigPath, 'utf8')) } catch (e) {
    return { error: `读不了 ${mcpConfigPath}（${e.code || e.message}），不知道怎么起 Codex 桥` }
  }
  const c = conf?.mcpServers?.codex
  if (!c || typeof c.command !== 'string' || !Array.isArray(c.args)) return { error: `${mcpConfigPath} 里没有可用的 mcpServers.codex 段` }
  return { command: c.command, args: c.args.map(String), env: Object.fromEntries(Object.entries(c.env || {}).map(([k, v]) => [k, String(v)])), source: mcpConfigPath }
}

/** One stdio MCP session with the Codex bridge, restarted on demand. */
export function createCodexClient({ jobsRoot, mcpConfigPath, log = () => {} }) {
  const server = codexServerConfig(mcpConfigPath)
  let child = null
  let buf = ''
  let nextId = 1
  let respawns = -1
  // After abort() nothing may start a bridge or send a request again (Astra round 3, P1-2).
  let aborted = false
  const waiters = new Map()

  function ensure() {
    if (aborted) throw new Error('Codex 桥已被中止')
    if (child) return
    if (respawns >= MAX_RESPAWNS) throw new Error('Codex 桥连不上（已重启过 2 次）')
    respawns++
    // DSH-only variables stay out; the codex entry's own env wins; the jobs root is ours.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('DSH_')))
    Object.assign(env, server.env, { AI_JOBS_DIR: jobsRoot })
    const c = spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'pipe'], env, cwd: jobsRoot })
    child = c
    buf = ''
    c.stdout.setEncoding('utf8')
    c.stdout.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        let m
        try { m = JSON.parse(line) } catch { continue }
        if (m.id !== undefined && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id) }
      }
    })
    c.stderr.on('data', (d) => log(`codex bridge: ${String(d).trim().slice(0, 300)}`))
    const gone = (why) => {
      if (child !== c) return
      child = null
      for (const [, w] of waiters) w({ error: { message: `Codex 桥退出了（${why}）` } })
      waiters.clear()
    }
    c.on('exit', (code, signal) => gone(`exit ${code ?? signal}`))
    c.on('error', (e) => gone(e.message))
    c.stdin.on('error', () => {})
  }

  function rpc(method, params, timeoutMs = RPC_TIMEOUT_MS) {
    return new Promise((resolveRpc) => {
      try { ensure() } catch (e) { resolveRpc({ error: { message: e.message } }); return }
      const id = nextId++
      const c = child
      const timer = setTimeout(() => {
        waiters.delete(id)
        // A bridge that is alive but silent is dropped, so the next call starts a fresh one (AUDIT P2-5).
        if (child === c) { child = null; try { c.kill('SIGKILL') } catch {} }
        resolveRpc({ error: { message: `Codex 桥 ${Math.round(timeoutMs / 1000)} 秒没回话` } })
      }, timeoutMs)
      waiters.set(id, (m) => { clearTimeout(timer); resolveRpc(m) })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  let initedChild = null
  async function call(name, args, timeoutMs) {
    if (!child || initedChild !== child) {
      const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'dsh-mcp-codex-fallback', version: '1' } })
      if (init.error) return { error: init.error.message }
      initedChild = child
    }
    const m = await rpc('tools/call', { name, arguments: args }, timeoutMs)
    if (m.error) return { error: m.error.message }
    return { text: String(m.result?.content?.[0]?.text ?? ''), isError: !!m.result?.isError }
  }

  return {
    server,
    async start(args) {
      if (server.error) return { error: server.error }
      const r = await call('codex_start', args)
      if (r.error) return { error: r.error }
      if (r.isError) return { error: r.text.slice(0, 1000) }
      const id = /^job_id: (codex-\d{8}-\d{6}-[0-9a-f]{6})$/m.exec(r.text)?.[1]
      if (!id) return { error: `codex_start 的回复里没找到 job_id：${r.text.slice(0, 300)}` }
      return { jobId: id }
    },
    async wait(jobId, sec) {
      const r = await call('codex_wait', { job_id: jobId, timeoutSec: sec }, (sec + 20) * 1000)
      if (r.error) {
        // One broken call is not the end: a later wait respawns the bridge (up to MAX_RESPAWNS).
        if (respawns >= MAX_RESPAWNS && !child) return { finished: true, state: 'unreachable', isError: true, text: `${r.error}。codex 任务 ${jobId} 可能还在跑，用 codex_result 查。` }
        return { finished: false, state: 'unknown', note: r.error }
      }
      // The job layer's own last line decides (AUDIT P2-4): Codex's answer may quote "Not finished".
      const tail = new RegExp(`\\[codex-mcp\\] job_id: ${jobId}; (\\w+)\\s*$`).exec(r.text)
      if (tail) return { finished: true, state: tail[1], text: r.text, isError: r.isError }
      if (/Not finished after waiting \d+ s\. Call codex_wait again[^\n]*\s*$/.test(r.text)) {
        const state = /^state: (\S+)/m.exec(r.text)?.[1] ?? 'running'
        const note = /^output so far: .*?; last activity [^;]*?(?:; (.*))?$/m.exec(r.text)?.[1] ?? ''
        return { finished: false, state, note }
      }
      const state = /^state: (\S+)/m.exec(r.text)?.[1] ?? (r.isError ? 'failed' : 'done')
      return { finished: true, state, text: r.text, isError: r.isError }
    },
    async cancel(jobId) {
      const r = await call('codex_cancel', { job_id: jobId }, 10_000)
      return r.error ? `取消 codex 任务失败：${r.error}` : r.text
    },
    findByKey(key) {
      const path = join(jobsRoot, '_keys', `codex-${createHash('sha256').update(key).digest('hex').slice(0, 24)}.json`)
      try {
        const job = JSON.parse(readFileSync(path, 'utf8'))?.job
        return typeof job === 'string' && CODEX_JOB_ID.test(job) ? job : null
      } catch { return null }
    },
    jobState(jobId) {
      if (!CODEX_JOB_ID.test(jobId)) return null
      try {
        const st = JSON.parse(readFileSync(join(jobsRoot, jobId, 'status.json'), 'utf8'))
        return st?.state ? { state: st.state, leftoverGroups: Array.isArray(st.leftoverGroups) ? st.leftoverGroups : [] } : null
      } catch { return null }
    },
    async abort() {
      aborted = true
      const c = child
      child = null
      // Pending calls end here, so a late buffered reply cannot wake them up to send codex_start.
      for (const [, w] of waiters) w({ error: { message: 'Codex 桥已被中止' } })
      waiters.clear()
      if (!c || c.exitCode !== null || c.signalCode !== null) return
      await new Promise((ok) => { c.once('exit', ok); try { c.kill('SIGKILL') } catch { ok() } ; setTimeout(ok, 2_000).unref() })
    },
    close() {
      const c = child
      child = null
      if (c) { try { c.stdin.end() } catch {} ; setTimeout(() => { try { c.kill('SIGTERM') } catch {} }, 2_000).unref() }
    },
  }
}
