#!/usr/bin/env node

/**
 * Zero-token background job waiter for Antigravity Desktop (`run_command` with WaitMsBeforeAsync: 500).
 *
 * Usage:
 *   node wait-cli.mjs [--jobs-dir <dir>] [--any] [--timeout-sec 3600] <job_id1> [<job_id2> ...]
 *
 * Blocks locally (0 LLM tokens, 0 MCP 180s timeout risk) until all specified jobs (or any one with --any)
 * reach a terminal state (`done`, `failed`, `cancelled`, `lost`), then prints a compact summary + results
 * so Antigravity wakes the Carbon orchestrator automatically.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { findRoots, JOB_ID } from '../mcp-jobs/job-roots.mjs'

const TERMINAL = new Set(['done', 'failed', 'cancelled', 'lost'])
const MAX_RESULT_CHARS = 18_000

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

const argv = process.argv.slice(2)
let jobsDirArg = ''
let modeAny = false
let timeoutSec = 3600
const jobIds = []

for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--jobs-dir' && argv[i + 1]) { jobsDirArg = argv[++i]; continue }
  if (a === '--any') { modeAny = true; continue }
  if (a === '--timeout-sec' && argv[i + 1]) { timeoutSec = Math.max(5, Number(argv[++i]) || 3600); continue }
  if (!a.startsWith('-')) jobIds.push(a)
}

if (!jobIds.length) {
  console.error('Usage: node wait-cli.mjs [--jobs-dir <dir>] [--any] [--timeout-sec N] <job_id...>')
  process.exit(2)
}

const bad = jobIds.filter((id) => !JOB_ID.test(id))
if (bad.length) {
  console.error(`Invalid job_id format: ${bad.join(', ')}`)
  process.exit(2)
}

function locateJobDir(id) {
  const candidates = jobsDirArg
    ? [resolve(jobsDirArg)]
    : [resolve(process.cwd(), 'tmp/ai-jobs'), ...findRoots({ discover: true })]
  for (const r of candidates) {
    const d = join(r, id)
    if (existsSync(join(d, 'status.json'))) return d
  }
  return null
}

const deadline = Date.now() + timeoutSec * 1000

async function main() {
  for (;;) {
    const states = jobIds.map((id) => {
      const dir = locateJobDir(id)
      if (!dir) return { id, dir: null, st: null, terminal: false }
      const st = readJson(join(dir, 'status.json'))
      return { id, dir, st, terminal: Boolean(st && TERMINAL.has(st.state)) }
    })

    const finished = modeAny
      ? states.some((x) => x.terminal)
      : states.every((x) => x.terminal)

    if (finished || Date.now() >= deadline) {
      const out = []
      let hasError = false
      for (const x of states) {
        if (!x.st) {
          hasError = true
          out.push(`### ${x.id} — NOT FOUND`)
          continue
        }
        const state = x.st.state
        if (state !== 'done' && !modeAny) hasError = true
        if (!TERMINAL.has(state)) {
          out.push(`### ${x.id} — STILL ${state.toUpperCase()}\nProgress: ${x.st.progress?.note || 'running'}`)
          continue
        }
        const res = readJson(join(x.dir, 'result.json'))
        const lin = readJson(join(x.dir, 'lineage.json'))
        if (res?.isError) hasError = true
        let body = String(res?.text || x.st.error || '(no result)')
        if (body.length > MAX_RESULT_CHARS) {
          body = `${body.slice(0, MAX_RESULT_CHARS)}\n\n... [truncated; full result in ${join(x.dir, 'result.json')}]`
        }
        const headerMeta = [
          `state=${state}`,
          lin?.seat ? `seat=${lin.seat}` : '',
          lin?.account ? `account=${lin.account}` : '',
          Array.isArray(lin?.changedFiles) ? `changedFiles=${lin.changedFiles.length}` : '',
        ].filter(Boolean).join(', ')
        out.push(`### ${x.id} (${headerMeta})\n\n${body}`)
      }
      console.log(out.join('\n\n---\n\n'))
      process.exit(finished ? (hasError && !modeAny ? 1 : 0) : 124)
    }

    await new Promise((r) => setTimeout(r, 1000))
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err))
  process.exit(1)
})
