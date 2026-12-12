#!/usr/bin/env node

/**
 * Relay image MCP ("外援", IM1): codeximgr_start / _wait / _result / _cancel / _run.
 * Same arguments and result text as codeximg_start (image-server.mjs), but sends the prompt to the
 * OpenAI-compatible relay's standard image endpoints (relay-images.mjs) with one key file.
 * CODEXIMG_RELAY_URL and CODEXIMG_RELAY_KEY_FILE must both be set; there is no default relay.
 * Own slot pool (prefix codeximgr, default 20), independent of codeximg's 3. Started on demand by
 * scripts through ../mcp-jobs/call.mjs; not registered in .mcp.json.
 */

import { existsSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runBridge, jobCancelled, setProgressNote } from '../mcp-jobs/jobs.mjs'
import { savePng, safeBase, SIZES } from './imagegen.mjs'
import { relayConfig, readKey, pickModel, scrubKey, generateRelay } from './relay-images.mjs'

const defaultCwd = process.env.CODEX_DEFAULT_CWD || process.cwd()
const jobsRoot = resolve(process.env.AI_JOBS_DIR || join(defaultCwd, 'tmp/ai-jobs'))
const MAX_N = 8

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

/** Exported for tests: `fetchImpl` and `env` are injectable. */
export async function executeRelay(a, { env = process.env, fetchImpl = fetch, isCancelled = jobCancelled, note = setProgressNote } = {}) {
  const cfg = relayConfig(env)
  const model = pickModel(a.model, cfg.model)
  if (!cfg.url) return { text: 'relay not configured: set CODEXIMG_RELAY_URL (no default relay)', isError: true }
  if (!cfg.keyFile) return { text: 'relay not configured: set CODEXIMG_RELAY_KEY_FILE (no default key file)', isError: true }
  const key = readKey(cfg.keyFile)
  if (!key) return { text: `relay key file missing or empty: ${cfg.keyFile}`, isError: true }
  const ctl = new AbortController()
  const poll = setInterval(() => { if (isCancelled()) ctl.abort() }, 1000)
  note(`${a.n} image(s) on relay (${model})`)
  const t0 = Date.now()
  let r
  try {
    r = await generateRelay(a, { url: cfg.url, model, key }, { fetchImpl, signal: ctl.signal, timeoutMs: Number(env.CODEXIMG_RELAY_TIMEOUT_MS) || 600_000 })
  } finally { clearInterval(poll) }
  if (isCancelled()) return { text: 'cancelled; saved so far:\n(none)', isError: true }
  if (!r.ok) return { text: scrubKey(`Relay request failed (${r.kind}): ${r.message}\nSaved:\n(none)\n\n[codeximg] backend: relay; model: ${model}; size: ${a.size}`, key), isError: true }
  const files = r.b64s.slice(0, a.n).map((b64, i) => savePng(a.outDir, a.name, i + 1, b64))
  const notes = [`relay ${Math.round((Date.now() - t0) / 1000)} s` + (r.usage ? `; tokens in ${r.usage.input_tokens ?? '?'} out ${r.usage.output_tokens ?? '?'}` : '')]
  if (files.length < a.n) notes.push(`relay returned ${files.length}/${a.n} images`)
  const text = [
    `## Generated images (${files.length})\n${files.join('\n')}`,
    // The relay's image endpoints do not rewrite prompts (no revised_prompt): the prompt is shown as sent.
    `## Prompt as the image tool saw it (中转原样)\n${files.map((_, i) => `${i + 1}. ${a.prompt}`).join('\n')}`,
    `## Notes\n${notes.join('\n')}`,
    `[codeximg] backend: relay; model: ${model}; size: ${a.size}`,
  ].join('\n\n')
  return { text: scrubKey(text, key), isError: false, final: files.join('\n') }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  const max = Math.max(1, Number(process.env.CODEXIMG_RELAY_MAX_CONCURRENT) || 20)
  runBridge({
    name: 'codex-image-relay',
    prefix: 'codeximgr',
    version: '0.1.0',
    jobsRoot,
    maxConcurrent: max,
    instructions: 'Relay image generation (on-demand helper for codex-image). Call codeximgr_start, then codeximgr_wait with the job_id; codeximgr_result fetches it later.',
    description: 'Generate images from a prompt through an explicitly configured OpenAI-compatible relay (CODEXIMG_RELAY_URL; gpt-image-2, standard images API). The prompt is sent as is. Returns the saved PNG paths.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Full image prompt, sent unchanged.' },
        cwd: { type: 'string', description: 'Base directory for relative paths. Defaults to the project root.' },
        size: { type: 'string', enum: SIZES, description: 'Default auto.' },
        n: { type: 'integer', minimum: 1, maximum: MAX_N, description: 'How many images (all in one request). Default 1.' },
        images: { type: 'array', items: { type: 'string' }, description: 'Reference image paths (absolute or relative to cwd).' },
        outDir: { type: 'string', description: 'Output directory (absolute or relative to cwd). Default tmp/codex-images.' },
        name: { type: 'string', description: 'File name prefix; files are <name>_01.png, ...' },
        quality: { type: 'string', enum: ['low', 'medium', 'high', 'auto'] },
        background: { type: 'string', enum: ['opaque', 'transparent', 'auto'] },
        model: { type: 'string', description: 'Used only when it is a gpt-image-* model; default from CODEXIMG_RELAY_MODEL (gpt-image-2).' },
      },
      required: ['prompt'],
    },
    prepare,
    execute: (a) => executeRelay(a),
    title: (a) => `relay ${a.name}`,
    describe: () => '',
  })
}
