#!/usr/bin/env node
// Test client: node call.mjs <server.mjs> <tool> '<json args>' [more tool/args pairs...]
// Starts the server over stdio, runs the calls in order, prints each result, then closes stdin.
import { spawn } from 'node:child_process'
const [server, ...rest] = process.argv.slice(2)
const calls = []
for (let i = 0; i < rest.length; i += 2) calls.push([rest[i], JSON.parse(rest[i + 1] || '{}')])
const child = spawn(process.execPath, [server], { stdio: ['pipe', 'pipe', 'inherit'], env: process.env })
let buf = ''
const waiters = new Map()
child.stdout.on('data', (c) => {
  buf += c
  let nl
  while ((nl = buf.indexOf('\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1)
    if (m.method === 'notifications/progress') { console.log(`[progress] ${m.params.message}`); continue }
    waiters.get(m.id)?.(m); waiters.delete(m.id)
  }
})
let nextId = 1
const rpc = (method, params) => new Promise((r) => { const id = nextId++; waiters.set(id, r); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`) })
await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'call', version: '0' } })
for (const [name, args] of calls) {
  const t = Date.now()
  const m = name === 'tools/list' ? await rpc('tools/list', {}) : await rpc('tools/call', { name, arguments: args, _meta: { progressToken: 'p1' } })
  console.log(`=== ${name} (${((Date.now() - t) / 1000).toFixed(1)} s)`)
  console.log(name === 'tools/list' ? m.result.tools.map((t) => t.name).join(', ') : (m.result?.content?.[0]?.text ?? JSON.stringify(m)) + (m.result?.isError ? '\n[isError]' : ''))
}
child.stdin.end()
