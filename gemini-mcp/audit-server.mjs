#!/usr/bin/env node
// Entry point of the audit bridge (tools gemaudit_*). The code lives in server.mjs; this file only
// selects it. A separate entry (not a launch flag) because job workers are re-spawned as
// `node <this file> --job-worker <dir>`, and the environment variable carries over to them.
process.env.GEMINI_BRIDGE_MODE = 'audit'
await import('./server.mjs')
