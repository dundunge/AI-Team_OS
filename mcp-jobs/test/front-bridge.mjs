#!/usr/bin/env node
// Minimal bridge for front.test.mjs: like the real bridges, its jobs root follows the directory it
// was started in unless AI_JOBS_DIR says otherwise. The job answers with that directory.
import { join, resolve } from 'node:path'
import { runBridge } from '../jobs.mjs'

const defaultCwd = process.cwd()
runBridge({
  name: 'fr-mcp',
  prefix: 'fr',
  version: '0.0.0',
  jobsRoot: resolve(process.env.AI_JOBS_DIR || join(defaultCwd, 'tmp/ai-jobs')),
  maxConcurrent: 1,
  instructions: 'front test bridge',
  description: 'front test bridge',
  inputSchema: { type: 'object', properties: { task: { type: 'string' } }, required: ['task'] },
  prepare: (a) => ({ args: { task: a.task, cwd: defaultCwd } }),
  execute: async (a) => ({ text: `cwd=${a.cwd}`, isError: false }),
})
