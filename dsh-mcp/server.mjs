#!/usr/bin/env node

/**
 * Minimal stdio MCP server for delegating one task to DeepSeek Harness.
 *
 * The server intentionally uses DSH's headless profile instead of the Web
 * API. This keeps the MCP process independent from the Web UI's short-lived
 * bootstrap cookie and never places a DSH credential in Codex config.
 *
 * Calls run as background jobs (../mcp-jobs/jobs.mjs): dsh_start / _wait /
 * _result / _cancel, dsh_run = start + one wait.
 *
 * v0.8.0: the run loop (error classes, total deadline, outage waits, lineage.json) lives in
 * ./dsh-core.mjs; this file only holds configuration and the tool registration.
 * AUDIT §3 fix (2026-10-26): cancelGraceMs lets the executor save lineage.json and its cancel
 * result before the worker exits.
 * v0.8.1 (2026-10-26): explicitOnly models (terra, luna) and the noFallback option for model tests.
 * v0.9.0 (2026-10-27): the automatic chain is DeepSeek only (sol is explicitOnly too); when it gives
 * up, the job hands over to Codex gpt-6.1-terra through the Codex bridge (codex-handoff.mjs) and
 * waits for it; no more outage waits. codexFallback: false switches that off.
 * v0.10.0 (2026-10-27): DeepSeek attempts also get profile/deepseek.yml (prompt rules, unused tools
 * off); optional reasoningEffort for DeepSeek (default unchanged).
 */

import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runBridge } from '../mcp-jobs/jobs.mjs'
import { CODEX_EFFORT, CODEX_MODEL, CODEX_SANDBOX, JOB_ID_PATTERN, REASONING_EFFORTS, createExecutor } from './dsh-core.mjs'
import { createCodexClient } from './codex-handoff.mjs'

const SERVER_NAME = 'dsh-mcp'
const SERVER_VERSION = '0.10.0'

// Fallback order. Each entry is a `--patch` overlay in ./models that only sets
// agent-default-model; providers and credentials live in $DSH_HOME's headless profile.
const MODELS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'models')
const MODELS = [
  // three deepseek-v4.1-flash channels on the workbuddy provider,
  // tried in order cn (original) → global free → global sg. Each channel is a separate quota,
  // so a failure moves straight to the next channel; only sg (last DeepSeek) retries once.
  // gpt-6.1-sol (via DSH's own provider, not Codex) takes over only after all three fail.
  // glm-5.3-flash (dropped 10-24), deepseek-v4-pro and gpt-6-luna are not used.
  // deepseek-v4.1-flash-auto (upstream three-in-one routing over the
  // same three channels) goes first with one retry; the single channels stay as backup in case
  // the upstream routing itself breaks.
  { id: 'deepseek-v4.1-flash-auto', file: 'auto_deepseek-v4.1-flash.yml', attempts: 2 },
  { id: 'deepseek-v4.1-flash', file: 'cn_deepseek-v4.1-flash.yml', attempts: 1 },
  { id: 'deepseek-v4.1-flash-free', file: 'global_deepseek-v4.1-flash.yml', attempts: 1 },
  { id: 'deepseek-v4.1-flash-sg', file: 'global_deepseek-v4.1-flash-sg.yml', attempts: 2 },
  // DeepSeek's official API (deepseek-official provider, paid balance)
  // sits after the workbuddy channels and before sol, but only outside 北京时间 weekday 9:00-18:00
  // (holidays in holidays_cn.json count as off-peak). In peak hours it is always skipped, even when
  // passed as `model` (Astra 10-26 P1-8: the user's rule is a hard constraint).
  // in peak hours it still runs once every other DeepSeek model has failed.
  { id: 'deepseek-official-flash', file: 'official_deepseek-flash.yml', attempts: 1, offPeakOnly: true },
  // terra and luna run only when named
  // as `model`; they are never part of the automatic chain (explicitOnly). A named explicitOnly model
  // falls back to the normal chain unless noFallback is set.
  // GPT models never run through DSH by default;
  // sol leaves the automatic chain (explicitOnly, kept for model tests). After the DeepSeek chain the
  // job goes to Codex gpt-6.1-terra instead (codex-handoff.mjs).
  { id: 'gpt-6.1-sol', file: 'gpt-6.1-sol.yml', attempts: 1, explicitOnly: true },
  { id: 'gpt-6.1-terra', file: 'gpt-6.1-terra.yml', attempts: 1, explicitOnly: true },
  { id: 'gpt-6-luna', file: 'gpt-6-luna.yml', attempts: 1, explicitOnly: true },
]
const HOLIDAYS_FILE = join(dirname(fileURLToPath(import.meta.url)), 'holidays_cn.json')
// v0.10.0: DeepSeek-only patch layer (system prompt suffix, unused tools off). Deleting the file
// restores the v0.9 prompt and tools; gpt-* models never get it.
const DEEPSEEK_PATCH = join(dirname(fileURLToPath(import.meta.url)), 'profile', 'deepseek.yml')

