#!/usr/bin/env node

/**
 * ai-team-mcp: Unified Multi-Model Orchestration MCP Server & Worker Entrypoint.
 *
 * Works across BOTH:
 *   1. Antigravity 2.0 Desktop (exposes 4 core orchestration tools + native Side-Pane / Sidebar MCP App `ui://ai-team/board.html`)
 *   2. Claude Code / Codex CLI (automatically hides UI-only tools, exposing only the 4 clean orchestration tools)
 *
 * Core Tools:
 *   - delegate_task : Dispatch 1 or N tasks across `claude`, `codex`, `astra`, `grok`, `dsh`
 *   - task_wait     : Wait up to 150s (`mode: "all" | "any"`, safely under AGY's 180s MCP timeout)
 *   - task_status   : Inspect job(s) + changedFiles, or `{}` for live multi-account 5h/7d quotas
 *   - task_cancel   : Terminate queued/running job process groups cleanly
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runBridge, readJson, writeJsonAtomic, lockPrimitivesForTests } from '../mcp-jobs/jobs.mjs'
import { applyProxyDefaults } from '../mcp-jobs/proxy.mjs'
import { findRoots, listJobIds, bridgeOf, projectOf, JOB_ID, ROOTS_REG } from '../mcp-jobs/job-roots.mjs'
import { who, ticket, summary, modelOf, one } from '../mcp-jobs/job-cards.mjs'
import { steps as parseLogSteps } from '../mcp-jobs/job-steps.mjs'
import { createTeamRuntime, VALID_SEATS, VALID_MODES } from './runners.mjs'
import { removeIsolatedWorktree, resolveGitRepo } from './worktree.mjs'
import { shortAccountName, scrub } from '../claude-mcp/accounts.mjs'

applyProxyDefaults()

const SERVER_NAME = 'ai-team'
const SERVER_VERSION = '1.0.0'
const DEFAULT_PROTOCOL_VERSION = '2024-11-05'
const APP_URI = 'ui://ai-team/board.html'
const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT_PATH = fileURLToPath(import.meta.url)
const WAIT_CLI_PATH = join(HERE, 'wait-cli.mjs')
const BOARD_HTML_PATH = process.env.AI_TEAM_BOARD_HTML || join(HERE, 'board-app.html')

const WAIT_DEFAULT_SEC = 150
const WAIT_MAX_SEC = 150
const PROGRESS_EVERY_MS = 15_000
const KEEP_DAYS = 14
const SPAWN_GRACE_MS = Number(process.env.AI_JOBS_SPAWN_GRACE_MS) || 30_000
const HALF_LOCK_MS = 10_000
const LOST_RECHECK_MS = 10 * 60_000
const TERMINAL = new Set(['done', 'failed', 'cancelled', 'lost'])
const RESTARTABLE = new Set(['failed', 'cancelled', 'lost'])
const NON_UI_CLIENTS = /^(?:claude-code|claude|codex|codex-cli|meeting-room)$/i

// Board step reads: at most this many bytes of stdout.log and this many steps per poll.
const STEP_WINDOW_BYTES = 2 * 1024 * 1024
const STEP_BATCH = 160
const STEP_TEXT_MAX = 3000

const MAX_CONCURRENT_BY_PREFIX = {
  claude: Math.max(1, Number(process.env.CLAUDE_MAX_CONCURRENT) || 6),
  codex: Math.max(1, Number(process.env.CODEX_MAX_CONCURRENT) || 8),
  grok: Math.max(1, Number(process.env.GROK_MAX_CONCURRENT) || 2),
  dsh: Math.max(1, Number(process.env.DSH_MAX_CONCURRENT) || 10),
}

// ============================================================================
// 2. Process & Lock Helpers (matching mcp-jobs/jobs.mjs protocol byte-for-byte)
// ============================================================================
const { createLock, removeDeadLock, lockInfo } = lockPrimitivesForTests
const newToken = () => `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function fmtSec(ms) {
  const s = Math.max(0, Math.round(ms / 1000))
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

function procStart(pid) {
  try {
    return execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch { return '' }
}

function sameProcess(pid, start) {
  if (!pidAlive(pid)) return false
  if (!start) return true
  const now = procStart(pid)
  return now ? now === start : pidAlive(pid)
}

function groupExists(pgid) {
  try { process.kill(-pgid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

function groupAlive(pgid, start) {
  if (!groupExists(pgid)) return false
  if (start && pidAlive(pgid)) {
    const now = procStart(pgid)
    if (now && now !== start) return false
  }
  return true
}

function readGroups(dir, st) {
  const out = new Map()
  for (const g of st?.childGroups || []) if (Number.isInteger(g)) out.set(g, '')
  let raw = ''
  try { raw = readFileSync(join(dir, 'cli-groups'), 'utf8') } catch {}
  for (const line of raw.split('\n')) {
    const m = /^(\d+)\s*(.*)$/.exec(line.trim())
    if (m) out.set(Number(m[1]), m[2].trim())
  }
  return [...out].map(([pgid, start]) => ({ pgid, start }))
}

function stopGroupsSync(groups, termMs = 4_000, killMs = 3_000) {
  let live = groups.filter((g) => groupAlive(g.pgid, g.start)).map((g) => g.pgid)
  for (const [sig, ms] of [['SIGTERM', termMs], ['SIGKILL', killMs]]) {
    if (!live.length) return []
    for (const g of live) { try { process.kill(-g, sig) } catch {} }
    const end = Date.now() + ms
    for (;;) {
      live = live.filter(groupExists)
      if (!live.length || Date.now() >= end) break
      sleepSync(100)
    }
  }
  return live
}

function textResult(text, isError = false, structuredContent = undefined) {
  return {
    content: [{ type: 'text', text }],
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    ...(isError ? { isError: true } : {}),
  }
}

// ============================================================================
// 3. Tool Definitions (Core 4 + AGY Side-Pane MCP App)
// ============================================================================
const TASK_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    seat: {
      type: 'string',
      enum: VALID_SEATS,
      description: 'Target specialist seat: "claude" (Opus 5.5 coder, default effort medium; pass "high" for hard problems), "codex" (writes & image relay on cheap gpt-6.2-sol; read-only audits on gpt-6.3-astra), "astra" (gpt-6.3-astra read-only gate), "grok" (grok-4.7 xhigh read-only red-team), or "dsh" (deepseek-v4.1-flash-auto 0-quota scout/batch).',
    },
    task: {
      type: 'string',
      description: 'Complete self-contained task or audit brief (include target file paths, requirements, and verification command).',
    },
    mode: {
      type: 'string',
      enum: VALID_MODES,
      description: 'Execution isolation: "workspace-write" (default for claude/codex/dsh), "read-only" (mandatory for astra/grok and all audits/scouts), or "worktree" (isolated detached git worktree for parallel code writers).',
    },
    account: {
      type: 'string',
      description: 'Account policy for claude (acc1/acc2/acc3) or codex/astra (acc1/acc2). Defaults to "auto" (optimal reset window & lowest utilization). Pass a named account to pin strictly without fallback.',
    },
    model: {
      type: 'string',
      description: 'Optional model override (defaults: claude -> claude-opus-5-5, codex -> gpt-6.2-sol for writes / gpt-6.3-astra for read-only, astra -> gpt-6.3-astra, grok -> grok-4.7, dsh -> deepseek-v4.1-flash-auto).',
    },
    effort: {
      type: 'string',
      enum: ['low', 'medium', 'high', 'xhigh', 'max'],
      description: 'Reasoning effort ("ultra" is hard-blocked; "max" only for read-only codex/astra on hard problems). Defaults: claude="medium" (pass "high" for hard coding/debugging), codex="high" (use "medium" for routine audits), astra="xhigh", grok="xhigh", dsh="high".',
    },
    cwd: {
      type: 'string',
      description: 'Absolute working directory. Defaults to active project root.',
    },
    sessionId: {
      type: 'string',
      description: 'Optional sessionId from a previous job to resume conversation (auto-pinned to its owning account). Claude: if the session has been idle longer than the 55m 1h-cache TTL, a fresh session starts instead with a compact handoff (first task, changed files, last conclusion) and, unless a named account is pinned, may run on any healthy account; pass `forceResume: true` to resume it anyway. Without sessionId, Claude starts a fresh session by default (directory-wide auto hot-resume is off unless CLAUDE_AUTO_HOT_RESUME=1).',
    },
    freshSession: {
      type: 'boolean',
      description: 'When true (claude only), bypass automatic 55m hot-cache session reuse (when CLAUDE_AUTO_HOT_RESUME=1) and start a brand-new session.',
    },
    forceResume: {
      type: 'boolean',
      description: 'When true (claude only), force raw --resume of an explicit sessionId even when its 55m 1h-cache TTL has expired.',
    },
    auditOfJobId: {
      type: 'string',
      description: 'When dispatching a review/audit of an earlier writer job, pass its job_id here to enforce heterogeneous cross-vendor audit rules in hardware.',
    },
    auditOfJobIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Multiple writer job_ids being audited.',
    },
    images: {
      type: 'array',
      items: { type: 'string' },
      description: 'Optional reference image paths (supported by claude and codex).',
    },
    idempotencyKey: {
      type: 'string',
      description: 'Optional deduplication key; returns existing active/completed job instead of re-spawning.',
    },
    maxTurns: {
      type: 'integer',
      minimum: 2,
      maximum: 200,
      description: 'Optional turn cap (claude / grok).',
    },
    timeoutMs: {
      type: 'integer',
      minimum: 10000,
      maximum: 10800000,
      description: 'Hard CLI deadline in ms (default 60 min; 40 min for dsh).',
    },
  },
  required: ['seat', 'task'],
}

const CORE_TOOLS = [
  {
    name: 'delegate_task',
    description: [
      'Dispatch one task (or a parallel batch via `tasks: [...]`) to the local multi-model specialist team (`claude`, `codex`, `astra`, `grok`, `dsh`) and immediately return `job_id`(s).',
      'Enforces read-only hardware locks on `astra`/`grok`, blocks `ultra` effort (and `max` outside read-only codex/astra), supports `mode: "worktree"` parallel git isolation, and blocks same-vendor self-audits via `auditOfJobId`.',
      `After dispatching: for short tasks (<2.5 min) call \`task_wait\`; in Antigravity Desktop for long coding/audit tasks (>2.5 min), run \`node "${WAIT_CLI_PATH}" <job_id...>\` via \`run_command(WaitMsBeforeAsync: 500)\` and end your turn for 0-token automatic wakeup.`,
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        ...TASK_ITEM_SCHEMA.properties,
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 12,
          items: TASK_ITEM_SCHEMA,
          description: 'Optional batch of tasks to dispatch concurrently in one call.',
        },
      },
    },
  },
  {
    name: 'task_wait',
    description: `Wait up to ${WAIT_MAX_SEC}s (default ${WAIT_DEFAULT_SEC}s, safely below Antigravity's 180s MCP cutoff) for one or more delegated jobs. Use \`mode: "all"\` (default) to wait until every listed job finishes, or \`mode: "any"\` to return as soon as the first finishes.`,
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Single job_id to wait on.' },
        job_ids: { type: 'array', items: { type: 'string' }, description: 'Multiple job_ids to wait on.' },
        mode: { type: 'string', enum: ['all', 'any'], description: 'Default "all" (wait for all listed jobs); "any" returns when first finishes.' },
        timeoutSec: { type: 'integer', minimum: 1, maximum: WAIT_MAX_SEC, description: `Max seconds to block (1..${WAIT_MAX_SEC}, default ${WAIT_DEFAULT_SEC}).` },
      },
    },
  },
  {
    name: 'task_status',
    description: 'Non-blocking inspection. Pass `job_id` / `job_ids` to get live progress or final output + `changedFiles` + `sessionId` + `lineage`. Call with `{}` (no arguments) to inspect live multi-account 5h/7d quotas and recent jobs across Claude, Codex, Grok, and DSH.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Optional job_id to inspect.' },
        job_ids: { type: 'array', items: { type: 'string' }, description: 'Optional list of job_ids to inspect.' },
      },
    },
  },
  {
    name: 'task_cancel',
    description: 'Cancel one or more queued or running jobs (cleanly terminates CLI process groups and frees account slots).',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Single job_id to cancel.' },
        job_ids: { type: 'array', items: { type: 'string' }, description: 'Multiple job_ids to cancel.' },
      },
    },
  },
]

const UI_TOOLS = [
  {
    name: 'open_ai_team_board',
    title: 'AI Team',
    description: 'Open the live AI Team side-pane dashboard showing Claude/Codex multi-account 5h & 7d quotas, running specialist tasks, step timelines, and changed files.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string', enum: ['all', 'running', 'failed'], description: 'Optional initial filter.' },
        job_id: { type: 'string', description: 'Optional job_id to focus.' },
      },
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
        visibility: ['model', 'app'],
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'AI Team' },
          { type: 'global', title: 'AI Team' },
        ],
      },
    },
  },
  {
    name: 'ai_team_app_poll',
    title: 'Poll AI Team Board Data',
    description: 'App-only endpoint returning live account quotas, job list, and incremental step timeline.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string' },
        project: { type: 'string', description: 'Only jobs of this project name.' },
        account: { type: 'string', description: 'Only jobs of this account key (`claude:acc1`, `codex:acc2`, `grok`, `dsh`).' },
        selectedRoot: { type: 'string' },
        selectedJobId: { type: 'string' },
        stepOffset: { type: 'integer', minimum: 0 },
      },
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'ai_team_app_cancel',
    title: 'Cancel Job From Board',
    description: 'App-only endpoint to cancel a running/queued job.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        root: { type: 'string' },
      },
      required: ['job_id'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
]

function toolsForClient(clientName = '') {
  if (NON_UI_CLIENTS.test(String(clientName || '').trim())) {
    return CORE_TOOLS
  }
  return [...CORE_TOOLS, ...UI_TOOLS]
}

function resourcesList() {
  return [
    {
      uri: APP_URI,
      name: 'AI Team Dashboard',
      description: 'Live multi-account quota monitor and delegated specialist task timeline.',
      mimeType: 'text/html;profile=mcp-app',
      _meta: { ui: { prefersBorder: false } },
    },
  ]
}

function readBoardHtml() {
  try {
    return readFileSync(BOARD_HTML_PATH, 'utf8')
  } catch {
    return '<!doctype html><html><body><p>AI Team board HTML not found.</p></body></html>'
  }
}

const WEB_BOARD_HINT = `Web Dashboard: http://127.0.0.1:${Number(process.env.AI_BOARD_PORT) || 7312}/ (open via node "${resolve(HERE, '../mcp-jobs/board/open.mjs')}")`

const SERVER_INSTRUCTIONS = [
  'Unified multi-model orchestration gateway (`claude`, `codex`, `astra`, `grok`, `dsh`).',
  '1) Call `delegate_task` (supports single task or parallel `tasks: [...]`) -> returns `job_id`(s) immediately.',
  `2) For short tasks (<2.5m), call \`task_wait\`. In Antigravity Desktop for long tasks (>2.5m), launch \`node "${WAIT_CLI_PATH}" <job_id...>\` via \`run_command(WaitMsBeforeAsync: 500)\` and end your turn so Antigravity wakes you automatically on completion (0 polling tokens).`,
  '3) Pass `auditOfJobId` on review tasks to enforce cross-vendor audit rules (`astra` & `grok` are hardware-locked to read-only; `ultra` is blocked; `max` only for read-only codex/astra). Codex read-only audits default to gpt-6.3-astra (high/medium; max for hard problems); writes and image relay stay on gpt-6.2-sol.',
  '4) Call `task_status {}` anytime to check live Claude/Codex multi-account quotas.',
].join(' ')

// ============================================================================
// Board helpers: real project names, clean titles, parsed final replies
// ============================================================================

const realOrSelf = (p) => { try { return realpathSync(p) } catch { return p } }
const projectCache = new Map()

/** Project of a task from its `cwd`; null when the cwd says nothing (plugin dir, ai-team-mcp itself, home). */
function projectFromCwdOnly(cwd) {
  const c = typeof cwd === 'string' ? cwd.trim().replace(/\/+$/, '') : ''
  if (!c.startsWith('/')) return null
  if (projectCache.has(c)) return projectCache.get(c)
  const home = homedir()
  const ignored = new Set(['/', home, join(home, '.gemini/config/plugins/ai-team'), HERE].flatMap((p) => [p, realOrSelf(p)]))
  let out = null
  if (!ignored.has(c) && !ignored.has(realOrSelf(c))) {
    const m = /\/Documents\/antigravity\/(.+)$/.exec(c)
    if (m) {
      // .../antigravity/<Top>/<Sub>/... -> Sub (projectPath Top/Sub); .../antigravity/<Top> -> Top
      const segs = m[1].split('/').filter(Boolean)
      const depth = Math.min(2, segs.length)
      if (depth) out = { name: segs[depth - 1], projectPath: segs.slice(0, depth).join('/') }
    } else {
      let top = ''
      for (let d = c, i = 0; i < 12 && d !== '/' && d !== home; d = dirname(d), i++) {
        if (existsSync(join(d, '.git'))) { top = d; break }
      }
      const dir = top && !ignored.has(top) ? top : c
      out = { name: basename(dir), projectPath: dir.startsWith(`${home}/`) ? `~${dir.slice(home.length)}` : dir }
    }
  }
  if (projectCache.size > 500) projectCache.clear()
  projectCache.set(c, out)
  return out
}

