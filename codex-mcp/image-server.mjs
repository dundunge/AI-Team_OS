#!/usr/bin/env node

/**
 * Direct image MCP: codeximg_start / _wait / _result / _cancel / _run.
 * Hands the prompt to OpenAI's image tool through the ChatGPT-login Responses endpoint (see imagegen.mjs),
 * without a `codex exec` agent in between. Same background jobs as the other bridges (../mcp-jobs/jobs.mjs).
 * Accounts: CODEX_ACCOUNTS (acc1,acc2,acc3) as in server.mjs, sharing its usage/cooldown file; without it ~/.codex.
 */

import { existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { runBridge, jobCancelled, setProgressNote } from '../mcp-jobs/jobs.mjs'
import { parseAccounts, stateStore, scrub } from './accounts.mjs'
import { generateWithAccounts } from './image-accounts.mjs'
import { readAuth, buildBody, generateOne, savePng, safeBase, SIZES, DEFAULT_MODEL } from './imagegen.mjs'
import { applyProxyDefaults } from '../mcp-jobs/proxy.mjs'

applyProxyDefaults() // 沿用已有代理变量或 AI_BRIDGE_PROXY；都没有就不注入（直连），见 mcp-jobs/proxy.mjs
const defaultCwd = process.env.CODEX_DEFAULT_CWD || process.cwd()
const jobsRoot = resolve(process.env.AI_JOBS_DIR || join(defaultCwd, 'tmp/ai-jobs'))
const spec = process.env.CODEX_ACCOUNTS
const ACCOUNTS = spec ? parseAccounts(spec, homedir()) : [{ name: 'default', home: process.env.CODEX_HOME || join(homedir(), '.codex'), priority: 0, index: 0 }]
const store = stateStore(join(jobsRoot, '_codex_accounts.json'))
const autopause5h = Number(process.env.CODEX_AUTOPAUSE_5H) > 0 ? Number(process.env.CODEX_AUTOPAUSE_5H) : 90
const MAX_N = 8
const RETRIES = 2
const modelCooldownMs = Math.max(1, Number(process.env.CODEX_MODEL_COOLDOWN_MIN) || 10) * 60_000
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))

function prepare(a) {
  if (typeof a.prompt !== 'string' || !a.prompt.trim()) return { error: '`prompt` is required.' }
  const cwd = resolve(a.cwd || defaultCwd)
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return { error: `cwd does not exist: ${cwd}` }
  const size = a.size || 'auto'
  if (!SIZES.includes(size)) return { error: `size must be one of ${SIZES.join(', ')}` }
  const n = a.n === undefined ? 1 : a.n
  if (!Number.isInteger(n) || n < 1 || n > MAX_N) return { error: `n must be an integer 1..${MAX_N}` }
  const imagePaths = (Array.isArray(a.images) ? a.images : []).map((p) => resolve(cwd, p))
  const missing = imagePaths.filter((p) => !existsSync(p))
  if (missing.length) return { error: `image not found: ${missing.join(', ')}` }
  const outDir = resolve(cwd, a.outDir || 'tmp/codex-images')
  return { args: { prompt: a.prompt, cwd, size, n, imagePaths, outDir, name: safeBase(a.name || 'image'), model: a.model, quality: a.quality, background: a.background } }
}

async function execute(a) {
  const body = buildBody(a)
  const tried = new Set()
  const files = []
  const notes = []
  const revised = []
  let used = ''
  for (let i = 1; i <= a.n; i++) {
    const r = await generateWithAccounts({
      accounts: ACCOUNTS, store, body, model: a.model || DEFAULT_MODEL, threshold: autopause5h, cooldownMs: modelCooldownMs,
      generate: (auth, bd) => generateOne(auth, bd, process.env.CODEXIMG_URL ? { url: process.env.CODEXIMG_URL } : {}),
      readAuth: (acct) => readAuth(acct.home), retries: RETRIES, sleep, tried,
      isCancelled: jobCancelled,
      onProgress: (acct, t) => setProgressNote(`image ${i}/${a.n} on ${acct.name}${t > 1 ? ` (retry ${t - 1})` : ''}`),
    })
    notes.push(...r.notes)
    if (r.cancelled) return { text: `cancelled; saved so far:\n${files.join('\n') || '(none)'}`, isError: true }
    if (!r.ok) return { text: scrub(`Image ${i}/${a.n} failed: ${r.message}\n${notes.join('\n')}\nSaved:\n${files.join('\n') || '(none)'}`), isError: true, final: files.join('\n') }
    files.push(savePng(a.outDir, a.name, i, r.b64))
    if (r.revised) revised.push(r.revised)
    used = r.account
  }
  const text = [
    `## Generated images (${files.length})\n${files.join('\n')}`,
    ...(revised.length ? [`## Prompt as the image tool saw it\n${revised.map((x, i) => `${i + 1}. ${x}`).join('\n')}`] : []),
    ...(notes.length ? [`## Notes\n${notes.join('\n')}`] : []),
    `[codeximg] account: ${used}; model: ${a.model || DEFAULT_MODEL}; size: ${a.size}`,
  ].join('\n\n')
  return { text: scrub(text), isError: false, final: files.join('\n') }
}

runBridge({
  name: 'codex-image',
  prefix: 'codeximg',
  version: '0.1.0',
  jobsRoot,
  maxConcurrent: Math.max(1, Number(process.env.CODEXIMG_MAX_CONCURRENT) || 3),
  instructions: 'Generate PNG images directly from a prompt (forced image tool, no agent in between). Call codeximg_start, then codeximg_wait with the job_id; codeximg_result fetches it later.',
  description: 'Generate images from a prompt through the logged-in ChatGPT accounts\' image tool, with no Codex agent in between. The prompt is sent as is. Returns the saved PNG paths.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'Full image prompt, sent unchanged.' },
      cwd: { type: 'string', description: 'Base directory for relative paths. Defaults to the project root.' },
      size: { type: 'string', enum: SIZES, description: 'Default auto.' },
      n: { type: 'integer', minimum: 1, maximum: MAX_N, description: 'How many images (one request each). Default 1.' },
      images: { type: 'array', items: { type: 'string' }, description: 'Reference image paths (absolute or relative to cwd).' },
      outDir: { type: 'string', description: 'Output directory (absolute or relative to cwd). Default tmp/codex-images.' },
      name: { type: 'string', description: 'File name prefix; files are <name>_01.png, ...' },
      quality: { type: 'string', enum: ['low', 'medium', 'high', 'auto'] },
      background: { type: 'string', enum: ['opaque', 'transparent', 'auto'] },
      model: { type: 'string', description: `Chat model that issues the forced tool call. Default ${DEFAULT_MODEL}.` },
    },
    required: ['prompt'],
  },
  prepare,
  execute,
  describe: () => '',
})
