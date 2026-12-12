#!/usr/bin/env node

/**
 * Minimal stdio MCP server for a read-only code audit by Grok (Grok Build CLI,
 * headless `--prompt-file`). Written after ../gemini-mcp; the flags follow
 * ../meeting-room/src/adapters/grok-cli.mjs buildArgs, except that the meeting
 * room turns every tool off while an audit has to read code: here Grok gets
 * read_file, grep and list_dir only (no edit, no shell, no web, no MCP
 * meta-tools, no subagents).
 *
 * Main use: cross-audit of code written by GPT (dsh_run fell back to
 * gpt-6.1-sol, or /codex:rescue), so the reviewer is a different vendor.
 *
 * Grok loads AGENTS.md only in folders the user has trusted, so the nearest
 * AGENTS.md above cwd is passed with --rules. Directories in GROK_DENY_READ
 * (e.g. the project's output/, which holds personal data) get a Read deny rule.
 */

import { existsSync, statSync, writeFileSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { runBridge, spawnLogged, stopChild, currentJobDir } from '../mcp-jobs/jobs.mjs'
import { applyProxyDefaults } from '../mcp-jobs/proxy.mjs'

const SERVER_NAME = 'grok-mcp'
const SERVER_VERSION = '0.2.0'
// CLI id; Grok reports the backend model as grok-4.7-build. `grok models` lists the ids.
const DEFAULT_MODEL = 'grok-4.7'
const DEFAULT_EFFORT = 'high'
const DEFAULT_MAX_TURNS = 80
// Jobs run in the background now, so the timeout only guards against a hung CLI.
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000
const MAX_TIMEOUT_MS = 3 * 60 * 60 * 1000
const OUTPUT_LIMIT = 200_000

applyProxyDefaults() // 默认走本机代理（AI_BRIDGE_PROXY 可改地址或 off 直连），见 mcp-jobs/proxy.mjs
const cliPath = process.env.GROK_CLI_PATH || join(homedir(), '.grok/bin/grok')
const defaultCwd = process.env.GROK_DEFAULT_CWD || process.cwd()
const denyRead = (process.env.GROK_DENY_READ || '').split(',').map((s) => s.trim()).filter(Boolean)
// Absolute, so workers (cwd = their job dir) share it; runBridge passes it on as AI_JOBS_DIR.
const jobsRoot = resolve(process.env.AI_JOBS_DIR || join(defaultCwd, 'tmp/ai-jobs'))
const maxConcurrent = Math.max(1, Number(process.env.GROK_MAX_CONCURRENT) || 1)

// Same as the meeting room (no cross-session memory, no background workflows), plus no
// Claude-compat hooks / MCP servers / skills from ~/.claude inside an audit run.
const GROK_ENV = {
  GROK_MEMORY: '0',
  GROK_WORKFLOWS: '0',
  GROK_CLAUDE_HOOKS_ENABLED: 'false',
  GROK_CLAUDE_MCPS_ENABLED: 'false',
  GROK_CLAUDE_SKILLS_ENABLED: 'false',
}

const READ_ONLY_RULE = '这是只读审计：你只有 read_file、grep、list_dir 三个工具。不要尝试改文件、运行命令或联网；结论写在最后一条回复里，每条给 文件:行号、问题、触发场景。'
const LOGIN_RE = /not signed in|not logged in|grok login|unauthenticated|unauthorized/i

function findAgentsMd(start) {
  const stop = homedir()
  for (let dir = start; ; dir = dirname(dir)) {
    const p = join(dir, 'AGENTS.md')
    if (existsSync(p)) return p
    if (dir === stop || dir === dirname(dir)) return ''
  }
}

function buildArgs({ promptFile, rules, model, effort, cwd, sessionId, maxTurns }) {
  return [
    '--prompt-file', promptFile,
    '--output-format', 'json',
    '--tools', 'read_file,grep,list_dir',
    '--disallowed-tools', 'search_tool,use_tool,Agent',
    '--disable-web-search',
    '--no-subagents',
    '--no-plan',
    '--no-auto-update',
    '--max-turns', String(maxTurns),
    '--cwd', cwd,
    '-m', model,
    '--reasoning-effort', effort,
    '--rules', rules,
    // Grok matches deny rules against real paths (/tmp is /private/tmp on macOS).
    ...denyRead.flatMap((d) => ['--deny', `Read(${existsSync(d) ? realpathSync(d) : resolve(d)}/**)`]),
    ...(sessionId ? ['-r', sessionId] : []),
  ]
}

function runGrok(args, cwd, timeoutMs) {
  return new Promise((resolvePromise) => {
    const child = spawnLogged(cliPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...GROK_ENV } })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const done = (r) => { if (settled) return; settled = true; clearTimeout(timer); resolvePromise(r) }
    child.stdout.on('data', (c) => { stdout += c.toString(); if (stdout.length > OUTPUT_LIMIT) stdout = stdout.slice(-OUTPUT_LIMIT) })
    child.stderr.on('data', (c) => { stderr += c.toString(); if (stderr.length > OUTPUT_LIMIT) stderr = stderr.slice(-OUTPUT_LIMIT) })
    // TERM, then KILL after 5 s; if the pipes still do not close, return without waiting for them.
    const timer = setTimeout(() => {
      timedOut = true
      stopChild(child, () => done({ code: null, timedOut, stdout, stderr: `${stderr}\n(grok did not exit after SIGKILL; stopped waiting)` }))
    }, timeoutMs)
    child.on('close', (code) => done({ code, timedOut, stdout, stderr }))
    child.on('error', (err) => done({ code: -1, timedOut, stdout, stderr: String(err) }))
  })
}