// Total deadline of one job across all models, retries and outage waits (planner passes 90 min for code jobs).
const DEFAULT_TIMEOUT_MS = 40 * 60 * 1000
const MAX_TIMEOUT_MS = 3 * 60 * 60 * 1000
// On cancel: after the CLI groups are gone, the executor gets this long to write lineage.json and its
// "DSH cancelled." result (with the footer) before the worker exits (jobs.mjs cancelGraceMs).
// v0.9.0: 15 s, so a cancel can also stop a codex fallback job and see it end (AUDIT 自动转Codex P1-3).
const CANCEL_GRACE_MS = 15_000
const DEFAULT_OUTPUT_LIMIT = 80_000
const MAX_OUTPUT_LIMIT = 200_000

// Defaults: DSH source checkout at `~/dsh`, run with the current Node; override via env.
const dshRoot = process.env.DSH_ROOT || join(homedir(), 'dsh')
const nodePath = process.env.DSH_NODE_PATH || process.execPath
const cliPath = process.env.DSH_CLI_PATH || join(dshRoot, 'apps/cli/lib/bin.js')
const defaultCwd = process.env.DSH_DEFAULT_CWD || process.cwd()
// Absolute, so workers (cwd = their job dir) share it; runBridge passes it on as AI_JOBS_DIR.
const jobsRoot = resolve(process.env.AI_JOBS_DIR || join(defaultCwd, 'tmp/ai-jobs'))
const maxConcurrent = Math.max(1, Number(process.env.DSH_MAX_CONCURRENT) || 2)
// The Codex fallback starts the Codex bridge exactly as this project's .mcp.json does (accounts env included).
const codexMcpConfig = resolve(process.env.DSH_CODEX_MCP_CONFIG || join(defaultCwd, '.mcp.json'))
// Workers run with cwd = their job dir; hand them the path resolved here (AUDIT 自动转Codex P2-6).
process.env.DSH_CODEX_MCP_CONFIG = codexMcpConfig

function logDiagnostic(message) {
  process.stderr.write(`[${SERVER_NAME}] ${message}\n`)
}

function clampInteger(value, fallback, minimum, maximum) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`must be an integer between ${String(minimum)} and ${String(maximum)}`)
  }
  return value
}

function validateDirectory(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    throw new Error('cwd must be a non-empty absolute path')
  }
  if (!candidate.startsWith('/')) {
    throw new Error('cwd must be an absolute macOS path')
  }
  const path = resolve(candidate)
  let stat
  try {
    stat = statSync(path)
  } catch {
    throw new Error(`cwd does not exist: ${path}`)
  }
  if (!stat.isDirectory()) throw new Error(`cwd is not a directory: ${path}`)
  return path
}

function validateConfiguration() {
  for (const [label, path] of [['DSH_NODE_PATH', nodePath], ['DSH_CLI_PATH', cliPath]]) {
    if (!existsSync(path)) throw new Error(`${label} does not exist: ${path}`)
    if (!statSync(path).isFile()) throw new Error(`${label} is not a file: ${path}`)
  }
  if (!existsSync(dshRoot) || !statSync(dshRoot).isDirectory()) {
    throw new Error(`DSH_ROOT is not a directory: ${dshRoot}`)
  }
}

