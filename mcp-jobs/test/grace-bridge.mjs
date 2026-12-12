#!/usr/bin/env node
// Minimal bridge for jobs.test.mjs: execute() idles until the job is cancelled, then takes
// WRAP_MS to "wrap up" and returns a cancel result. GRACE_MS sets cfg.cancelGraceMs (unset = off,
// like the codex and grok bridges).
import { jobCancelled, runBridge } from '../jobs.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
runBridge({
  name: 'gr-mcp',
  prefix: 'gr',
  version: '0.0.0',
  jobsRoot: process.env.AI_JOBS_DIR,
  maxConcurrent: 1,
  instructions: 'test bridge',
  description: 'test bridge',
  inputSchema: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] },
  prepare: (a) => ({ args: { task: a.task } }),
  execute: async () => {
    while (!jobCancelled()) await sleep(50)
    await sleep(Number(process.env.WRAP_MS) || 0)
    return { text: 'wrapped up after cancel', isError: true }
  },
  ...(process.env.GRACE_MS ? { cancelGraceMs: Number(process.env.GRACE_MS) } : {}),
})
