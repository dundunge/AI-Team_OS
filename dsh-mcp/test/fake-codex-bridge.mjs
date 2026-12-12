#!/usr/bin/env node
// Fake Codex MCP bridge for codex-handoff.mjs tests: logs "spawn" and every request method to
// $FAKE_BRIDGE_LOG, answers initialize after $FAKE_BRIDGE_INIT_DELAY_MS, never creates a job.
import { appendFileSync } from 'node:fs'
const log = (s) => appendFileSync(process.env.FAKE_BRIDGE_LOG, `${s}\n`)
log('spawn')
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => {
  buf += c
  let nl
  while ((nl = buf.indexOf('\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1)
    log(m.method === 'tools/call' ? `call ${m.params.name}` : m.method)
    if (m.method === 'initialize') setTimeout(() => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} })}\n`), Number(process.env.FAKE_BRIDGE_INIT_DELAY_MS) || 0)
  }
})
process.stdin.on('end', () => process.exit(0))
