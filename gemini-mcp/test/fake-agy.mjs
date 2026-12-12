#!/usr/bin/env node
// Stand-in for the Antigravity CLI in tests.
// Which account it runs as: "key" when --settings carries modelProvider "gemini" and GEMINI_API_KEY
// is set (what the bridge does for the key account), otherwise "sub".
// FAKE_AGY_MODE (sub) / FAKE_AGY_KEY_MODE (key, default ok) pick what happens:
//   ok        a normal answer ("AGY OK sub" / "AGY OK key"); with FAKE_AGY_DRAW=1 it also writes a
//             picture into its workspace, like the image subagent would
//   quota     fails the way agy does when the model's quota is used up
//   auth      fails asking for sign-in
//   img-quota the turn "succeeds" but the image tool hit its quota (no picture)
//   broken    fails for another reason (no switch expected)
// Every call appends one JSON line to FAKE_AGY_LOG: { account, keySet, googleKeySet, settings, args }.
import { appendFileSync, writeFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const si = argv.indexOf('--settings')
let settings = null
try { settings = si >= 0 ? JSON.parse(argv[si + 1]) : null } catch {}
const account = settings?.modelProvider === 'gemini' && process.env.GEMINI_API_KEY ? 'key' : 'sub'
const mode = account === 'key' ? (process.env.FAKE_AGY_KEY_MODE || 'ok') : (process.env.FAKE_AGY_MODE || 'ok')
const conv = argv.includes('--conversation') ? argv[argv.indexOf('--conversation') + 1] : `conv-${account}-${process.pid}`
if (process.env.FAKE_AGY_LOG) appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify({ account, keySet: !!process.env.GEMINI_API_KEY, googleKeySet: !!process.env.GOOGLE_API_KEY, settings, args: argv.filter((a) => !a.startsWith('-p=')) })}\n`)
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`)
const usage = { input_tokens: 1000, output_tokens: 500, thinking_tokens: 300, cache_read_tokens: 0, total_tokens: 1500 }
const result = (status, response, error = '') => out({ event: 'result', result: { conversation_id: status === 'SUCCESS' ? conv : '', status, response, ...(error ? { error } : {}), usage } })
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

if (mode === 'ok') {
  out({ event: 'init', conversation_id: conv })
  if (process.env.FAKE_AGY_DRAW === '1') writeFileSync(`drawn-${account}-${process.pid}.png`, Buffer.from(PNG, 'base64'))
  result('SUCCESS', `AGY OK ${account}`)
  process.exit(0)
}
if (mode === 'quota') {
  process.stderr.write('error: You have exhausted your quota on this model.\n')
  result('ERROR', '', 'You have exhausted your quota on this model.')
  process.exit(1)
}
if (mode === 'auth') {
  process.stderr.write('Authentication required. Please visit the URL to log in:\nerror: authentication failed or timed out\n')
  result('ERROR', '', 'authentication failed or timed out')
  process.exit(1)
}
if (mode === 'img-quota') {
  out({ event: 'init', conversation_id: conv })
  result('SUCCESS', '出图失败：image generation quota exceeded, try again later: RESOURCE_EXHAUSTED')
  process.exit(0)
}
process.stderr.write('error: something else broke\n')
result('ERROR', '', 'internal error')
process.exit(1)