function prepare(argumentsValue) {
  if (argumentsValue === null || typeof argumentsValue !== 'object' || Array.isArray(argumentsValue)) {
    return { error: 'dsh arguments must be an object' }
  }
  const task = argumentsValue.task
  if (typeof task !== 'string' || task.trim().length === 0) return { error: 'task must be a non-empty string' }
  if (task.length > 200_000) return { error: 'task is too long (maximum 200000 characters)' }
  try {
    const cwd = validateDirectory(argumentsValue.cwd === undefined ? defaultCwd : argumentsValue.cwd)
    const timeoutMs = clampInteger(argumentsValue.timeoutMs, DEFAULT_TIMEOUT_MS, 1_000, MAX_TIMEOUT_MS)
    const outputLimit = clampInteger(argumentsValue.maxOutputChars, DEFAULT_OUTPUT_LIMIT, 1_000, MAX_OUTPUT_LIMIT)
    validateConfiguration()
    if (argumentsValue.model !== undefined && !MODELS.some(m => m.id === argumentsValue.model)) {
      return { error: `unknown model: ${String(argumentsValue.model)}` }
    }
    const noFallback = argumentsValue.noFallback
    if (noFallback !== undefined && typeof noFallback !== 'boolean') return { error: 'noFallback must be a boolean' }
    if (noFallback === true && argumentsValue.model === undefined) return { error: 'noFallback needs model' }
    const codexFallback = argumentsValue.codexFallback
    if (codexFallback !== undefined && typeof codexFallback !== 'boolean') return { error: 'codexFallback must be a boolean' }
    const parentJobId = argumentsValue.parentJobId
    if (parentJobId !== undefined && (typeof parentJobId !== 'string' || !JOB_ID_PATTERN.test(parentJobId))) {
      return { error: `parentJobId must be a dsh job_id like dsh-20261026-101500-abcdef, got: ${String(parentJobId).slice(0, 80)}` }
    }
    const reasoningEffort = argumentsValue.reasoningEffort
    if (reasoningEffort !== undefined && !REASONING_EFFORTS.includes(reasoningEffort)) {
      return { error: `reasoningEffort must be one of ${REASONING_EFFORTS.join(', ')}, got: ${String(reasoningEffort).slice(0, 40)}` }
    }
    return { args: { task, cwd, timeoutMs, outputLimit, model: argumentsValue.model, ...(noFallback ? { noFallback: true } : {}), ...(codexFallback === false ? { codexFallback: false } : {}), ...(parentJobId ? { parentJobId } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) } }
  } catch (error) {
    return { error: `dsh rejected: ${error instanceof Error ? error.message : String(error)}` }
  }
}

const execute = createExecutor({
  nodePath, cliPath, modelsDir: MODELS_DIR, models: MODELS, holidaysFile: HOLIDAYS_FILE, jobsRoot, deepseekPatch: DEEPSEEK_PATCH,
  log: logDiagnostic,
  codex: () => createCodexClient({ jobsRoot, mcpConfigPath: codexMcpConfig, log: logDiagnostic }),
})

