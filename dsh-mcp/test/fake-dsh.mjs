#!/usr/bin/env node
// Fake DSH CLI for the bridge tests. Called like the real one:
//   fake-dsh.mjs --profile headless --patch <models/xxx.yml> --json [--session-id <id>] <task>
// FAKE_DSH_SCENARIO: JSON file { "<patch file name>": [step, step, ...], "*": [...] }; the n-th call
//   with that patch file plays step n (the last step repeats). Step fields:
//     ok: "<final text>"          succeed with this text
//     error: "<ERRORS key>"       fail with that fixture (turn_end error event + `dsh: CODE: msg` on stderr)
//     progress: true              emit a tool call and a step with output tokens before the end
//     session: false              emit no session event
//     writeFile: "<rel path>"     write a file in cwd (no events)
//     sleepMs: n                  wait before ending
//     finalText: "<text>"         final text even on error (DSH does that)
//     exit: n                     exit code (default 0 for ok, 1 for error)
// FAKE_DSH_STATE: JSON file where calls are counted and logged ({ counts, calls:[{file, sessionId, task}] }).
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { ERRORS } from './fixtures.mjs'

const args = process.argv.slice(2)
const patch = args[args.indexOf('--patch') + 1]
const sessionArg = args.includes('--session-id') ? args[args.indexOf('--session-id') + 1] : undefined
const task = args[args.length - 1]
const file = basename(patch)

const scenario = JSON.parse(readFileSync(process.env.FAKE_DSH_SCENARIO, 'utf8'))
const statePath = process.env.FAKE_DSH_STATE
let state = { counts: {}, calls: [] }
try { state = JSON.parse(readFileSync(statePath, 'utf8')) } catch {}
const n = (state.counts[file] ?? 0) + 1
state.counts[file] = n
// v0.10: every --patch in order (model patch, DeepSeek layer, effort patch), with the effort patch's text.
const patches = args.flatMap((a, i) => a === '--patch' ? [args[i + 1]] : [])
const effortPatch = patches.find(p => basename(p).startsWith('effort_'))
state.calls.push({ file, sessionId: sessionArg ?? null, task: task.slice(0, 300), patches: patches.map(p => basename(p)),
  ...(effortPatch ? { effortText: readFileSync(effortPatch, 'utf8') } : {}) })
writeFileSync(statePath, JSON.stringify(state))

const steps = scenario[file] ?? scenario['*'] ?? [{ ok: 'OK' }]
const step = steps[Math.min(n, steps.length) - 1]
const out = (e) => process.stdout.write(`${JSON.stringify(e)}\n`)

const sessionId = sessionArg ?? `session-fake-${file.replace(/\W/g, '')}-${n}`
if (step.session !== false) out({ type: 'session', sessionId, cwd: process.cwd() })
out({ type: 'status', phase: 'turn_start', turn: 1 })
if (step.writeFile) writeFileSync(join(process.cwd(), step.writeFile), `written by ${file} call ${n}\n`)
if (step.progress) {
  out({ type: 'status', phase: 'step_start', turn: 1, step: 1 })
  out({ type: 'tool_call', callId: 'call_1', name: 'write', args: {} })
  out({ type: 'tool_result', callId: 'call_1', status: 'completed', result: 'ok' })
  out({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 1000, outputTokens: 120, totalTokens: 1120 } })
}
// A failing request still gets a zero-usage step_end (as in the real logs); it is not progress.
out({ type: 'status', phase: 'step_start', turn: 1, step: 2 })
setTimeout(() => {
  if (step.error) {
    const e = ERRORS[step.error]
    if (!e) throw new Error(`unknown fixture ${step.error}`)
    out({ type: 'status', phase: 'step_end', turn: 1, step: 2, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } })
    out({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'error', error: { message: e.message, code: e.code } } })
    out({ type: 'final', text: step.finalText ?? '' })
    process.stderr.write(`dsh: ${e.code}: ${e.message}\n`)
    process.exitCode = step.exit ?? 1
  } else {
    out({ type: 'status', phase: 'step_end', turn: 1, step: 2, usage: { inputTokens: 500, outputTokens: 10, totalTokens: 510 } })
    out({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'stop' } })
    out({ type: 'final', text: step.ok ?? 'OK' })
    process.exitCode = step.exit ?? 0
  }
}, step.sleepMs ?? 0)