// Grok can exit 0 on errors, so look inside the JSON (same rule as the meeting-room adapter).
function parse(stdout) {
  const objs = []
  try { objs.push(JSON.parse(stdout.trim())) } catch {
    for (const l of stdout.split('\n')) { try { objs.push(JSON.parse(l)) } catch {} }
  }
  const error = objs.find((o) => o?.type === 'error' || o?.is_error || o?.error)
  const final = [...objs].reverse().find((o) => typeof o?.text === 'string')
  return { error, final }
}

function prepare(a) {
  if (typeof a.task !== 'string' || !a.task.trim()) return { error: '`task` is required.' }
  if (!existsSync(cliPath)) return { error: `grok CLI not found at ${cliPath}.` }
  const cwd = resolve(a.cwd || defaultCwd)
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return { error: `cwd does not exist: ${cwd}` }
  return { args: {
    task: a.task,
    cwd,
    timeoutMs: Number.isInteger(a.timeoutMs) ? Math.min(Math.max(a.timeoutMs, 10_000), MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS,
    maxTurns: Number.isInteger(a.maxTurns) ? Math.min(Math.max(a.maxTurns, 2), 200) : DEFAULT_MAX_TURNS,
    model: a.model || DEFAULT_MODEL,
    effort: ['low', 'medium', 'high', 'xhigh'].includes(a.effort) ? a.effort : DEFAULT_EFFORT,
    sessionId: typeof a.sessionId === 'string' && a.sessionId.trim() ? a.sessionId.trim() : undefined,
  } }
}

async function execute({ task, cwd, timeoutMs, maxTurns, model, effort, sessionId }) {
  const agentsMd = findAgentsMd(cwd)
  const rules = [agentsMd ? `项目规矩（${agentsMd}）：\n${readFileSync(agentsMd, 'utf8').trim()}` : '', READ_ONLY_RULE].filter(Boolean).join('\n\n')

  const promptFile = join(currentJobDir(), 'prompt.txt')
  writeFileSync(promptFile, task)
  const started = Date.now()
  const r = await runGrok(buildArgs({ promptFile, rules, model, effort, cwd, sessionId, maxTurns }), cwd, timeoutMs)
  const wallSec = ((Date.now() - started) / 1000).toFixed(1)
  const { error, final } = parse(r.stdout)
  const text = (final?.text || '').trim()
  const failed = r.timedOut || r.code !== 0 || !!error || !text

  const parts = []
  if (r.timedOut) parts.push(`grok timed out after ${timeoutMs} ms.`)
  else if (r.code !== 0) parts.push(`grok exited with code ${r.code}${final?.stopReason ? ` (stopReason: ${final.stopReason})` : ''}.`)
  if (error) parts.push(`grok error: ${String(error.message || error.error?.message || JSON.stringify(error)).slice(0, 600)}`)
  if (failed && LOGIN_RE.test(`${r.stdout}\n${r.stderr}`)) parts.push('Grok is not signed in: run `~/.grok/bin/grok login` in a terminal.')
  parts.push(`## Grok final message\n${text || '(empty)'}`)
  const errLines = r.stderr.split('\n').filter((l) => l.trim())
  if (failed && errLines.length) parts.push(`## stderr (tail)\n${errLines.slice(-20).join('\n')}`)
  const wire = final?.modelUsage ? Object.keys(final.modelUsage).join(', ') : ''
  parts.push([
    `sessionId: ${final?.sessionId || error?.sessionId || '(unknown)'}`,
    `model: ${model}${wire ? ` (backend: ${wire})` : ''}, effort ${effort}; ${final?.num_turns ?? '?'} turns; ${wallSec} s wall${typeof final?.total_cost_usd === 'number' ? `; cost $${final.total_cost_usd.toFixed(4)}` : ''}`,
    final?.usage ? `usage: ${JSON.stringify(final.usage)}` : '',
    '(pass sessionId to ask a follow-up in the same Grok session)',
  ].filter(Boolean).join('\n'))
  return { text: parts.join('\n\n'), isError: failed, final: text }
}

runBridge({
  name: SERVER_NAME,
  prefix: 'grok',
  version: SERVER_VERSION,
  jobsRoot,
  maxConcurrent,
  instructions: 'Read-only code audit by Grok, mainly when the code was written by GPT. Audits take minutes: call grok_start (give cwd explicitly), then grok_wait with the job_id until it returns the result; grok_result fetches it later, even after an MCP restart.',
  description: [
    'Read-only code audit by Grok (Grok Build CLI, default model grok-4.7, effort high, web search off). Main use: cross-audit of code that GPT wrote (dsh_run fell back to gpt-6.1-sol, or /codex:rescue), so the reviewer is a different vendor.',
    'Grok runs in cwd with read_file, grep and list_dir only: it cannot edit files, run commands, browse, use MCP tools or spawn subagents. The nearest AGENTS.md above cwd is passed as rules; GROK_DENY_READ directories are blocked.',
    'Write the task as a complete brief, e.g. "对照 <PLAN/REPORT 路径> 审 <原型目录>，每条给文件:行号、问题、触发场景". Returns Grok\'s final message and a sessionId for follow-ups.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'The full audit brief for Grok.' },
      cwd: { type: 'string', description: 'Absolute directory Grok works in (it can read below it). Defaults to the project root.' },
      model: { type: 'string', description: 'Grok model id. Default grok-4.7 (backend grok-4.7-build); grok-4.7-build-fast is faster at 2x price.' },
      effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh'], description: 'Reasoning effort. Default high.' },
      sessionId: { type: 'string', description: 'Resume an earlier Grok session (from a previous result).' },
      maxTurns: { type: 'integer', minimum: 2, maximum: 200, description: 'Agent turn cap (each tool call is a turn). Default 80.' },
      timeoutMs: { type: 'integer', minimum: 10000, maximum: MAX_TIMEOUT_MS, description: 'Hard stop for a hung CLI. Defaults to 3600000 (60 min).' },
    },
    required: ['task'],
  },
  prepare,
  execute,
})