runBridge({
  name: SERVER_NAME,
  prefix: 'dsh',
  version: SERVER_VERSION,
  jobsRoot,
  maxConcurrent,
  instructions: 'Bounded delegation to the local DeepSeek Harness; provide cwd explicitly for the active project. Code tasks take minutes: call dsh_start, then dsh_wait with the job_id until it returns the result; dsh_result fetches it later, even after an MCP restart.',
  description: `Run one task in DeepSeek Harness (headless profile), with Codex as the automatic fallback. Models are tried in order ${MODELS.filter(m => !m.explicitOnly).map(m => m.id).join(' → ')}, starting from \`model\` if given; ${MODELS.filter(m => m.explicitOnly).map(m => m.id).join(', ')} run only when named as \`model\` (model tests; then the chain above follows unless noFallback). When the DeepSeek chain gives up (every model failed, an error that is not an upstream fault, or DSH would not start), the same job hands the task to Codex (model ${CODEX_MODEL}, reasoningEffort ${CODEX_EFFORT}, sandbox ${CODEX_SANDBOX}, same cwd) through the Codex bridge and its account scheduler, with a note on where DeepSeek failed; the dsh job ends only when that codex job ends, and its result names the codex job_id. No handoff with noFallback: true, codexFallback: false, on cancel (a running codex job is cancelled too) or once timeoutMs is reached; it also needs at least 5 minutes of budget left. Failures are classified from DSH's structured error codes: transient upstream faults (stream break, Account selection timed out, no_healthy_account, 5xx, 429, network) retry the same model up to its attempts (auto and sg retry once after 15 s) and then move on; quota and credential errors, and a channel the upstream refuses (11128 "unapproved channel", sent as 400 content_blocked), move on to the next model at once (credential problems are named in the reply); any other error ends the DeepSeek part. deepseek-official-flash (paid) runs on Beijing weekdays 9:00-18:00 only after every other DeepSeek model of the round has failed (named as \`model\` in those hours it moves to the end of the chain; with noFallback it is skipped). Only without the Codex fallback (codexFallback: false or noFallback), a quick whole-chain outage waits about 10 then 20 minutes and runs the chain again. timeoutMs is one fixed deadline for the whole job, Codex included: nothing new starts after it, a running attempt is stopped at it. A later model resumes the same DSH session when work had started. Pass parentJobId when this job continues an earlier dsh job so its authors are inherited. Every job result (final.md) ends with exactly one line "[dsh-mcp] model: …; families: …; authors: …; attempts: …; skipped: …[; codex: <codex job_id>]"; in the tool reply the job layer adds a "[dsh-mcp] job_id: …" line after it (and "Other jobs: …" when waiting on several), so find the line by its prefix. A rejected call that ran no model has no such line. families containing gpt means GPT wrote part of the code (always so after a Codex handoff); unknown means some author is not known (treat it like gpt). DSH and Codex may read and modify files in cwd and may run commands according to their own permissions. Pass the absolute project path in cwd when the task should run outside the MCP default directory.`,
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'The complete task for DSH to execute.' },
      cwd: { type: 'string', description: 'Absolute macOS project directory. Defaults to the MCP server working directory.' },
      model: { type: 'string', enum: MODELS.map(m => m.id), description: 'Model to try first. Defaults to deepseek-v4.1-flash-auto.' },
      timeoutMs: { type: 'integer', minimum: 1000, maximum: MAX_TIMEOUT_MS, description: 'Fixed total deadline in milliseconds for the whole job (all models, retries, resumes, outage waits and the Codex fallback). Defaults to 2400000 (40 min); use 5400000 (90 min) for code tasks.' },
      noFallback: { type: 'boolean', description: 'Only with model: never move on to another model (and no Codex fallback); if the named model fails, the job fails. For model tests.' },
      codexFallback: { type: 'boolean', description: `Default true: when the DeepSeek chain gives up, hand the task to Codex ${CODEX_MODEL} in the same job. false: no handoff (the job fails as before, with the old outage waits).` },
      parentJobId: { type: 'string', pattern: '^dsh-\\d{8}-\\d{6}-[0-9a-f]{6}$', description: 'Optional job_id of the dsh job this one continues (e.g. a "接着做" task); its authors and families are inherited into this job\'s lineage.json and footer.' },
      reasoningEffort: { type: 'string', enum: REASONING_EFFORTS, description: 'Optional reasoning effort for DeepSeek models (default: unchanged, the provider default of the headless profile, which is high). DeepSeek has no medium: it is sent as high. Does not apply to gpt-* models or to the Codex fallback (always high).' },
      maxOutputChars: { type: 'integer', minimum: 1000, maximum: MAX_OUTPUT_LIMIT, description: 'Maximum returned output characters. Defaults to 80000.' },
    },
    required: ['task'],
  },
  prepare,
  execute,
  cancelGraceMs: CANCEL_GRACE_MS,
})