/** `{ name, projectPath }` of a task: from `args.cwd`, else the job root's project. */
function projectFromCwd(cwd, fallbackRoot = '') {
  return projectFromCwdOnly(cwd) || { name: projectOf(fallbackRoot) || 'unknown', projectPath: fallbackRoot }
}

const ANTIGRAVITY_PATH = /\/Documents\/antigravity\/([^\s`'"，。、；：）)\]]+)/

/**
 * Task whose cwd says nothing (e.g. the AGY plugin dir): guess the project from the first
 * `.../Documents/antigravity/...` path in the task text, matched against projects already known
 * from real cwds (longest prefix), else its top-level folder if that exists. Null when unsure.
 */
function projectFromTaskText(text, known) {
  const m = ANTIGRAVITY_PATH.exec(String(text || ''))
  if (!m) return null
  const segs = m[1].split('/').filter(Boolean)
  if (!segs.length) return null // e.g. `.../Documents/antigravity//`
  for (let n = Math.min(2, segs.length); n >= 1; n--) {
    const hit = known.get(segs.slice(0, n).join('/'))
    if (hit) return hit
  }
  const top = join(homedir(), 'Documents', 'antigravity', segs[0])
  return existsSync(top) ? { name: segs[0], projectPath: segs[0] } : null
}

/** One readable sentence: no `[seat:mode]` prefix, no markdown bold/backticks/heading marks. */
function cleanTitle(raw, key) {
  const text = String(raw || '')
    .replace(/^\s*\[[\w.-]+:[\w.-]+\]\s*/, '')
    .replace(/\*\*|__|`+/g, '')
    .replace(/^[ \t]{0,3}(?:#{1,6}|>)[ \t]+/gm, '')
    .replace(/^[ \t]*(?:-{3,}|={3,}|\*{3,})[ \t]*$/gm, '')
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  let head = lines[0] || ''
  if (head.length < 8 && lines[1]) head = `${head} ${lines[1]}`
  return summary(head, ticket(text, key))
}

const FINAL_HEAD = /^## (?:Claude|Codex(?: Astra)?|Grok|DSH|DeepSeek)[^\n]* final message\n/m
// The hot-cache trailer always follows `sessionId:` / `[claude-mcp]`, so MACHINE_TAIL already cuts it off;
// it is only peeled line by line (TRAILER_LINE), never used as a cut point inside the reply.
const MACHINE_TAIL = /\n+(?:## (?:Commands run \(\d+\)|Generated images \(\d+\)|stderr \(tail\)|Changed files \(\d+\)|Isolated Worktree)\n|sessionId: |\[(?:claude|codex|dsh|grok|ai-team)-mcp\] )/
const TRAILER_LINE = /^(?:\[(?:claude|codex|dsh|grok|ai-team)-mcp\] |\[ai-team\] hot-cache auto-resumed session \S+ \(\d+m old\) on \S+$|usage: \{|sessionId: |model: \S)/

/** The model's own reply: no `## X final message` header, no command list / sessionId / usage JSON tail. */
function stripReply(raw) {
  let t = String(raw || '').replace(/\r/g, '')
  const h = FINAL_HEAD.exec(t)
  if (h) {
    t = t.slice(h.index + h[0].length)
    const tail = MACHINE_TAIL.exec(t)
    if (tail) t = t.slice(0, tail.index)
  }
  const lines = t.split('\n')
  while (lines.length && (!lines[lines.length - 1].trim() || TRAILER_LINE.test(lines[lines.length - 1].trim()))) lines.pop()
  t = lines.join('\n').trim()
  return t === '(empty)' ? '' : t
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}

/**
 * Split a finished job's result into reply / quota change / stats / error summary for the board.
 * Everything is scrubbed (e-mails, bearer / API tokens) before it is cut to size.
 */
function parseFinalOutput(res, finalMd, st) {
  const rawText = String(res?.text || '').replace(/\r/g, '')
  const rawMd = String(finalMd || '').replace(/\r/g, '').trim()
  const text = scrub(rawText)
  const state = st?.state || ''
  const isError = Boolean(res?.isError) || (state && state !== 'done')
  const h = FINAL_HEAD.exec(text)
  // final.md is the model's own reply, kept verbatim (a reply may itself contain "## Claude final message" or
  // end in "model: ..."). Only when the job had no reply does mcp-jobs copy result.json's text into it; that
  // copy is a prefix of result.json's text (seats like dsh never split the two) and still needs stripping.
  const mdIsReply = Boolean(rawMd) && !rawText.trim().startsWith(rawMd)
  let reply
  if (mdIsReply) reply = scrub(rawMd).trim()
  else {
    const md = scrub(rawMd)
    // A failed job whose result has no "final message" section is all error text: show it as errorSummary only.
    reply = isError && !h && !FINAL_HEAD.test(md) ? '' : (stripReply(md) || stripReply(text))
  }

  const usage = [...text.matchAll(/\[(?:claude|codex)-mcp\] account: [^;\n]+; 5h: ([^\s;]+→[^\s;]+)[^;\n]*; 7d: ([^\s;\n]+→[^\s;\n]+)/g)].pop()
  const usageDelta = usage ? `5h ${usage[1]} · 7d ${usage[2]}` : ''

  let stats = ''
  const sm = /^model: [^\n]*?;\s*(?:(\d+|\?) turns;\s*)?([\d.]+) s wall(?:; cost \$([\d.]+))?/m.exec(text)
  if (sm) {
    const cost = sm[3] ? Number(sm[3]) : null
    stats = [
      sm[1] && sm[1] !== '?' ? `${sm[1]} turns` : '',
      fmtDuration(sm[2]),
      cost !== null ? `$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(2)}` : '',
    ].filter(Boolean).join(' · ')
  }

  const pre = (h ? text.slice(0, h.index) : '').replace(/^## [^\n]*\n/gm, '').trim()
  let errorSummary = ''
  if (isError) {
    const parts = []
    if (pre) parts.push(pre)
    const se = /## stderr \(tail\)\n([\s\S]*?)(?=\n\n(?:sessionId: |## )|$)/.exec(text)
    if (se) parts.push(se[1].split('\n').filter((l) => l.trim()).slice(-8).join('\n'))
    const stErr = st?.error ? scrub(st.error) : ''
    if (stErr && !parts.some((p) => p.includes(stErr))) parts.push(stErr)
    if (!parts.length && !h && text.trim()) parts.push(stripReply(text) || text.trim())
    if (!parts.length) parts.push(state === 'cancelled' ? '任务已取消' : state === 'lost' ? '任务进程已丢失' : '任务失败（无错误详情）')
    errorSummary = [...new Set(parts)].join('\n').slice(0, 2_000)
  }
  return {
    reply: reply.slice(0, 24_000),
    usageDelta,
    stats,
    errorSummary,
    notes: isError ? '' : pre.slice(0, 1_000),
    isError,
  }
}

// ============================================================================
// 4. Front Process (`AI_BRIDGE_ROOTS=1`) + Main Server Process
// ============================================================================
function startServerEntry() {
  if (process.env.AI_BRIDGE_ROOTS === '1' && !process.env.AI_JOBS_DIR) {
    return runFrontProxy()
  }
  return runMainServer()
}

function runFrontProxy() {
  const write = (m) => process.stdout.write(`${JSON.stringify(m)}\n`)
  const ROOTS_ID = 'ai-team-front-roots'
  const INIT_ID = 'ai-team-front-init'
  let initParams = null
  let clientName = ''
  let clientHasRoots = false
  let child = null
  let childReady = false
  let starting = false
  let stdinEnded = false
  let rootsWaiter = null
  const queue = []

  const askRoots = () => new Promise((ok) => {
    if (!clientHasRoots) return ok('')
    const timer = setTimeout(() => { rootsWaiter = null; ok('') }, 5_000)
    rootsWaiter = (msg) => {
      clearTimeout(timer)
      rootsWaiter = null
      let dir = ''
      try {
        const uri = msg.result?.roots?.[0]?.uri
        if (typeof uri === 'string' && uri.startsWith('file://')) dir = fileURLToPath(uri)
      } catch {}
      ok(dir)
    }
    write({ jsonrpc: '2.0', id: ROOTS_ID, method: 'roots/list' })
  })

  async function startChild() {
    let dir = await askRoots()
    let isDir = false
    try { isDir = Boolean(dir) && statSync(dir).isDirectory() } catch {}
    if (!isDir) dir = process.cwd()
    const env = { ...process.env }
    delete env.AI_BRIDGE_ROOTS
    const c = spawn(process.execPath, [SCRIPT_PATH], { cwd: dir, env, stdio: ['pipe', 'pipe', 'inherit'] })
    child = c
    let buf = ''
    c.stdout.setEncoding('utf8')
    c.stdout.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        if (!childReady) {
          let m = null
          try { m = JSON.parse(line) } catch {}
          if (m?.id === INIT_ID) {
            childReady = true
            c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
            for (const q of queue.splice(0)) c.stdin.write(`${q}\n`)
            if (stdinEnded) c.stdin.end()
          }
          continue
        }
        process.stdout.write(`${line}\n`)
      }
    })
    const fail = (why) => {
      for (const q of queue.splice(0)) {
        try {
          const m = JSON.parse(q)
          if (m.id !== undefined) write({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: `${SERVER_NAME}: ${why}` } })
        } catch {}
      }
    }
    c.on('error', (err) => { fail(`could not start server: ${err?.message || err}`); process.exit(1) })
    c.on('close', (code) => { fail(`server exited (code ${code})`); process.exit(code ?? 1) })
    c.stdin.on('error', () => {})
    c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: INIT_ID, method: 'initialize', params: initParams || { protocolVersion: DEFAULT_PROTOCOL_VERSION, capabilities: {} } })}\n`)
  }

  function onLine(line) {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    if (msg.id === ROOTS_ID && msg.method === undefined) { rootsWaiter?.(msg); return }
    if (childReady) { child.stdin.write(`${line}\n`); return }
    const { id, method, params } = msg
    if (method === 'initialize') {
      initParams = params || null
      clientName = params?.clientInfo?.name || ''
      clientHasRoots = Boolean(params?.capabilities?.roots)
      return write({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: SERVER_INSTRUCTIONS,
        },
      })
    }
    if (id === undefined) return
    if (method === 'ping') return write({ jsonrpc: '2.0', id, result: {} })
    if (method === 'tools/list') return write({ jsonrpc: '2.0', id, result: { tools: toolsForClient(clientName) } })
    if (method === 'resources/list') return write({ jsonrpc: '2.0', id, result: { resources: resourcesList() } })
    if (method === 'resources/read') {
      if (params?.uri === APP_URI) {
        return write({
          jsonrpc: '2.0',
          id,
          result: { contents: [{ uri: APP_URI, mimeType: 'text/html;profile=mcp-app', text: readBoardHtml(), _meta: { ui: { prefersBorder: false } } }] },
        })
      }
      return write({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown resource: ${params?.uri}` } })
    }
    if (method === 'tools/call') {
      queue.push(line)
      if (!starting) {
        starting = true
        startChild().catch((err) => { process.stderr.write(`[${SERVER_NAME}] ${err?.stack || err}\n`); process.exit(1) })
      }
      return
    }
    return write({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } })
  }

  process.stdin.setEncoding('utf8')
  let inbuf = ''
  process.stdin.on('data', (chunk) => {
    inbuf += chunk
    let nl
    while ((nl = inbuf.indexOf('\n')) >= 0) {
      const line = inbuf.slice(0, nl).trim()
      inbuf = inbuf.slice(nl + 1)
      if (line) onLine(line)
    }
  })
  process.stdin.on('end', () => {
    stdinEnded = true
    if (!starting) process.exit(0)
    if (childReady) child.stdin.end()
  })
}

function writeMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

/**
 * Job store + tool dispatcher over one jobs root. `serve` (the stdio server) also creates the root's
 * `_keys` / `_slots` dirs and registers it for discovery. `getRoots` replaces root discovery (the web board's
 * configured roots); `strictRoots` makes an explicit `root` argument count only when it is one of those roots.
 */
function createCore({ defaultCwd, root, getRoots = null, strictRoots = false, serve = false }) {
  const scanRoots = () => (getRoots ? getRoots().map((r) => resolve(r)) : findRoots({ extra: [root], discover: true }))
  const keysDir = join(root, '_keys')
  if (serve) {
    mkdirSync(keysDir, { recursive: true })
    for (const p of Object.keys(MAX_CONCURRENT_BY_PREFIX)) {
      mkdirSync(join(root, '_slots', p), { recursive: true })
    }
  }

  // Register root for SwiftBar & board discovery (skip temp test dirs)
  if (serve && !/^(\/private)?\/(tmp|var\/folders)\//.test(root)) {
    try {
      let roots = []
      try { roots = JSON.parse(readFileSync(ROOTS_REG, 'utf8')) } catch {}
      if (Array.isArray(roots) && !roots.includes(root)) {
        mkdirSync(dirname(ROOTS_REG), { recursive: true })
        writeFileSync(ROOTS_REG, JSON.stringify([...roots, root], null, 1))
      }
    } catch {}
  }

  const runtime = createTeamRuntime({ jobsRoot: root, defaultCwd })

  const validId = (id) => typeof id === 'string' && JOB_ID.test(id)

  function resolveJobRootAndDir(id, explicitRoot = '') {
    if (!validId(id)) return null
    if (explicitRoot && (!strictRoots || scanRoots().includes(resolve(explicitRoot)))) {
      const d = join(resolve(explicitRoot), id)
      if (existsSync(join(d, 'status.json'))) return { jobRoot: resolve(explicitRoot), dir: d }
    }
    const local = join(root, id)
    if (!getRoots && existsSync(join(local, 'status.json'))) return { jobRoot: root, dir: local }
    for (const r of scanRoots()) {
      const d = join(r, id)
      if (existsSync(join(d, 'status.json'))) return { jobRoot: r, dir: d }
    }
    return null
  }

  function workerOf(dir, st) {
    if (st.workerPid) return { pid: st.workerPid, start: st.workerStart || '' }
    const w = readJson(join(dir, 'worker.json'))
    if (w?.pid) return { pid: w.pid, start: w.start || '' }
    const g = readJson(join(dir, 'worker-gate'))
    if (g?.worker && g.pid) return { pid: g.pid, start: g.start || '' }
    let sp = 0
    try { sp = Number(readFileSync(join(dir, 'worker.pid'), 'utf8')) || 0 } catch {}
    return { pid: sp, start: '' }
  }

  function readStatusAt(dir) {
    const path = join(dir, 'status.json')
    const st = readJson(path)
    if (!st) return null
    if (TERMINAL.has(st.state)) {
      if (st.state === 'lost' && Date.now() - Date.parse(st.endedAt || 0) < LOST_RECHECK_MS) {
        stopGroupsSync(readGroups(dir, st), 0, 500)
      }
      return st
    }
    let w = workerOf(dir, st)
    if (!w.pid) {
      if (Date.now() - Date.parse(st.createdAt || 0) <= SPAWN_GRACE_MS) return st
      const gate = join(dir, 'worker-gate')
      let won = false
      try { won = createLock(gate, { lost: true, by: process.pid, at: new Date().toISOString() }) } catch { return st }
      if (!won) {
        const g = readJson(gate)
        if (g?.worker && g.pid) w = { pid: g.pid, start: g.start || '' }
      }
    }
    if (w.pid && sameProcess(w.pid, w.start)) return st
    const again = readJson(path)
    if (again && TERMINAL.has(again.state)) return again
    const left = stopGroupsSync(readGroups(dir, st))
    st.state = 'lost'
    st.error = w.pid
      ? 'worker process died without writing a result'
      : 'worker never started before MCP server exited'
    st.endedAt = new Date().toISOString()
    if (left.length) st.leftoverGroups = left
    try { writeJsonAtomic(path, st) } catch {}
    return st
  }

  function cleanupOld() {
    const cutoff = Date.now() - KEEP_DAYS * 86_400_000
    for (const id of listJobIds(root)) {
      const dir = join(root, id)
      const st = readJson(join(dir, 'status.json'))
      const t = Date.parse(st?.endedAt || st?.createdAt || '')
      if (st && TERMINAL.has(st.state) && t < cutoff) {
        const lin = readJson(join(dir, 'lineage.json'))
        if (lin?.worktreeRoot) removeIsolatedWorktree(st?.repoRoot || defaultCwd, lin.worktreeRoot)
        rmSync(dir, { recursive: true, force: true })
      }
    }
    const keyOfGoneJob = (info) => (typeof info.o?.job === 'string' ? !existsSync(join(root, info.o.job)) : Date.now() - info.mtimeMs > HALF_LOCK_MS)
    for (const k of readdirSync(keysDir)) {
      if (k.endsWith('.json')) removeDeadLock(join(keysDir, k), keyOfGoneJob)
    }
  }
  try { cleanupOld() } catch {}

  function spawnWorker(dir) {
    const statusPath = join(dir, 'status.json')
    const fail = (err) => {
      const st = readJson(statusPath)
      if (st && !TERMINAL.has(st.state)) {
        writeJsonAtomic(statusPath, { ...st, state: 'failed', error: `could not start worker: ${err?.message || err}`, endedAt: new Date().toISOString() })
      }
    }
    const log = openSync(join(dir, 'worker.log'), 'a')
    let child
    try {
      child = spawn(process.execPath, [SCRIPT_PATH, '--job-worker', dir], {
        detached: true,
        stdio: ['ignore', log, log],
        cwd: dir,
        env: { ...process.env, AI_JOBS_DIR: root },
      })
    } catch (err) { fail(err); return } finally { closeSync(log) }
    child.on('error', fail)
    if (child.pid) {
      writeFileSync(join(dir, 'worker.pid'), String(child.pid))
      writeJsonAtomic(join(dir, 'worker.json'), { pid: child.pid, start: procStart(child.pid) })
    }
    child.unref()
  }

  const keyDead = (info) => {
    const job = info.o?.job
    if (typeof job !== 'string') return Date.now() - info.mtimeMs > HALF_LOCK_MS
    const loc = resolveJobRootAndDir(job, root)
    const st = loc ? readStatusAt(loc.dir) : null
    return !st || RESTARTABLE.has(st.state)
  }

  function startSingleTask(rawTask) {
    const prepared = runtime.prepareTask(rawTask)
    if (prepared.error) return { error: prepared.error }
    const { prefix, args } = prepared
    const key = typeof rawTask?.idempotencyKey === 'string' && rawTask.idempotencyKey.trim() ? rawTask.idempotencyKey.trim() : ''
    const keyPath = key ? join(keysDir, `${prefix}-${createHash('sha256').update(`${args.seat}:${key}`).digest('hex').slice(0, 24)}.json`) : ''
    const title = `[${args.seat}:${args.mode}] ${String(args.task).replace(/\s+/g, ' ').slice(0, 100)}`

    for (let attempt = 0; ; attempt++) {
      if (keyPath) {
        const info = lockInfo(keyPath)
        if (info && !keyDead(info)) return { id: info.o.job, seat: args.seat, mode: args.mode, model: args.model, reused: true }
        if (info) removeDeadLock(keyPath, keyDead)
      }
      const id = `${prefix}-${stamp()}-${randomBytes(3).toString('hex')}`
      const dir = join(root, id)
      mkdirSync(dir, { recursive: true })
      writeJsonAtomic(join(dir, 'job.json'), { id, bridge: prefix, args })
      writeJsonAtomic(join(dir, 'status.json'), {
        id,
        bridge: prefix,
        seat: args.seat,
        mode: args.mode,
        state: 'queued',
        title,
        createdAt: new Date().toISOString(),
        ...(key ? { idempotencyKey: key } : {}),
      })
      if (keyPath && !createLock(keyPath, { job: id, key, token: newToken() })) {
        rmSync(dir, { recursive: true, force: true })
        if (attempt >= 5) return { error: 'idempotencyKey race kept colliding; retry.' }
        sleepSync(100)
        continue
      }
      spawnWorker(dir)
      return { id, seat: args.seat, mode: args.mode, model: args.model, reused: false }
    }
  }

  function formatStatusBlock(id, explicitRoot = '') {
    const loc = resolveJobRootAndDir(id, explicitRoot)
    if (!loc) return { found: false, terminal: true, isError: true, text: `unknown job_id: ${id}`, structured: null }
    const st = readStatusAt(loc.dir)
    const lin = readJson(join(loc.dir, 'lineage.json')) || {}
    const now = Date.now()
    const lines = [
      `job_id: ${st.id}`,
      `state: ${st.state}`,
      ...(lin.seat || st.seat ? [`seat: ${lin.seat || st.seat} (${lin.mode || st.mode || 'workspace-write'})`] : []),
      ...(lin.account ? [`account: ${lin.account}`] : []),
      ...(st.title ? [`title: ${st.title}`] : []),
    ]
    if (st.startedAt) {
      lines.push(`${st.endedAt ? 'duration' : 'running'}: ${fmtSec((st.endedAt ? Date.parse(st.endedAt) : now) - Date.parse(st.startedAt))}`)
    }
    if (!TERMINAL.has(st.state)) {
      const p = st.progress
      if (p) lines.push(`progress: ${p.outputLines} lines, last activity ${fmtSec(now - Date.parse(p.lastActivityAt))} ago${p.note ? ` · ${p.note}` : ''}`)
      return {
        found: true,
        terminal: false,
        isError: false,
        text: lines.join('\n'),
        structured: { id, state: st.state, progress: st.progress || null, lineage: lin },
      }
    }
    const res = readJson(join(loc.dir, 'result.json'))
    const body = res?.text || st.error || `(job ended as ${st.state})`
    return {
      found: true,
      terminal: true,
      isError: Boolean(res?.isError || st.state !== 'done'),
      text: `${lines.join('\n')}\n\n${body}`,
      structured: {
        id,
        state: st.state,
        isError: Boolean(res?.isError || st.state !== 'done'),
        sessionId: lin.sessionId || res?.meta?.sessionId || null,
        account: lin.account || res?.meta?.account || null,
        authorFamily: lin.authorFamily || null,
        changedFiles: lin.changedFiles || res?.meta?.changedFiles || [],
        worktreePath: lin.worktreeCwd || res?.meta?.worktreePath || null,
        patchPath: lin.patchPath || res?.meta?.patchPath || null,
      },
    }
  }

  async function waitJobs(ids, mode, timeoutSec, progressToken) {
    const deadline = Date.now() + timeoutSec * 1000
    let lastProgress = Date.now()
    let tick = 0
    for (;;) {
      const checks = ids.map((id) => formatStatusBlock(id))
      const doneCount = checks.filter((c) => c.terminal).length
      const ready = mode === 'any' ? doneCount > 0 : doneCount === checks.length
      if (ready) {
        const hasError = mode === 'any'
          ? checks.filter((c) => c.terminal).every((c) => c.isError)
          : checks.some((c) => c.isError)
        const text = checks.map((c) => c.text).join('\n\n---\n\n')
        return textResult(text, hasError, { jobs: checks.map((c) => c.structured).filter(Boolean) })
      }
      if (Date.now() >= deadline) {
        const remaining = ids.filter((_, idx) => !checks[idx].terminal)
        const text = [
          checks.map((c) => c.text).join('\n\n---\n\n'),
          `Still running after ${timeoutSec}s (${remaining.join(', ')}).`,
          `Tip: in Antigravity Desktop, run \`node "${WAIT_CLI_PATH}" ${remaining.join(' ')}\` with \`WaitMsBeforeAsync: 500\` and stop calling tools for 0-token background wakeup; or call \`task_wait\` again.`,
        ].join('\n\n')
        return textResult(text, false, { pending: remaining })
      }
      if (progressToken !== undefined && Date.now() - lastProgress >= PROGRESS_EVERY_MS) {
        lastProgress = Date.now()
        tick += 1
        const liveSummary = ids.map((id) => {
          const loc = resolveJobRootAndDir(id)
          const st = loc ? readStatusAt(loc.dir) : null
          return `${id}: ${st?.state || 'unknown'}${st?.progress?.note ? ` (${st.progress.note})` : ''}`
        }).join(' | ')
        writeMessage({
          jsonrpc: '2.0',
          method: 'notifications/progress',
          params: { progressToken, progress: tick, message: liveSummary.slice(0, 240) },
        })
      }
      await new Promise((r) => setTimeout(r, 1000))
    }
  }

  function cancelOne(id, explicitRoot = '') {
    const loc = resolveJobRootAndDir(id, explicitRoot)
    if (!loc) return { id, ok: false, message: `unknown job_id: ${id}` }
    const st = readStatusAt(loc.dir)
    if (TERMINAL.has(st.state)) return { id, ok: true, message: `${id} already ${st.state}` }
    writeFileSync(join(loc.dir, 'cancel'), new Date().toISOString())
    const w = workerOf(loc.dir, st)
    if (w.pid && sameProcess(w.pid, w.start)) {
      try { process.kill(w.pid, 'SIGTERM') } catch {}
      return { id, ok: true, message: `cancel sent to ${id} (was ${st.state})` }
    }
    const statusPath = join(loc.dir, 'status.json')
    const again = readJson(statusPath)
    if (again && !TERMINAL.has(again.state)) {
      writeJsonAtomic(statusPath, { ...again, state: 'cancelled', error: 'cancelled before worker started', endedAt: new Date().toISOString() })
    }
    return { id, ok: true, message: `${id} cancelled` }
  }

  /**
   * lineage changedFiles with a `file://` uri each. Paths are relative to the kept worktree, else to the repo
   * root of the job's cwd (a job sent from a git subdirectory), else to the cwd itself (plain directory snapshot).
   */
  function changedFilesOf(args, lin) {
    const changed = Array.isArray(lin.changedFiles) ? lin.changedFiles : []
    if (!changed.length) return []
    const jobCwd = args.cwd || defaultCwd
    const fileBase = lin.worktreeRoot || resolveGitRepo(jobCwd)?.repoRoot || jobCwd
    const fileUri = (p) => {
      try { return pathToFileURL(String(p).startsWith('/') ? String(p) : join(fileBase, String(p))).href } catch { return '' }
    }
    return changed.map((f) => ({ ...f, uri: fileUri(f.path) }))
  }

  /** The changed files of one job (same list and uris the board shows), or null for an unknown job. */
  function jobChangedFiles(id, explicitRoot = '') {
    const loc = resolveJobRootAndDir(id, explicitRoot)
    if (!loc) return null
    const args = readJson(join(loc.dir, 'job.json'))?.args || {}
    const lin = readJson(join(loc.dir, 'lineage.json')) || {}
    return changedFilesOf(args, lin)
  }

  // ---------- Board Snapshot Builder (for AGY Side-Pane MCP App) ----------

  /**
   * Steps parsed from `stdout.log` starting at byte `fromOffset`. Reads at most STEP_WINDOW_BYTES and stops
   * after the line that brings the batch to STEP_BATCH steps; `offset` is the file offset right after the
   * last line consumed, so nothing is skipped, and `hasMore` says another read would return more now.
   * A first read (`fromOffset` 0) of a log bigger than the window starts at its tail. A read that starts
   * mid-line (tail jump, or a line longer than the window) skips to the next line start. Each step has a
   * stable `at` key (`<line byte offset>.<index in line>`). Texts are scrubbed, then cut.
   */
  function readIncrementalSteps(dir, bridge, fromOffset = 0, { maxWindow = STEP_WINDOW_BYTES, maxSteps = STEP_BATCH } = {}) {
    const log = join(dir, 'stdout.log')
    let size = 0
    try { size = statSync(log).size } catch { return { steps: [], offset: 0, hasMore: false } }
    let start = Math.max(0, Math.min(Number(fromOffset) || 0, size))
    if (start === 0 && size > maxWindow) start = size - maxWindow
    if (start >= size) return { steps: [], offset: start, hasMore: false }
    // Read one byte before `start` too, to tell whether `start` is a line start.
    const base = start > 0 ? start - 1 : 0
    const buf = Buffer.alloc(Math.min(size - base, maxWindow + (start - base)))
    const fd = openSync(log, 'r')
    let got = 0
    try { got = readSync(fd, buf, 0, buf.length, base) } finally { closeSync(fd) }
    const view = buf.subarray(0, got)
    const windowCut = base + got < size
    let pos = start - base
    if (start > 0 && view[0] !== 0x0a) {
      const nl = view.indexOf(0x0a, pos)
      if (nl < 0) {
        // One line longer than the whole window: skip what we read of it.
        return windowCut ? { steps: [], offset: base + got, hasMore: true } : { steps: [], offset: start, hasMore: false }
      }
      pos = nl + 1
    }
    const out = []
    const firstLine = pos
    let consumed = pos
    let capped = false
    while (pos < view.length) {
      const nl = view.indexOf(0x0a, pos)
      if (nl < 0) break // half-written last line: read again next time
      const line = view.toString('utf8', pos, nl)
      const at = base + pos
      let i = 0
      for (const s of parseLogSteps(bridge, line)) {
        const text = String(s.text ?? '')
        const prev = out[out.length - 1]
        if (s.part && prev?.part === s.part) {
          // Keep some slack past the cut so a token straddling it is still whole when scrubbed.
          if (prev.text.length < STEP_TEXT_MAX + 600) prev.text += text
          continue
        }
        if (!s.part && !text.trim()) continue
        out.push({ kind: s.kind, text: text.length > STEP_TEXT_MAX + 600 ? text.slice(0, STEP_TEXT_MAX + 600) : text, at: `${at}.${i++}`, ...(s.part ? { part: s.part } : {}) })
      }
      pos = nl + 1
      consumed = pos
      if (out.length >= maxSteps) { capped = true; break }
    }
    // Not even one whole line fit in the window: skip past it rather than re-reading the same bytes forever.
    const offset = consumed === firstLine && windowCut ? base + got : base + consumed
    const steps = []
    for (const s of out) {
      const clean = scrub(s.text)
      if (!clean.trim()) continue
      steps.push({ ...s, text: clean.length > STEP_TEXT_MAX ? `${clean.slice(0, STEP_TEXT_MAX)}…` : clean })
    }
    // A half-written last line alone is not "more": the next regular poll picks it up.
    const hasMore = offset < size && (capped || windowCut)
    return { steps, offset, hasMore }
  }

  const accountStateDir = resolve(process.env.AI_TEAM_ACCOUNT_STATE_DIR || join(homedir(), '.cache', 'ai-team-accounts'))
  const settledAccount = new Map() // finished job dir -> account name from result.json (finished jobs never change)

  /** jobId -> { family, name } for every live account slot lock (`_slots/<family>-acct-<name>/<n>`). */
  function slotOwners() {
    const out = new Map()
    const base = join(accountStateDir, '_slots')
    let pools = []
    try { pools = readdirSync(base) } catch { return out }
    for (const pool of pools) {
      const m = /^(claude|codex)-acct-(.+)$/.exec(pool)
      if (!m) continue
      let files = []
      try { files = readdirSync(join(base, pool)) } catch { continue }
      for (const f of files) {
        if (!/^\d+$/.test(f)) continue
        const label = readJson(join(base, pool, f))?.label
        if (typeof label === 'string' && label) out.set(label, { family: m[1], name: m[2] })
      }
    }
    return out
  }

  function familyOf(seat, bridge) {
    if (seat === 'claude' || bridge === 'claude') return 'claude'
    if (seat === 'codex' || seat === 'astra' || bridge === 'codex') return 'codex'
    if (seat === 'grok' || bridge === 'grok') return 'grok'
    if (seat === 'dsh' || bridge === 'dsh') return 'dsh'
    return ''
  }

  async function buildBoardSnapshot({ filter = 'all', project = '', account = '', selectedRoot = '', selectedJobId = '', stepOffset = 0 } = {}) {
    const snap = await runtime.statusSnapshot()
    const seats = snap.structured?.seats || {}
    const now = Date.now()

    // Account dictionary: claude acc1 -> pro-a / 'pro-a · example1'; codex acc1 -> 'Codex 1' / 'Codex acc1'
    const dict = { claude: new Map(), codex: new Map() }
    for (const a of seats.claude?.accounts || []) dict.claude.set(a.name, { short: a.shortLabel || shortAccountName(a.label, a.name), label: a.label || a.name })
    for (const a of seats.codex?.accounts || []) dict.codex.set(a.name, { short: a.shortLabel || a.label || a.name, label: a.label || `Codex ${a.name}` })
    const accountInfo = (family, name, linLabel = '') => {
      if (family === 'grok') return { account: null, accountShort: 'Grok 4.7', accountLabel: 'Grok 4.7', accountKey: 'grok' }
      if (family === 'dsh') return { account: null, accountShort: 'DSH V4.1', accountLabel: 'DSH V4.1', accountKey: 'dsh' }
      if (!name || !dict[family]) return { account: name || null, accountShort: name || '', accountLabel: linLabel || name || '', accountKey: '' }
      const d = dict[family].get(name)
      const num = /^acc(\d+)$/i.exec(name)?.[1]
      return {
        account: name,
        accountShort: d?.short || (family === 'codex' ? `Codex ${num || name}` : shortAccountName(linLabel, name)),
        accountLabel: d?.label || linLabel || (family === 'codex' ? `Codex ${name}` : name),
        accountKey: `${family}:${name}`,
      }
    }
    let owners = null
    const NOTE_ACCOUNT = /running\b.*?\bon (?:Claude |Codex )?(?:[^\s(]+\s+\()?([\w.-]+)\)?/i
    /**
     * Running jobs: the live account slot lock first (it is what the job holds right now), then
     * lineage.json, then the progress note. Finished jobs: lineage.json, then result.json.
     */
    const resolveAccountName = (family, dir, id, st, lin) => {
      if (family !== 'claude' && family !== 'codex') return lin.account || null
      if (!TERMINAL.has(st.state)) {
        owners ||= slotOwners()
        const o = owners.get(id)
        if (o && o.family === family) return o.name
        if (lin.account) return lin.account
        const m = NOTE_ACCOUNT.exec(st.progress?.note || '')
        return m && (dict[family].has(m[1]) || /^acc\d+$/i.test(m[1])) ? m[1] : null
      }
      if (lin.account) return lin.account
      if (!settledAccount.has(dir)) {
        const res = readJson(join(dir, 'result.json'))
        const fromText = /\[(?:claude|codex)-mcp\] account: ([\w.-]+);/.exec(String(res?.text || ''))?.[1]
        if (settledAccount.size > 5_000) settledAccount.clear()
        settledAccount.set(dir, res?.meta?.account || fromText || null)
      }
      return settledAccount.get(dir)
    }
    const durationOf = (startedAt, endedAt, state) => {
      const t0 = Date.parse(startedAt || '')
      if (!t0) return null
      const t1 = endedAt ? Date.parse(endedAt) : (TERMINAL.has(state) ? NaN : now)
      return Number.isFinite(t1) ? Math.max(0, Math.round((t1 - t0) / 1000)) : null
    }

    const allRoots = scanRoots()
    const jobs = []
    let liveGrokJobs = 0
    for (const r of allRoots) {
      for (const id of listJobIds(r)) {
        const dir = join(r, id)
        const st = readStatusAt(dir)
        if (!st) continue
        if (!TERMINAL.has(st.state) && (st.bridge === 'grok' || bridgeOf(id) === 'grok')) liveGrokJobs++
        if (filter === 'running' && TERMINAL.has(st.state)) continue
        if (filter === 'failed' && st.state !== 'failed' && st.state !== 'lost') continue
        const args = readJson(join(dir, 'job.json'))?.args || {}
        const lin = readJson(join(dir, 'lineage.json')) || {}
        const bridge = st.bridge || bridgeOf(id)
        const seat = lin.seat || args.seat || bridge
        const family = familyOf(seat, bridge)
        const proj = projectFromCwdOnly(args.cwd) || { name: projectOf(r) || 'unknown', projectPath: r, guess: true }
        const text = scrub(args.task || args.prompt || st.title || id)
        const startedAt = st.startedAt || st.createdAt
        jobs.push({
          root: r,
          id,
          project: proj.name,
          projectPath: proj.projectPath,
          ...(proj.guess ? { projectGuess: text } : {}),
          cwd: args.cwd || '',
          bridge,
          seat,
          mode: lin.mode || args.mode || args.sandbox || 'workspace-write',
          effort: args.effort || '',
          ...accountInfo(family, resolveAccountName(family, dir, id, st, lin), lin.accountLabel),
          who: lin.seat === 'astra' ? 'Codex Astra' : who(bridge, args),
          model: modelOf(dir, bridge, args, st),
          title: cleanTitle(text, st.idempotencyKey) || id,
          state: st.state,
          startedAt,
          endedAt: st.endedAt || null,
          durationSec: durationOf(startedAt, st.endedAt, st.state),
          note: scrub(st.progress?.note || '').slice(0, 500),
          changedCount: Array.isArray(lin.changedFiles) ? lin.changedFiles.length : 0,
          auditOfJobIds: lin.auditOfJobIds?.length ? lin.auditOfJobIds : (args.auditOfJobIds || []),
        })
      }
    }
    jobs.sort((a, b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0))

    // Jobs without a useful cwd: try the antigravity path named in the task text
    const knownProjects = new Map(jobs.filter((j) => !j.projectGuess).map((j) => [j.projectPath, { name: j.project, projectPath: j.projectPath }]))
    for (const j of jobs) {
      if (!j.projectGuess) continue
      const hit = projectFromTaskText(j.projectGuess, knownProjects)
      if (hit) { j.project = hit.name; j.projectPath = hit.projectPath }
    }
    for (const j of jobs) delete j.projectGuess

    // Project chips (over the state-filtered list, most recently active first)
    const projMap = new Map()
    for (const j of jobs) {
      const p = projMap.get(j.project) || { name: j.project, projectPath: j.projectPath, count: 0, runningCount: 0, lastAt: 0 }
      p.count++
      if (!TERMINAL.has(j.state)) p.runningCount++
      p.lastAt = Math.max(p.lastAt, Date.parse(j.startedAt) || 0)
      projMap.set(j.project, p)
    }
    const projects = [...projMap.values()]
      .sort((a, b) => (b.runningCount > 0) - (a.runningCount > 0) || b.lastAt - a.lastAt)
      .map(({ lastAt, ...p }) => p)

    const visible = jobs.filter((j) => (!project || j.project === project) && (!account || j.accountKey === account))
    const cappedJobs = visible.slice(0, 80)

    let detail = null
    const targetId = selectedJobId || cappedJobs[0]?.id || ''
    if (targetId) {
      const loc = resolveJobRootAndDir(targetId, selectedRoot)
      if (loc) {
        const st = readStatusAt(loc.dir) || {}
        const args = readJson(join(loc.dir, 'job.json'))?.args || {}
        const lin = readJson(join(loc.dir, 'lineage.json')) || {}
        const bridge = st.bridge || bridgeOf(targetId)
        const seat = lin.seat || args.seat || bridge
        const family = familyOf(seat, bridge)
        const listed = jobs.find((j) => j.id === targetId)
        const proj = listed ? { name: listed.project, projectPath: listed.projectPath } : projectFromCwd(args.cwd, loc.jobRoot)
        const inc = readIncrementalSteps(loc.dir, bridge, stepOffset)
        const startedAt = st.startedAt || st.createdAt || null
        let final = null
        let parsedFinal = null
        if (TERMINAL.has(st.state)) {
          const res = readJson(join(loc.dir, 'result.json'))
          let finalMd = ''
          try { finalMd = readFileSync(join(loc.dir, 'final.md'), 'utf8').slice(0, 64_000) } catch {}
          const rawFinal = scrub(res?.text || st.error || '')
          final = { text: rawFinal.slice(0, 24_000), isError: Boolean(res?.isError || st.state !== 'done') }
          parsedFinal = parseFinalOutput(res || { text: st.error || '', isError: true }, finalMd, st)
        }
        detail = {
          id: targetId,
          root: loc.jobRoot,
          cwd: args.cwd || defaultCwd,
          project: proj.name,
          projectPath: proj.projectPath,
          state: st.state || 'unknown',
          bridge,
          seat,
          mode: lin.mode || args.mode || args.sandbox || 'workspace-write',
          ...accountInfo(family, resolveAccountName(family, loc.dir, targetId, st, lin), lin.accountLabel),
          who: lin.seat === 'astra' ? 'Codex Astra' : who(bridge, args),
          model: modelOf(loc.dir, bridge, args, st),
          effort: args.effort || '',
          title: cleanTitle(scrub(args.task || args.prompt || st.title || targetId), st.idempotencyKey) || targetId,
          startedAt,
          endedAt: st.endedAt || null,
          durationSec: durationOf(startedAt, st.endedAt, st.state),
          note: scrub(st.progress?.note || '').slice(0, 500),
          sessionId: lin.sessionId || null,
          auditOfJobIds: lin.auditOfJobIds?.length ? lin.auditOfJobIds : (args.auditOfJobIds || []),
          prompt: scrub(args.task || args.prompt || '').slice(0, 16_000),
          steps: inc.steps,
          offset: inc.offset,
          hasMore: inc.hasMore,
          changedFiles: changedFilesOf(args, lin),
          worktreePath: lin.worktreeCwd || null,
          patchPath: lin.patchPath || null,
          final,
          parsedFinal,
        }
      }
    }

    if (seats.grok && typeof seats.grok === 'object') {
      seats.grok = { ...seats.grok, running: Math.max(Number(seats.grok.running) || 0, liveGrokJobs) }
    }

    return {
      activeProject: projectFromCwd(defaultCwd, root).name,
      accounts: { ...snap.structured, seats },
      projects,
      totalCount: jobs.length,
      jobs: cappedJobs,
      detail,
    }
  }

  // ---------- Tool Dispatcher ----------

  function normalizeIds(a) {
    const out = []
    if (typeof a?.job_id === 'string' && a.job_id.trim()) out.push(a.job_id.trim())
    if (Array.isArray(a?.job_ids)) {
      for (const x of a.job_ids) if (typeof x === 'string' && x.trim()) out.push(x.trim())
    }
    return [...new Set(out)]
  }

  async function callTool(name, a = {}, progressToken) {
    if (name === 'delegate_task') {
      const batch = Array.isArray(a.tasks) && a.tasks.length ? a.tasks : [a]
      // Validate EVERY item upfront before spawning any worker (atomic batch validation)
      const results = []
      for (let i = 0; i < batch.length; i++) {
        const check = runtime.prepareTask(batch[i])
        if (check.error) {
          return textResult(`Task ${batch.length > 1 ? `#${i + 1} ` : ''}rejected: ${check.error}`, true)
        }
      }
      for (const item of batch) {
        const started = startSingleTask(item)
        if (started.error) return textResult(`Failed to start task: ${started.error}`, true)
        results.push(started)
      }
      const ids = results.map((r) => r.id)
      const lines = [
        `Dispatched ${results.length} task${results.length > 1 ? 's' : ''}:`,
        ...results.map((r) => `- ${r.id}  [seat=${r.seat}, mode=${r.mode}, model=${r.model}]${r.reused ? ' (reused idempotencyKey)' : ''}`),
        '',
        `Short wait (<2.5 min): task_wait { job_ids: ${JSON.stringify(ids)} }`,
        `Long task wakeup in Antigravity Desktop (0 polling tokens): run_command("node \\"${WAIT_CLI_PATH}\\" ${ids.join(' ')}", WaitMsBeforeAsync: 500)`,
      ]
      return textResult(lines.join('\n'), false, { jobs: results })
    }

    if (name === 'task_wait') {
      const ids = normalizeIds(a)
      if (!ids.length) return textResult('`job_id` or `job_ids` is required.', true)
      const bad = ids.filter((id) => !validId(id))
      if (bad.length) return textResult(`Invalid job_id format: ${bad.join(', ')}`, true)
      const mode = a.mode === 'any' ? 'any' : 'all'
      const sec = Number.isFinite(a.timeoutSec) ? Math.min(Math.max(Math.round(a.timeoutSec), 1), WAIT_MAX_SEC) : WAIT_DEFAULT_SEC
      return waitJobs(ids, mode, sec, progressToken)
    }

    if (name === 'task_status') {
      const ids = normalizeIds(a)
      if (!ids.length) {
        const snap = await runtime.statusSnapshot()
        const recent = listJobIds(root).slice(-12).reverse().map((id) => {
          const st = readStatusAt(join(root, id))
          return `- ${id}  [${st?.state || '?'}]  ${st?.title || ''}`
        })
        const recentBlock = recent.length ? `## Recent Jobs (${root})\n${recent.join('\n')}` : '## Recent Jobs\n(no jobs in this workspace yet)'
        return textResult(`${snap.text}\n\n${recentBlock}\n\n${WEB_BOARD_HINT}`, false, snap.structured)
      }
      const blocks = ids.map((id) => formatStatusBlock(id))
      return textResult(
        blocks.map((b) => b.text).join('\n\n---\n\n'),
        blocks.some((b) => !b.found),
        { jobs: blocks.map((b) => b.structured).filter(Boolean) },
      )
    }

    if (name === 'task_cancel') {
      const ids = normalizeIds(a)
      if (!ids.length) return textResult('`job_id` or `job_ids` is required.', true)
      const res = ids.map((id) => cancelOne(id))
      return textResult(res.map((r) => `- ${r.message}`).join('\n'), res.some((r) => !r.ok), { results: res })
    }

    if (name === 'open_ai_team_board') {
      const board = await buildBoardSnapshot({ filter: a.filter || 'all', selectedJobId: a.job_id || '' })
      return textResult('AI Team dashboard opened.', false, board)
    }

    if (name === 'ai_team_app_poll') {
      const board = await buildBoardSnapshot({
        filter: a.filter || 'all',
        project: typeof a.project === 'string' ? a.project : '',
        account: typeof a.account === 'string' ? a.account : '',
        selectedRoot: a.selectedRoot || '',
        selectedJobId: a.selectedJobId || '',
        stepOffset: Number.isInteger(a.stepOffset) ? a.stepOffset : 0,
      })
      return textResult('ok', false, board)
    }

    if (name === 'ai_team_app_cancel') {
      const r = cancelOne(String(a.job_id || ''), a.root || '')
      return textResult(r.message, !r.ok, r)
    }

    return null
  }

  return { runtime, callTool, cancelOne, buildBoardSnapshot, resolveJobRootAndDir, readStatusAt, jobChangedFiles }
}

/**
 * The full AI Team board for the local web dashboard (`mcp-jobs/board/server.mjs`): same snapshot and cancel as
 * the MCP App tools. `getRoots` (optional) fixes which job roots are scanned; an explicit `root` from a request
 * only counts when it is one of the scanned roots.
 */
export function createBoardController({ defaultCwd = process.cwd(), jobsRoot, getRoots } = {}) {
  const root = resolve(jobsRoot || process.env.AI_JOBS_DIR || join(defaultCwd, 'tmp/ai-jobs'))
  const core = createCore({ defaultCwd, root, getRoots: typeof getRoots === 'function' ? getRoots : null, strictRoots: true })
  const str = (v) => (typeof v === 'string' ? v : '')
  return {
    async poll(a = {}) {
      const res = await core.callTool('ai_team_app_poll', a && typeof a === 'object' ? a : {})
      return res.structuredContent
    },
    cancel(jobId, jobRoot = '') {
      return core.cancelOne(str(jobId), str(jobRoot))
    },
    /** Changed files ({ path, status, uri }) of a job, or null when the job is unknown. */
    changedFiles(jobId, jobRoot = '') {
      return core.jobChangedFiles(str(jobId), str(jobRoot))
    },
    html: readBoardHtml,
  }
}

function runMainServer() {
  const defaultCwd = process.env.AI_TEAM_DEFAULT_CWD || process.cwd()
  const root = resolve(process.env.AI_JOBS_DIR || join(defaultCwd, 'tmp/ai-jobs'))
  const { callTool } = createCore({ defaultCwd, root, serve: true })
  let clientName = ''

  async function handle(msg) {
    const { id, method, params } = msg
    if (method === 'initialize') {
      clientName = params?.clientInfo?.name || ''
      return writeMessage({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: SERVER_INSTRUCTIONS,
        },
      })
    }
    if (id === undefined) return
    if (method === 'ping') return writeMessage({ jsonrpc: '2.0', id, result: {} })
    if (method === 'tools/list') {
      return writeMessage({ jsonrpc: '2.0', id, result: { tools: toolsForClient(clientName) } })
    }
    if (method === 'resources/list') {
      return writeMessage({ jsonrpc: '2.0', id, result: { resources: resourcesList() } })
    }
    if (method === 'resources/read') {
      if (params?.uri === APP_URI) {
        return writeMessage({
          jsonrpc: '2.0',
          id,
          result: {
            contents: [{
              uri: APP_URI,
              mimeType: 'text/html;profile=mcp-app',
              text: readBoardHtml(),
              _meta: { ui: { prefersBorder: false } },
            }],
          },
        })
      }
      return writeMessage({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown resource: ${params?.uri}` } })
    }
    if (method === 'tools/call') {
      let result
      try {
        result = await callTool(params?.name, params?.arguments || {}, params?._meta?.progressToken)
      } catch (err) {
        result = textResult(`${SERVER_NAME} error: ${err?.stack || err}`, true)
      }
      if (!result) return writeMessage({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool: ${params?.name}` } })
      return writeMessage({ jsonrpc: '2.0', id, result })
    }
    return writeMessage({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } })
  }

  process.stdin.setEncoding('utf8')
  let inbuf = ''
  process.stdin.on('data', (chunk) => {
    inbuf += chunk
    let nl
    while ((nl = inbuf.indexOf('\n')) >= 0) {
      const line = inbuf.slice(0, nl).trim()
      inbuf = inbuf.slice(nl + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      handle(msg).catch((err) => process.stderr.write(`[${SERVER_NAME}] ${err?.stack || err}\n`))
    }
  })
  process.stdin.on('end', () => process.exit(0))
}

// ============================================================================
// 1. Detached Worker Mode (`node server.mjs --job-worker <jobDir>`)
//    Delegates straight into battle-tested `mcp-jobs/jobs.mjs` workerMain!
// ============================================================================
// Only when this file is the entry script: `mcp-jobs/board/server.mjs` imports it for createBoardController.
const IS_MAIN = Boolean(process.argv[1]) && realOrSelf(resolve(process.argv[1])) === realOrSelf(SCRIPT_PATH)
if (IS_MAIN && process.argv[2] === '--job-worker') {
  const workerDir = resolve(process.argv[3])
  const workerPrefix = basename(workerDir).split('-')[0] || 'codex'
  const workerJobsRoot = dirname(workerDir)
  const runtime = createTeamRuntime({ jobsRoot: workerJobsRoot, defaultCwd: dirname(workerJobsRoot) })
  runBridge({
    name: SERVER_NAME,
    prefix: workerPrefix,
    version: SERVER_VERSION,
    jobsRoot: workerJobsRoot,
    maxConcurrent: MAX_CONCURRENT_BY_PREFIX[workerPrefix] || 4,
    inputSchema: { type: 'object', properties: {} },
    prepare: (a) => ({ args: a }),
    execute: runtime.executeTask,
    describe: runtime.describeStdoutLine,
    cancelGraceMs: workerPrefix === 'dsh' ? 15_000 : 0,
  })
} else if (IS_MAIN) {
  startServerEntry()
}
