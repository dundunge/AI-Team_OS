/**
 * Execution core of the DSH bridge (v0.8.0): runs one task through the model chain with
 * error classes, a fixed total deadline, outage waits and an author lineage per job.
 * server.mjs only registers the tools and reads configuration; tests drive this file directly
 * with a fake DSH CLI (test/fake-dsh.mjs).
 *
 * Error classes (checked in this order, see classifyFailure):
 *   credential -> next model at once, and a `凭据问题：<model>，需要用户处理` line in the reply
 *   quota      -> next model at once (an explicit quota statement beats a generic rate-limit code)
 *   channel    -> next model at once (the upstream refused this channel, e.g. 11128 unapproved channel)
 *   transient  -> retry the same model up to `attempts`, then the next model
 *   other      -> the job fails
 *
 * Deadline: nothing new starts (attempt, retry wait, outage wait) once the fixed total deadline
 * is reached. An attempt running at the deadline is stopped; after that the job may still take
 * a short cleanup grace (stopChild: TERM, KILL 5 s later, give up 5 s after that; then a last
 * workspace fingerprint of at most FINGERPRINT_GRACE_MS) before it returns.
 *
 * Cancel wrap-up through jobs.mjs
 * cancelGraceMs (1), hard deadline (2), quota phrases and priority (3), at most 2 outage rounds
 * whatever DSH_OUTAGE_WAITS_MS says (4), lineage v2 with complete/unknownAncestors/warnings and
 * the "unknown" family (5), bridge job dirs left out of the git fingerprint (6), peak re-check
 * right before the spawn and DSH_FAKE_NOW only with DSH_TEST_HOOKS=1 (8).
 *
 * v0.9.0 (2026-10-27, Codex fallback): when the DeepSeek chain gives up (every model failed, an
 * "other" error, or DSH would not start), the job hands the task to Codex (gpt-6.1-terra, high,
 * workspace-write, same cwd) through the Codex bridge's own job layer (cfg.codex, see
 * codex-handoff.mjs) and waits for that codex job; this dsh job ends only when it does. With a
 * Codex fallback there are no outage waits. No handoff on noFallback, codexFallback: false, cancel,
 * or deadline. terra is recorded as an author as soon as the codex job exists (conservative).
 *
 * v0.10.0 (2026-10-27, DeepSeek layer): DeepSeek attempts get `--patch cfg.deepseekPatch`
 * (profile/deepseek.yml: workflow / done / output rules, unused tools off) after the model patch,
 * and with reasoningEffort an effort patch (writeEffortPatch). gpt-* attempts and the Codex
 * handoff are unchanged. Rollback: drop the extra --patch (or delete profile/deepseek.yml).
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { currentJobDir, jobCancelled, setProgressNote, spawnLogged, stopChild } from '../mcp-jobs/jobs.mjs'

export const JOB_ID_PATTERN = /^dsh-\d{8}-\d{6}-[0-9a-f]{6}$/
export const FOOTER_PREFIX = '[dsh-mcp] model:'

const RESUME_TASK = '上一个模型因限流或服务错误中断了。请先检查当前工作区里已经做到哪一步，然后继续完成原任务，不要重复已经完成的修改。完成后照原任务要求回复。'
const DIRTY_TASK_HEAD = '工作区里已经有上一位留下的改动（上一个模型做到一半就断了，没有留下可以续接的会话）。请先检查工作区（比如 git status、git diff、相关文件），弄清楚已经做到哪一步，再继续完成下面的原任务，不要重复已经完成的修改。完成后照原任务要求回复。\n\n原任务：\n'
export const DEFAULT_RETRY_DELAYS_MS = [15_000, 45_000]
export const DEFAULT_OUTAGE_WAITS_MS = [10 * 60_000, 20 * 60_000]
// Hard cap on extra rounds after a whole-chain outage; DSH_OUTAGE_WAITS_MS can shorten the waits, never add rounds.
export const MAX_OUTAGE_ROUNDS = 2
const OUTAGE_JITTER = 0.2
const OUTAGE_MARGIN_MS = 5 * 60_000
// An attempt is only started with at least this much of the total budget left.
const MIN_ATTEMPT_MS = 1_000
const GIT_TIMEOUT_MS = 15_000
// The fingerprint after an attempt may run this long even past the deadline or after a cancel (cleanup grace).
export const FINGERPRINT_GRACE_MS = 3_000
const GIT_MAX_ENTRIES = 20_000
// Bridge-only variables; DSH must not see them in its own layered environment.
const BRIDGE_ENV = ['DSH_NODE_PATH', 'DSH_CLI_PATH', 'DSH_ROOT', 'DSH_DEFAULT_CWD', 'DSH_MAX_CONCURRENT', 'AI_JOBS_DIR',
  'DSH_RETRY_DELAYS_MS', 'DSH_OUTAGE_WAITS_MS', 'DSH_FAKE_NOW', 'DSH_TEST_HOOKS', 'DSH_CODEX_MCP_CONFIG']

// ---------- Codex fallback (v0.9.0) ----------
export const CODEX_MODEL = 'gpt-6.1-terra'
export const CODEX_EFFORT = 'high'
export const CODEX_SANDBOX = 'workspace-write'
// No handoff with less than this left of the total budget (Codex would only be cut off).
export const CODEX_MIN_MS = 5 * 60_000
// The codex job's own timeout ends this long before our deadline, so it usually reports its own
// timeout result before we have to cancel it.
const CODEX_DEADLINE_MARGIN_MS = 60_000
const CODEX_MAX_TIMEOUT_MS = 3 * 60 * 60 * 1000
// One codex_wait blocks at most this long, so a cancel is seen within about this time.
const CODEX_POLL_SEC = 2
// Cancel: the codex_cancel reply gets this long, then we watch the codex job's status.json until it
// is terminal: on a dsh cancel within server.mjs's 15 s cancelGraceMs, at the deadline a bit longer.
// (codex's own cancel: TERM, up to 4 s, KILL, up to 3 s.)
const CODEX_CANCEL_WAIT_MS = 3_000
const CODEX_CANCEL_CONFIRM_MS = 8_000
const CODEX_DEADLINE_CONFIRM_MS = 15_000
const CODEX_STOPPED = new Set(['done', 'failed', 'cancelled'])

/** The task Codex gets: what happened on the DeepSeek side, then the original task unchanged. */
export function handoffTask({ task, reasonText, last, attempts, deepseekAuthors }) {
  const diag = (last?.diagnostics || '').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 6).join('\n').slice(0, 800)
  return [
    '【DSH 桥自动转交】这件事先交给 DeepSeek flash（DSH）做，没做成，现在转给你接着做。',
    `- 失败在哪一步：${reasonText}${last ? `；最后一次是 ${last.model} 第 ${last.n} 次（${last.class}: ${last.code}）` : ''}`,
    `- 全部尝试：${attempts || '无'}`,
    `- 错误摘要：${diag || '（没有报错原文）'}`,
    `- DeepSeek 这边${deepseekAuthors.length ? `检测到 ${deepseekAuthors.join('、')} 做过事（调用过工具或改过文件）` : '没检测到改动，但不能保证完全没写'}。`,
    '工作目录里可能有 flash 留下的半成品。先看 `git status`、`git diff`（不在 git 仓库里就看目录现状和文件修改时间），弄清楚已经做到哪一步，再决定接着做还是先还原；不要重复已经完成的修改。',
    '下面是原任务，照它的要求做完并回复。',
    '',
    '原任务：',
    task,
  ].join('\n')
}

/** Fake clock for tests: DSH_FAKE_NOW counts only together with DSH_TEST_HOOKS=1, else null (real time). */
export function testClock(env = process.env) {
  if (env.DSH_TEST_HOOKS !== '1') return null
  const fake = env.DSH_FAKE_NOW
  return fake && !Number.isNaN(Date.parse(fake)) ? () => new Date(fake) : null
}

export function familyOf(modelId) {
  return /^gpt-/.test(modelId) ? 'gpt' : 'deepseek'
}

/** Comma-separated non-negative integers from an env var, or the fallback. */
export function parseMsList(value, fallback) {
  if (typeof value !== 'string' || value.trim() === '') return fallback
  const list = value.split(',').map(s => Number(s.trim()))
  return list.every(n => Number.isInteger(n) && n >= 0) ? list : fallback
}

// 北京时间周一至周五 9:00-18:00（不含 holidays_cn.json 里的节假日）为高峰，避开官方 API。
export function isBeijingPeak(now, holidaysFile) {
  const bj = new Date(now.getTime() + 8 * 3600_000)
  const day = bj.getUTCDay()
  if (day === 0 || day === 6) return false
  const hour = bj.getUTCHours()
  if (hour < 9 || hour >= 18) return false
  let holidays = []
  try { holidays = JSON.parse(readFileSync(holidaysFile, 'utf8')).dates ?? [] } catch {}
  return !holidays.includes(bj.toISOString().slice(0, 10))
}

export function redactDiagnostics(value) {
  return value
    .replace(/(?i:bearer)\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer <redacted>')
    .replace(/((?i:api[_-]?key|token|secret|password))\s*[:=]\s*[^\s,;]+/g, '$1=<redacted>')
}

// ---------- error classes ----------

// Upstream (gateway / provider) codes, matched as whole codes, never as free text.
const UPSTREAM_TRANSIENT = new Set(['no_healthy_account', 'upstream_stream_break', 'rate_limit_exceeded', 'server_error',
  'overloaded_error', 'service_unavailable', 'bad_gateway', 'gateway_timeout'])
const UPSTREAM_QUOTA = /^(?:insufficient_quota|insufficient_balance|quota_exceeded|billing_hard_limit_reached)$/
const UPSTREAM_CREDENTIAL = /^(?:invalid_api_key|authentication_error|unauthorized|account_sign_in_required)$/
// DSH's own structured codes (LlmError.code); AUTH and TIMEOUT are not decisive on purpose:
// pi-ai tags any message containing "401" as AUTH (a 503 no_healthy_account page carries a 401
// title), and TIMEOUT also covers non-upstream waits.
const DSH_TRANSIENT = new Set(['RATE_LIMIT', 'SERVER', 'TRANSPORT', 'EMPTY_RESPONSE'])
const DSH_QUOTA = new Set(['QUOTA', 'ACCOUNT_QUOTA'])
const DSH_CREDENTIAL = new Set(['MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'ACCOUNT_SIGN_IN_REQUIRED'])
// Exact phrases, matched only inside the structured error message (never the model's output).
// Deliberately no bare "timed out" and no bare "quota".
const QUOTA_PHRASES = [
  [/\bInsufficient Balance\b/i, 'insufficient_balance'],
  [/\binsufficient[_ ]quota\b/i, 'insufficient_quota'],
  [/\binsufficient[_ ](?:credits?|funds)\b/i, 'insufficient_credits'],
  [/\bquota[_ ](?:exceeded|exhausted)\b/i, 'quota_exceeded'],
  [/\bexceeded (?:your|the) (?:current )?quota\b/i, 'quota_exceeded'],
  [/\bout of (?:credits|quota)\b/i, 'quota_exceeded'],
]
// Channel-level refusals (2026-10-30): workbuddy wraps upstream 11128 "Illegal API invocation from an
// unapproved channel" in a 400 content_blocked body. That is the channel, not the prompt, so the next
// channel may work. A content_blocked without these markers stays "other".
const CHANNEL_PHRASES = [
  [/\\?"code\\?"\s*:\s*11128\b/, 'unapproved_channel_11128'],
  [/\bunapproved channel\b/i, 'unapproved_channel'],
  [/\bfailed channel verification\b/i, 'unapproved_channel'],
]
const TRANSIENT_PHRASES = [
  [/Account selection timed out/i, 'account_selection_timeout'],
  [/\bsafe to retry\b/i, 'safe_to_retry'],
  [/\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE)\b|\bfetch failed\b|\bsocket hang up\b/, 'network'],
]

/**
 * The structured error of one failed attempt: { code, message } from the `turn_end` event,
 * else the last `dsh: CODE: message` stderr line, else null.
 */
export function extractError(turnError, stderrText) {
  if (turnError && (turnError.code || turnError.message)) {
    return { code: String(turnError.code ?? ''), message: String(turnError.message ?? '') }
  }
  const lines = String(stderrText || '').split('\n').filter(l => /^dsh: [A-Z][A-Z0-9_]+: /.test(l))
  if (lines.length === 0) return null
  const m = /^dsh: ([A-Z][A-Z0-9_]+): (.*)$/.exec(lines[lines.length - 1])
  return { code: m[1], message: m[2] }
}

function upstreamCodes(message) {
  const codes = []
  // JSON bodies: {"code":"no_healthy_account",...} (also when escaped inside another string)
  for (const m of message.matchAll(/\\?"(?:code|type)\\?"\s*:\s*\\?"([A-Za-z0-9_.-]+)\\?"/g)) codes.push(m[1].toLowerCase())
  // Leading "upstream_xxx:" prefix, e.g. "upstream_stream_break: ..."
  const lead = /^\s*(upstream_[a-z_]+)\s*:/i.exec(message)
  if (lead) codes.push(lead[1].toLowerCase())
  return codes
}

function httpStatus(message) {
  const m = /^\s*(\d{3})\s*[:\s]/.exec(message) || /\b(?:HTTP|status(?: code)?)\s*[:=]?\s*(\d{3})\b/i.exec(message)
  return m ? Number(m[1]) : undefined
}

/**
 * Classify one failed attempt. `error` is extractError's result (or null).
 * Returns { class: 'transient'|'quota'|'channel'|'credential'|'other', code }.
 * Order: credential, then quota, then channel, then transient, each from upstream codes, DSH codes and exact
 * phrases; then the HTTP status. So "RATE_LIMIT: 429: Insufficient Balance" is quota (no retry of
 * the same model), not transient.
 */
export function classifyFailure(error) {
  if (!error) return { class: 'other', code: 'no_error_info' }
  const message = error.message || ''
  const dshCode = (error.code || '').toUpperCase()
  const codes = upstreamCodes(message)
  const phrase = (list) => list.find(([re]) => re.test(message))?.[1]
  // 1. credential
  let code = codes.find(c => UPSTREAM_CREDENTIAL.test(c))
  if (code) return { class: 'credential', code }
  if (DSH_CREDENTIAL.has(dshCode)) return { class: 'credential', code: dshCode }
  // 2. quota: an explicit quota statement wins over generic rate-limit / server wrappers
  code = codes.find(c => UPSTREAM_QUOTA.test(c))
  if (code) return { class: 'quota', code }
  if (DSH_QUOTA.has(dshCode)) return { class: 'quota', code: dshCode }
  code = phrase(QUOTA_PHRASES)
  if (code) return { class: 'quota', code }
  // 3. channel refused by upstream
  code = phrase(CHANNEL_PHRASES)
  if (code) return { class: 'channel', code }
  // 4. transient
  code = codes.find(c => UPSTREAM_TRANSIENT.has(c))
  if (code) return { class: 'transient', code }
  if (DSH_TRANSIENT.has(dshCode)) return { class: 'transient', code: dshCode }
  code = phrase(TRANSIENT_PHRASES)
  if (code) return { class: 'transient', code }
  // 5. HTTP status (leading "503: ..." or "status 503"), not any number in the body
  const status = httpStatus(message)
  if (status === 429 || (status >= 500 && status <= 599)) return { class: 'transient', code: `HTTP ${status}` }
  if (status === 402) return { class: 'quota', code: 'HTTP 402' }
  if (status === 401 || status === 403) return { class: 'credential', code: `HTTP ${status}` }
  if (dshCode === 'AUTH') return { class: 'credential', code: 'AUTH' }
  return { class: 'other', code: dshCode || (status ? `HTTP ${status}` : 'unknown') }
}

// ---------- v0.10: DeepSeek layer and reasoning effort ----------

export const REASONING_EFFORTS = ['low', 'medium', 'high', 'max']
// DeepSeek routes in the headless profile declare only low/high/max; DSH rejects an undeclared
// effort before the request (UNSUPPORTED_REASONING_EFFORT, an "other" error). So medium goes out as high.
const DEEPSEEK_EFFORT_SENT = { low: 'low', medium: 'high', high: 'high', max: 'max' }

// One YAML scalar on a `key: value` line: double-quoted, single-quoted ('' escapes ') or plain,
// with an optional trailing # comment. Returns the string, or undefined when it cannot be read.
function yamlScalar(raw) {
  const v = raw.trim()
  if (v.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"\s*(#.*)?$/.exec(v)
    if (!m) return undefined
    try { return JSON.parse(`"${m[1]}"`) } catch { return undefined }
  }
  if (v.startsWith("'")) {
    const m = /^'((?:[^']|'')*)'\s*(#.*)?$/.exec(v)
    return m ? m[1].replace(/''/g, "'") : undefined
  }
  const plain = v.replace(/(^|\s)#.*$/, '').trim()
  return plain && !/^[[{&*!|>%@`]/.test(plain) ? plain : undefined
}

/**
 * provider and model from the `config:` block of the agent-default-model row of a model patch.
 * Only that row counts; quotes and trailing comments are handled. Returns { provider, model } or { error }.
 */
export function parseDefaultModel(text) {
  const lines = text.split(/\r?\n/)
  const indentOf = (l) => /^ */.exec(l)[0].length
  const isBlank = (l) => /^\s*(#.*)?$/.test(l)
  const rows = []
  lines.forEach((l, i) => {
    const m = /^( *)- +id:(.*)$/.exec(l)
    if (m && yamlScalar(m[2]) === 'agent-default-model') rows.push({ i, dash: m[1].length })
  })
  if (rows.length === 0) return { error: '没有 agent-default-model 这一行' }
  if (rows.length > 1) return { error: `agent-default-model 出现了 ${rows.length} 次` }
  const { i: start, dash } = rows[0]
  // The row's keys sit at the column of `id:`; it ends at the next line indented no deeper than the dash.
  const keyCol = lines[start].indexOf('id:')
  let end = start + 1
  while (end < lines.length && (isBlank(lines[end]) || indentOf(lines[end]) > dash)) end++
  const cfgAt = []
  for (let j = start + 1; j < end; j++) {
    if (!isBlank(lines[j]) && indentOf(lines[j]) === keyCol && /^ *config:\s*(#.*)?$/.test(lines[j])) cfgAt.push(j)
  }
  if (cfgAt.length !== 1) return { error: cfgAt.length ? 'agent-default-model 下有多个 config:' : 'agent-default-model 下没有 config: 块' }
  let childCol
  const found = {}
  for (let j = cfgAt[0] + 1; j < end; j++) {
    const l = lines[j]
    if (isBlank(l)) continue
    const ind = indentOf(l)
    if (ind <= keyCol) break
    if (childCol === undefined) childCol = ind
    if (ind !== childCol) continue
    const m = /^ *([A-Za-z_][\w-]*):(.*)$/.exec(l)
    if (!m || (m[1] !== 'provider' && m[1] !== 'model')) continue
    if (found[m[1]] !== undefined) return { error: `config 下 ${m[1]} 写了两次` }
    const v = yamlScalar(m[2])
    if (v === undefined) return { error: `config 下 ${m[1]} 的值读不出来：${m[2].trim()}` }
    if (v.trim() === '') return { error: `config 下 ${m[1]} 是空值：${m[2].trim()}` }
    found[m[1]] = v
  }
  if (found.provider === undefined || found.model === undefined) return { error: 'agent-default-model 的 config 下找不到 provider/model' }
  return { provider: found.provider, model: found.model }
}

/**
 * The effort patch for one model: agent-default-model with provider and model copied from the
 * model patch (DSH replaces a row's whole config block) plus reasoningEffort.
 * Returns { path, sent } or { error }.
 */
export function writeEffortPatch(modelPatchPath, effort, outDir) {
  let text
  try { text = readFileSync(modelPatchPath, 'utf8') } catch (e) { return { error: `读不到模型补丁 ${modelPatchPath}：${e.message}` } }
  const parsed = parseDefaultModel(text)
  if (parsed.error) return { error: `模型补丁 ${basename(modelPatchPath)}：${parsed.error}` }
  const { provider, model } = parsed
  const sent = DEEPSEEK_EFFORT_SENT[effort]
  const path = join(outDir, `effort_${basename(modelPatchPath, '.yml')}_${sent}.yml`)
  try {
    writeFileSync(path, ['- id: agent-default-model', '  name: "@deepseek-ai/dsh-agent-default-model"', '  config:',
      `    provider: ${JSON.stringify(provider)}`, `    model: ${JSON.stringify(model)}`, `    reasoningEffort: ${sent}`, ''].join('\n'))
  } catch (e) { return { error: `effort 补丁写不进 ${outDir}：${e.message}` } }
  return { path, sent }
}

// ---------- one DSH run ----------

function boundedAppend(state, chunk, limit) {
  if (state.text.length >= limit) { state.truncated = true; return }
  const remaining = limit - state.text.length
  state.text += chunk.slice(0, remaining)
  if (chunk.length > remaining) state.truncated = true
}

/**
 * Did this step do real work? DSH emits `step_end` with zero usage even for a request that
 * failed before the model answered (three no_healthy_account
 * attempts), so a bare step_end does not count; a tool call or output tokens do.
 */
function stepDidWork(event) {
  const u = event.usage
  if (!u || typeof u !== 'object') return true
  if (u.outputTokens !== undefined) return Number(u.outputTokens) > 0
  return Number(u.totalTokens) > 0
}

function runDsh({ nodePath, cliPath, task, cwd, timeoutMs, outputLimit, patchPaths, sessionId, spawn, stop }) {
  return new Promise((resolveResult) => {
    // stdout is a JSONL event stream; keep only what we need instead of the raw text.
    const events = { sessionId: undefined, finalText: '', texts: '', turnError: null, progressed: false }
    let pendingLine = ''
    const stderr = { text: '', truncated: false }
    const onEventLine = (line) => {
      if (line.trim().length === 0) return
      let event
      try { event = JSON.parse(line) } catch { return }
      if (event.type === 'session' && typeof event.sessionId === 'string') events.sessionId = event.sessionId
      else if (event.type === 'final' && typeof event.text === 'string') events.finalText = event.text
      else if (event.type === 'text' && typeof event.text === 'string' && events.texts.length < outputLimit) events.texts += event.text
      else if (event.type === 'tool_call') events.progressed = true
      else if (event.type === 'status' && event.phase === 'step_end' && stepDidWork(event)) events.progressed = true
      else if (event.type === 'status' && event.phase === 'turn_end' && event.reason?.kind === 'error') {
        const e = event.reason.error ?? {}
        events.turnError = { code: e.code === undefined ? '' : String(e.code), message: String(e.message ?? 'unknown turn error') }
      }
    }
    const childEnv = { ...process.env }
    for (const key of BRIDGE_ENV) delete childEnv[key]
    // v0.10: the model patch first, then (DeepSeek only) the DeepSeek layer and the effort patch.
    const args = [cliPath, '--profile', 'headless', ...patchPaths.flatMap(p => ['--patch', p]), '--json']
    if (sessionId !== undefined) args.push('--session-id', sessionId)
    args.push(task)
    let child
    try {
      child = spawn(nodePath, args, { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolveResult({ kind: 'error', error })
      return
    }
    let settled = false
    let timedOut = false
    const snapshot = () => ({
      sessionId: events.sessionId, turnError: events.turnError, progressed: events.progressed,
    })
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveResult(result)
    }

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      pendingLine += String(chunk)
      let newline
      while ((newline = pendingLine.indexOf('\n')) >= 0) {
        onEventLine(pendingLine.slice(0, newline))
        pendingLine = pendingLine.slice(newline + 1)
      }
    })
    child.stderr.on('data', chunk => boundedAppend(stderr, String(chunk), outputLimit))
    child.once('error', error => finish({ kind: 'error', error }))
    child.once('close', (code, signal) => {
      onEventLine(pendingLine)
      const output = events.finalText || events.texts
      finish({
        kind: 'exit', code, signal, timedOut,
        stdout: output.slice(0, outputLimit), stdoutTruncated: output.length > outputLimit,
        stderr: stderr.text, stderrTruncated: stderr.truncated,
        ...snapshot(),
      })
    })

    // TERM, then KILL after 5 s; if the pipes still do not close, return without waiting for them.
    const timer = setTimeout(() => {
      timedOut = true
      stop(child, () => finish({
        kind: 'exit', code: null, signal: 'SIGKILL', timedOut,
        stdout: (events.finalText || events.texts).slice(0, outputLimit), stdoutTruncated: false,
        stderr: `${stderr.text}\n(DSH did not exit after SIGKILL; stopped waiting)`, stderrTruncated: stderr.truncated,
        ...snapshot(),
      }))
    }, timeoutMs)
  })
}

// ---------- workspace fingerprint ----------

/** Path of `dir` relative to the repo `top`, or null when it is outside (or is the whole repo). */
function relInside(top, dir) {
  let real
  try { real = realpathSync(dir) } catch { real = resolve(dir) }
  const rel = relative(top, real)
  if (rel === '' || rel === '..' || rel.startsWith(`..${'/'}`) || isAbsolute(rel)) return null
  return rel
}

/** Entries of `git status --porcelain=v1 -z`: { line, path }; a rename/copy keeps its source in `line`. */
function porcelainEntries(out) {
  const parts = out.split('\0')
  const entries = []
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]
    if (!e) continue
    const entry = { line: e, path: e.slice(3) }
    if (/[RC]/.test(e.slice(0, 2)) && parts[i + 1]) entry.line += `\0${parts[++i]}`
    entries.push(entry)
  }
  return entries
}

/**
 * Hash of `git status --porcelain` plus size/mtime of every listed path, so editing an
 * already-modified file also changes it. null when cwd is not inside a git work tree, or git
 * failed, timed out or was aborted. Paths under `excludeDirs` (the bridge's own job dirs:
 * stdout.log, status.json, lineage.json …) are left out, so the bridge's own writes never look
 * like a model's work. A change is only a hint that someone wrote in the repo, not proof of who;
 * above GIT_MAX_ENTRIES entries only the status lines are hashed (no size/mtime).
 */
export function gitFingerprint(cwd, { timeoutMs = GIT_TIMEOUT_MS, excludeDirs = [], signal } = {}) {
  const end = Date.now() + timeoutMs
  const opts = (extra = {}) => ({ timeout: Math.max(1, end - Date.now()), encoding: 'utf8', ...(signal ? { signal } : {}), ...extra })
  return new Promise((resolveFp) => {
    if (signal?.aborted || timeoutMs <= 0) { resolveFp(null); return }
    execFile('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], opts(), (e1, top) => {
      if (e1 || Date.now() >= end) { resolveFp(null); return }
      const root = top.trim()
      execFile('git', ['-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], opts({ maxBuffer: 64 * 1024 * 1024 }), (e2, stdout) => {
        if (e2) { resolveFp(null); return }
        const excluded = excludeDirs.filter(Boolean).map(d => relInside(root, d)).filter(Boolean)
        const entries = porcelainEntries(stdout)
          .filter(e => !excluded.some(x => e.path === x || e.path.startsWith(`${x}/`)))
        const hash = createHash('sha256')
        for (const e of entries) hash.update(`${e.line}\n`)
        if (entries.length <= GIT_MAX_ENTRIES) {
          for (const e of entries) {
            try { const st = statSync(join(root, e.path)); hash.update(`\n${e.path}\t${st.size}\t${st.mtimeMs}`) } catch {}
          }
        }
        resolveFp(hash.digest('hex'))
      })
    })
  })
}

// ---------- lineage ----------

function writeJsonAtomic(path, value) {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(tmp, path)
}

const isStr = v => typeof v === 'string'
const jobIds = v => (Array.isArray(v) ? v.filter(x => isStr(x) && JOB_ID_PATTERN.test(x)) : [])

/**
 * What a child job inherits from its parent: authors, families, whether that author record is
 * complete, the ancestors whose authors are unknown, and the parent's persisted warnings.
 * `notes` are this job's own reminders (shown in the reply and persisted as warnings).
 * Whenever the parent's authors cannot be fully known, families gets "unknown": "do not know
 * whether GPT wrote it" must never read as "GPT did not write it".
 */
export function readParentLineage(parentDir, parentJobId) {
  const unknown = (authors, note, extraAncestors = []) => ({
    authors, families: familiesOf(authors, ['unknown']), complete: false,
    unknownAncestors: [...new Set([parentJobId, ...extraAncestors])], warnings: [], notes: [note],
  })
  const path = join(parentDir, 'lineage.json')
  if (existsSync(path)) {
    let l
    try { l = JSON.parse(readFileSync(path, 'utf8')) } catch {}
    const valid = l && typeof l === 'object' && (l.version === 1 || l.version === 2)
      && (l.jobId === undefined || l.jobId === null || l.jobId === parentJobId)
      && Array.isArray(l.authors) && l.authors.every(isStr)
      && Array.isArray(l.families) && l.families.every(isStr) && isStr(l.outcome)
    if (!valid) return unknown([], `提醒：父任务 ${parentJobId} 的 lineage.json 读不了或结构不对，没有继承作者，families 记为 unknown，审计方请按"作者不明"处理。`)
    const authors = [...new Set(l.authors)]
    const warnings = Array.isArray(l.warnings) ? l.warnings.filter(isStr) : []
    const ancestors = jobIds(l.unknownAncestors)
    const notes = []
    let complete = true
    if (l.outcome === 'running') {
      complete = false
      ancestors.push(parentJobId)
      notes.push(`提醒：父任务 ${parentJobId} 还没跑完（或中途死掉），作者可能不全，families 记为 unknown。`)
    }
    if (l.version === 1 && isStr(l.parentJobId) && l.parentJobId) {
      // v1 (bridge v0.8.0 before the §3 fix) did not persist whether its own ancestors were known.
      complete = false
      ancestors.push(l.parentJobId)
      notes.push(`提醒：父任务 ${parentJobId} 是 v1 谱系，没记它的祖先 ${l.parentJobId} 作者是否完整，families 记为 unknown。`)
    }
    if (l.version === 2 && l.complete !== true) {
      complete = false
      notes.push(`提醒：父任务 ${parentJobId} 的作者记录不全${ancestors.length ? `（作者不明的祖先：${[...new Set(ancestors)].join(', ')}）` : ''}，families 记为 unknown。`)
    }
    const families = complete ? l.families : [...l.families, 'unknown']
    return { authors, families: familiesOf(authors, families), complete, unknownAncestors: [...new Set(ancestors)], warnings, notes }
  }
  // Parent from bridge v0.7 or older: only the model named on its footer is known.
  try {
    const final = readFileSync(join(parentDir, 'final.md'), 'utf8')
    const m = /^\[dsh-mcp\] model: ([^;\s]+)/m.exec(final)
    if (m && m[1] !== 'none') {
      return unknown([m[1]], `提醒：父任务 ${parentJobId} 是旧版桥跑的，没有 lineage.json，只继承了它结尾行的模型 ${m[1]}，作者可能不全，families 记为 unknown。`)
    }
  } catch {}
  return unknown([], `提醒：父任务 ${parentJobId} 不存在或没有作者记录，没有继承作者，families 记为 unknown。`)
}

function familiesOf(authors, extra = []) {
  const set = new Set([...authors.map(familyOf), ...extra])
  return ['deepseek', 'gpt'].filter(f => set.has(f)).concat([...set].filter(f => f !== 'deepseek' && f !== 'gpt').sort())
}

/** Neutralize lines that would look like our footer, so the result has exactly one. */
export function neutralizeFooters(text) {
  return String(text).replace(/^\[dsh-mcp\] model:/gm, '（引用）[dsh-mcp] model:')
}

// ---------- the executor ----------

/**
 * @param {object} cfg
 *   nodePath, cliPath, modelsDir, models[{id,file,attempts,offPeakOnly?,explicitOnly?}], holidaysFile
 *   retryDelaysMs, outageWaitsMs   wait lists (defaults from DSH_RETRY_DELAYS_MS / DSH_OUTAGE_WAITS_MS);
 *                    at most MAX_OUTAGE_ROUNDS outage waits are used, whatever the list length
 *   now()            clock for the peak check (default: real time; DSH_FAKE_NOW only with DSH_TEST_HOOKS=1)
 *   random()         jitter source
 *   fingerprint(cwd, { timeoutMs, excludeDirs, signal })   workspace fingerprint (default gitFingerprint)
 *   isCancelled(), setNote(), jobDir(), jobsRoot, spawn, stop, log   (defaults: jobs.mjs / no-op)
 *   codex()          optional factory of the Codex fallback client (codex-handoff.mjs shape:
 *                    start / wait / cancel / close). Without it there is no handoff (old behaviour).
 *   codexMinMs, codexPollSec   handoff only with this much budget left; one codex_wait block
 *   deepseekPatch    optional v0.10 DeepSeek layer, added after the model patch for DeepSeek models
 *                    only, and only while the file exists
 */
export function createExecutor(cfg) {
  const models = cfg.models
  const retryDelays = cfg.retryDelaysMs ?? parseMsList(process.env.DSH_RETRY_DELAYS_MS, DEFAULT_RETRY_DELAYS_MS)
  const outageWaits = (cfg.outageWaitsMs ?? parseMsList(process.env.DSH_OUTAGE_WAITS_MS, DEFAULT_OUTAGE_WAITS_MS)).slice(0, MAX_OUTAGE_ROUNDS)
  const now = cfg.now ?? testClock() ?? (() => new Date())
  const random = cfg.random ?? Math.random
  const isCancelled = cfg.isCancelled ?? jobCancelled
  const setNote = cfg.setNote ?? setProgressNote
  const jobDir = cfg.jobDir ?? currentJobDir
  const spawn = cfg.spawn ?? spawnLogged
  const stop = cfg.stop ?? stopChild
  const log = cfg.log ?? (() => {})
  const fingerprint = cfg.fingerprint ?? gitFingerprint

  const codexMinMs = cfg.codexMinMs ?? CODEX_MIN_MS
  const codexPollSec = cfg.codexPollSec ?? CODEX_POLL_SEC

  return async function execute({ task, cwd, timeoutMs, outputLimit, model: firstModel, noFallback = false, parentJobId, codexFallback = true, reasoningEffort }) {
    const startedMs = Date.now()
    const deadline = startedMs + timeoutMs
    const remaining = () => deadline - Date.now()

    // Sleeps never run past the deadline; false when cancelled.
    async function sleepUnlessCancelled(ms) {
      const end = Math.min(Date.now() + ms, deadline)
      while (Date.now() < end) {
        if (isCancelled()) return false
        await new Promise(r => setTimeout(r, Math.min(1_000, end - Date.now())))
      }
      return !isCancelled()
    }
    // A fingerprint before an attempt is aborted as soon as the job is cancelled.
    async function abortableFingerprint(opts) {
      const ac = new AbortController()
      const poll = setInterval(() => { if (isCancelled()) ac.abort() }, 200)
      try { return await fingerprint(cwd, { ...opts, signal: ac.signal }) } finally { clearInterval(poll) }
    }

    const dir = jobDir() || ''
    const jobId = dir ? basename(dir) : null
    const jobsRootDir = dir ? dirname(dir) : cfg.jobsRoot
    // The bridge's own files (this and every other job of the shared root) are not the model's work.
    const excludeDirs = [jobsRootDir, dir].filter(Boolean)
    const lineage = {
      version: 2, jobId, parentJobId: parentJobId ?? null, sessionId: null,
      authors: [], families: [], complete: true, unknownAncestors: [], warnings: [],
      attempts: [], skipped: [], outcome: 'running',
      reasoningEffort: reasoningEffort ?? null,
    }
    const ownAuthors = []
    let inherited = { authors: [], families: [], complete: true, unknownAncestors: [], warnings: [], notes: [] }
    if (parentJobId) {
      if (parentJobId === jobId) inherited.notes = [`提醒：parentJobId ${parentJobId} 就是本任务自己，忽略。`]
      else {
        inherited = jobsRootDir ? readParentLineage(join(jobsRootDir, parentJobId), parentJobId) : {
          authors: [], families: ['unknown'], complete: false, unknownAncestors: [parentJobId], warnings: [],
          notes: [`提醒：找不到任务目录，父任务 ${parentJobId} 的作者没有继承，families 记为 unknown。`],
        }
      }
    }
    const ownNotes = [...inherited.notes]
    let ownComplete = true
    const credentialModels = []
    let lastModel = null
    let resumedSession = null
    let openAttempt = null // an attempt whose author status is not recorded yet

    const refreshAuthors = () => {
      lineage.complete = inherited.complete && ownComplete
      lineage.unknownAncestors = [...inherited.unknownAncestors]
      lineage.warnings = [...new Set([...inherited.warnings, ...ownNotes])]
      lineage.authors = [...new Set([...inherited.authors, ...ownAuthors])]
      lineage.families = familiesOf(lineage.authors, [...inherited.families, ...(lineage.complete ? [] : ['unknown'])])
    }
    refreshAuthors()
    const saveLineage = () => {
      if (!dir) return
      try { writeJsonAtomic(join(dir, 'lineage.json'), lineage) } catch (e) { log(`lineage.json not written: ${e.message}`) }
    }
    const footer = () => {
      const skipped = lineage.skipped.length ? lineage.skipped.map(s => `${s.model}(${s.reason})`).join(', ') : 'none'
      return `${FOOTER_PREFIX} ${lastModel ?? 'none'}; families: ${lineage.families.join(',') || 'none'}; authors: ${lineage.authors.join(', ') || 'none'}; attempts: ${lineage.attempts.length}; skipped: ${skipped}${resumedSession ? `; resumed session ${resumedSession}` : ''}${parentJobId ? `; parent ${parentJobId}` : ''}${lineage.codexJobId ? `; codex: ${lineage.codexJobId}` : ''}`
    }
    const finish = (outcome, body, isError) => {
      if (openAttempt) {
        // The run broke off inside an attempt: whether that model wrote anything is unknown.
        ownComplete = false
        ownNotes.push(`提醒：本任务在 ${openAttempt.model} 的第 ${openAttempt.n} 次尝试中途出错，没确认它有没有改文件，families 记为 unknown。`)
        lineage.attempts.push({ ...openAttempt, class: 'error', code: 'interrupted', endedAt: new Date().toISOString() })
        openAttempt = null
      }
      refreshAuthors()
      lineage.outcome = outcome
      saveLineage()
      const notes = [...credentialModels.map(m => `凭据问题：${m}，需要用户处理`), ...ownNotes]
      const text = `${neutralizeFooters(body).replace(/\s+$/, '')}${notes.length ? `\n\n${notes.join('\n')}` : ''}\n\n${footer()}`
      return { text, isError }
    }
    const cancelled = () => finish('cancelled', 'DSH cancelled.', true)
    const summary = () => lineage.attempts.filter(a => a.mode !== 'codex').map(a => `${a.model} #${a.n} (${a.class}: ${a.code})`).join('; ')
    const skipPeak = (model, when) => {
      if (!lineage.skipped.some(s => s.model === model.id && s.reason === 'peak')) lineage.skipped.push({ model: model.id, reason: 'peak' })
      log(`skipping ${model.id} during Beijing peak hours (${when})`)
    }
    // v0.10: --patch list of one attempt. gpt-* models get only their model patch (old behaviour);
    // DeepSeek models also get the DeepSeek layer (when the file exists) and, if asked, the effort patch.
    const effortNoted = new Set()
    const patchesFor = (model, attempt) => {
      const modelPatch = join(cfg.modelsDir, model.file)
      if (familyOf(model.id) !== 'deepseek') return [modelPatch]
      const list = [modelPatch]
      if (cfg.deepseekPatch && existsSync(cfg.deepseekPatch)) { list.push(cfg.deepseekPatch); attempt.deepseekLayer = true }
      if (reasoningEffort !== undefined) {
        const r = writeEffortPatch(modelPatch, reasoningEffort, dir || tmpdir())
        if (r.error) {
          if (!effortNoted.has(r.error)) { effortNoted.add(r.error); ownNotes.push(`提醒：reasoningEffort ${reasoningEffort} 没设上（${r.error}），${model.id} 用的是默认强度。`) }
        } else {
          list.push(r.path)
          attempt.reasoningEffort = r.sent
          const note = `提醒：DeepSeek 不支持 medium，按 high 发送。`
          if (r.sent !== reasoningEffort && !effortNoted.has(note)) { effortNoted.add(note); ownNotes.push(note) }
        }
      }
      return list
    }

    // Codex fallback: only with a client, not switched off, and not for a single-model test run.
    const handoffAllowed = typeof cfg.codex === 'function' && codexFallback !== false && !noFallback
    let lastFailure = null
    let round = 0
    const REASONS = {
      exhausted: '整条 DeepSeek 链都失败了',
      failed: 'DeepSeek 报了不属于上游故障的错误（其他错误），桥不再换 DeepSeek 渠道',
      start_error: 'DSH 进程起不来',
    }

    /** Hand the task to Codex and wait for that codex job; `outcome`/`body` are what the job would end with otherwise. */
    async function handoff(outcome, body) {
      if (isCancelled()) return cancelled()
      if (remaining() < codexMinMs) {
        ownNotes.push(`没有转 Codex：剩余预算不到 ${Math.round(codexMinMs / 60_000)} 分钟。`)
        return finish(outcome, body, true)
      }
      const reasonText = REASONS[outcome] ?? outcome
      const deepseekAuthors = [...ownAuthors]
      const before = summary()
      setNote(`DeepSeek 没做成，转给 Codex ${CODEX_MODEL}`)
      let client
      try { client = cfg.codex() } catch (e) {
        ownNotes.push(`转 Codex 失败：${e instanceof Error ? e.message : String(e)}`)
        return finish(outcome, body, true)
      }
      // Every bridge call races cancel and the deadline (AUDIT 自动转Codex P1-1): a hung Codex bridge
      // must not keep us past the 15 s cancel wrap-up or the deadline.
      const ABORTED = Symbol('aborted')
      const raceStop = async (promise) => {
        let timer
        const stopped = new Promise(ok => {
          const tick = () => { if (isCancelled() || remaining() <= 0) ok(ABORTED); else timer = setTimeout(tick, 200) }
          tick()
        })
        try { return await Promise.race([promise, stopped]) } finally { clearTimeout(timer) }
      }
      const idempotencyKey = `dsh-codexfb-${jobId ?? `${process.pid}-${startedMs}`}`
      const startedRaw = await raceStop(client.start({
        task: handoffTask({ task, reasonText, last: lastFailure, attempts: before, deepseekAuthors }),
        cwd, model: CODEX_MODEL, reasoningEffort: CODEX_EFFORT, sandbox: CODEX_SANDBOX,
        timeoutMs: Math.min(CODEX_MAX_TIMEOUT_MS, Math.max(10_000, remaining() - CODEX_DEADLINE_MARGIN_MS)),
        idempotencyKey,
      }))
      let started = startedRaw === ABORTED ? { error: 'aborted' } : startedRaw
      // The reply may be lost after the codex job was created (P1-2): look the job up by its key.
      // Kill the bridge first (round 2): it handles codex_start synchronously, so after SIGKILL no
      // late job can appear; one that was created already has its key file.
      if (started.error || !started.jobId) {
        if (client.abort) await client.abort()
        const found = client.findByKey ? client.findByKey(idempotencyKey) : null
        if (found) started = { jobId: found, recovered: true }
      }
      if (started.error || !started.jobId) {
        client.close()
        if (startedRaw === ABORTED) return isCancelled() ? cancelled() : finish('timeout', `DSH timed out: total budget of ${String(timeoutMs)} ms used up while handing over to Codex.\n\n${body}`, true)
        ownNotes.push(`转 Codex 失败：${String(started.error || 'no job_id').slice(0, 500)}`)
        return finish(outcome, body, true)
      }
      const codexJobId = started.jobId
      if (started.recovered) ownNotes.push(`提醒：codex_start 没有正常回话，按幂等键找回了 codex 任务 ${codexJobId}。`)
      log(`handed off to codex job ${codexJobId} (${outcome})`)
      // terra counts as an author from here on: once the codex job exists it may write.
      const attempt = {
        model: CODEX_MODEL, n: 1, round: round + 1, mode: 'codex', via: 'codex', codexJobId, class: null, code: null,
        progressed: true, startedAt: new Date().toISOString(), endedAt: null,
      }
      lineage.codexJobId = codexJobId
      lineage.handoff = { codexJobId, reason: outcome, model: CODEX_MODEL, reasoningEffort: CODEX_EFFORT, sandbox: CODEX_SANDBOX, at: attempt.startedAt }
      lineage.attempts.push(attempt)
      lastModel = CODEX_MODEL
      if (!ownAuthors.includes(CODEX_MODEL)) ownAuthors.push(CODEX_MODEL)
      refreshAuthors()
      saveLineage()
      const head = `DeepSeek 没做成（${reasonText}），已自动转给 Codex：model ${CODEX_MODEL}，reasoningEffort ${CODEX_EFFORT}，sandbox ${CODEX_SANDBOX}，codex job_id: ${codexJobId}。\nDeepSeek 这边的尝试：${before || '无'}`
      // Cancel the codex job and wait (bounded) until it really ended (P1-3): codex_cancel only sends TERM.
      const stopCodex = async (waitMs) => {
        let timer
        const sent = await Promise.race([client.cancel(codexJobId), new Promise(ok => { timer = setTimeout(() => ok(null), CODEX_CANCEL_WAIT_MS) })])
        clearTimeout(timer)
        client.close()
        const end = Date.now() + waitMs
        // "lost" with leftover CLI groups is not stopped (round 2): the CLI may still be writing.
        const read = () => {
          const v = client.jobState ? client.jobState(codexJobId) : null
          return v && typeof v === 'object' ? v : { state: v ?? null }
        }
        // "lost" never counts (Astra round 3): its CLI groups may have been recorded too late to be
        // listed. Only done / failed / cancelled — written by a live worker after its groups emptied.
        const stoppedOf = (v) => CODEX_STOPPED.has(v.state) && !(v.leftoverGroups?.length)
        let st = read()
        while (client.jobState && !stoppedOf(st) && Date.now() < end) {
          await new Promise(r => setTimeout(r, 300))
          st = read()
        }
        const confirmed = stoppedOf(st)
        const state = st.leftoverGroups?.length ? `${st.state}，进程组 ${st.leftoverGroups.join(', ')} 还活着` : st.state
        const what = sent === null ? '取消请求没有及时回话' : `取消请求：${String(sent).split('\n')[0].slice(0, 160)}`
        return {
          confirmed, state,
          text: confirmed ? `codex 任务 ${codexJobId} 已停止（${state}）` : `已对 codex 任务 ${codexJobId} 发出取消（${what}），但本任务结束时它还没停（状态 ${state ?? '未知'}），可能还在改工作区，请用 codex_result 确认`,
        }
      }
      try {
        for (;;) {
          if (isCancelled()) {
            const r = await stopCodex(CODEX_CANCEL_CONFIRM_MS)
            Object.assign(attempt, { class: 'cancelled', code: r.confirmed ? 'cancelled' : 'cancel_unconfirmed', endedAt: new Date().toISOString() })
            ownNotes.push(`本任务被取消；${r.text}。`)
            return finish('cancelled', `DSH cancelled.\n\n${head}`, true)
          }
          if (remaining() <= 0) {
            const r = await stopCodex(CODEX_DEADLINE_CONFIRM_MS)
            Object.assign(attempt, { class: 'timeout', code: r.confirmed ? 'deadline' : 'deadline_cancel_unconfirmed', endedAt: new Date().toISOString() })
            return finish('timeout', `DSH timed out: total budget of ${String(timeoutMs)} ms used up while waiting for codex job ${codexJobId}; ${r.text}.\n\n${head}`, true)
          }
          const w = await raceStop(client.wait(codexJobId, Math.max(1, Math.min(codexPollSec, Math.ceil(remaining() / 1000)))))
          if (w === ABORTED) continue
          if (!w.finished) { setNote(`转 Codex：${codexJobId} ${w.state}${w.note ? `；${w.note}` : ''}`); continue }
          client.close()
          Object.assign(attempt, { class: w.isError ? 'failed' : 'success', code: w.state, endedAt: new Date().toISOString() })
          return finish(w.isError ? 'codex_failed' : 'codex_success', `${head}\n\n## Codex 的结果\n${String(w.text ?? '').slice(0, outputLimit)}`, !!w.isError)
        }
      } catch (e) {
        client.close()
        Object.assign(attempt, { class: 'error', code: 'handoff_error', endedAt: new Date().toISOString() })
        return finish('error', `dsh run failed while waiting for codex job ${codexJobId}: ${e instanceof Error ? e.message : String(e)}. The codex job may still be running: codex_result { job_id: "${codexJobId}" }.\n\n${head}`, true)
      }
    }

    try {
      saveLineage()
      // explicitOnly models never join the automatic chain; a named one runs first, then the chain.
      // noFallback: only the named model (its own retries and outage rounds included).
      const named = firstModel === undefined ? undefined : models.find(m => m.id === firstModel)
      const chain = models.filter(m => !m.explicitOnly)
      let order
      if (named && noFallback) order = [named]
      else if (named && named.explicitOnly) order = [named, ...chain]
      else {
        const startIndex = named ? chain.indexOf(named) : 0
        order = [...chain.slice(startIndex), ...chain.slice(0, startIndex)]
      }
      log(`starting job ${jobId ?? '(no job dir)'} in ${cwd}`)

      // Resume state across models and rounds: a session to continue, or a dirty workspace without one.
      let resumeSession
      let dirtyWorkspace = false

      for (round = 0; ; round++) {
        let roundProgress = false
        const roundClasses = []
        let budgetOut = false
        // In peak hours an offPeakOnly model still runs once every other model
        // of this round has failed. A named one is moved to the end of the round instead of being dropped.
        const roundOrder = [...order]
        const othersFailed = (model) => {
          const others = order.filter(m => m !== model && !m.offPeakOnly)
          return others.length > 0 && others.every(m => lineage.attempts.some(a => a.model === m.id && a.round === round + 1 && a.class !== 'success'))
        }
        const peakBlocked = (model, when) => {
          if (!model.offPeakOnly || !isBeijingPeak(now(), cfg.holidaysFile)) return false
          if (othersFailed(model)) {
            lineage.skipped = lineage.skipped.filter(x => !(x.model === model.id && x.reason === 'peak'))
            log(`${model.id} runs in Beijing peak hours: every other model failed (${when})`)
            return false
          }
          skipPeak(model, when)
          if (roundOrder.indexOf(model) === roundOrder.lastIndexOf(model)) roundOrder.push(model)
          return true
        }
        for (let i = 0; i < roundOrder.length; i++) {
          const model = roundOrder[i]
          for (let n = 1; n <= model.attempts; n++) {
            if (peakBlocked(model, 'before the attempt')) break
            if (n > 1) {
              const delay = retryDelays[Math.min(n - 2, retryDelays.length - 1)] ?? 0
              // No time for this retry: move on to the next model (it needs no delay).
              if (remaining() < delay + MIN_ATTEMPT_MS) break
              setNote(`model ${model.id}: waiting ${Math.round(delay / 1000)}s before retry ${n}/${model.attempts}`)
              if (!await sleepUnlessCancelled(delay)) return cancelled()
            }
            // A cancelled job must not start the next model (the worker is stopping its process groups).
            if (isCancelled()) return cancelled()
            if (remaining() < MIN_ATTEMPT_MS) { budgetOut = true; break }
            const failedSoFar = lineage.attempts.length
            setNote(`model ${model.id}${model.attempts > 1 ? ` attempt ${n}/${model.attempts}` : ''}${round > 0 ? ` round ${round + 1}` : ''}${failedSoFar ? ` (after ${failedSoFar} failed attempt${failedSoFar > 1 ? 's' : ''})` : ''}`)

            const mode = resumeSession !== undefined ? 'resume' : dirtyWorkspace ? 'new-dirty' : 'new'
            const before = await abortableFingerprint({ timeoutMs: Math.min(GIT_TIMEOUT_MS, remaining() - MIN_ATTEMPT_MS), excludeDirs })
            // The fingerprint took time: check cancel, deadline and peak hours again right before the spawn.
            if (isCancelled()) return cancelled()
            if (remaining() < MIN_ATTEMPT_MS) { budgetOut = true; break }
            if (peakBlocked(model, 'right before the spawn')) break
            const attempt = { model: model.id, n, round: round + 1, mode, class: null, code: null, progressed: false, startedAt: new Date().toISOString(), endedAt: null }
            if (mode === 'resume') { attempt.resumedSession = resumeSession; resumedSession = resumeSession }
            lastModel = model.id
            openAttempt = attempt
            const result = await runDsh({
              nodePath: cfg.nodePath, cliPath: cfg.cliPath, cwd, outputLimit,
              task: mode === 'resume' ? RESUME_TASK : mode === 'new-dirty' ? DIRTY_TASK_HEAD + task : task,
              timeoutMs: remaining(),
              patchPaths: patchesFor(model, attempt), sessionId: resumeSession, spawn, stop,
            })
            attempt.endedAt = new Date().toISOString()
            if (result.kind === 'error') {
              openAttempt = null
              if (isCancelled()) {
                Object.assign(attempt, { class: 'cancelled', code: 'cancelled' })
                lineage.attempts.push(attempt)
                return cancelled()
              }
              Object.assign(attempt, { class: 'other', code: 'spawn_error' })
              lineage.attempts.push(attempt)
              lastFailure = { model: model.id, n, class: 'other', code: 'spawn_error', diagnostics: result.error.message }
              const startBody = `DSH process failed to start: ${result.error.message}`
              return handoffAllowed ? handoff('start_error', startBody) : finish('start_error', startBody, true)
            }
            // Cleanup grace: past the deadline or after a cancel the last fingerprint still gets a few seconds.
            const afterMs = isCancelled() ? FINGERPRINT_GRACE_MS : Math.min(GIT_TIMEOUT_MS, Math.max(remaining(), FINGERPRINT_GRACE_MS))
            const after = before === null ? null : await fingerprint(cwd, { timeoutMs: afterMs, excludeDirs })
            const progressed = result.progressed || (before !== null && after !== null && before !== after)
            attempt.progressed = progressed
            if (result.sessionId) { attempt.sessionId = result.sessionId; lineage.sessionId = result.sessionId }
            if (progressed) {
              roundProgress = true
              if (!ownAuthors.includes(model.id)) ownAuthors.push(model.id)
              refreshAuthors()
              if (result.sessionId) { resumeSession = result.sessionId; dirtyWorkspace = false }
              else if (resumeSession === undefined) dirtyWorkspace = true
            }
            openAttempt = null

            if (isCancelled()) {
              Object.assign(attempt, { class: 'cancelled', code: 'cancelled' })
              lineage.attempts.push(attempt)
              return cancelled()
            }

            const output = result.stdout.trim()
            const diagnostics = redactDiagnostics([result.turnError?.message, result.stderr.trim()].filter(Boolean).join('\n'))
            const truncation = result.stdoutTruncated || result.stderrTruncated ? '\n[output truncated]' : ''
            if (result.timedOut) {
              Object.assign(attempt, { class: 'timeout', code: 'deadline' })
              lineage.attempts.push(attempt)
              return finish('timeout', `DSH timed out: total budget of ${String(timeoutMs)} ms used up.${diagnostics ? `\n\n${diagnostics}` : ''}${truncation}`, true)
            }
            const failed = result.code !== 0 || result.turnError !== null
            if (!failed) {
              Object.assign(attempt, { class: 'success', code: null })
              lineage.attempts.push(attempt)
              if (output.length === 0) return finish('success', `DSH completed but returned no final text.${diagnostics ? `\n\n${diagnostics}` : ''}${truncation}`, false)
              return finish('success', output + truncation, false)
            }
            const verdict = classifyFailure(extractError(result.turnError, result.stderr))
            Object.assign(attempt, { class: verdict.class, code: verdict.code })
            lineage.attempts.push(attempt)
            roundClasses.push(verdict.class)
            lastFailure = { model: model.id, n, class: verdict.class, code: verdict.code, diagnostics }
            saveLineage()
            log(`${model.id} attempt ${n}: ${verdict.class} (${verdict.code}); ${diagnostics.split('\n')[0].slice(0, 200)}`)
            if (verdict.class === 'other') {
              const detail = diagnostics || `exit code ${String(result.code)}${result.signal ? `, signal ${result.signal}` : ''}`
              return handoffAllowed ? handoff('failed', `DSH failed: ${detail}${truncation}`) : finish('failed', `DSH failed: ${detail}${truncation}`, true)
            }
            if (verdict.class === 'credential' && !credentialModels.includes(model.id)) credentialModels.push(model.id)
            if (verdict.class !== 'transient') break
          }
          if (budgetOut) break
        }
        if (budgetOut) {
          return finish('budget', `DSH stopped: total budget of ${String(timeoutMs)} ms used up before the chain finished. Attempts: ${summary() || 'none'}`, true)
        }

        // Whole chain failed this round. Without a Codex fallback: wait and go again only for a quick,
        // clean outage, at most MAX_OUTAGE_ROUNDS times (outageWaits is cut to that length).
        // With one (v0.9.0): no waiting, hand over to Codex at once.
        const outage = roundClasses.length > 0 && !roundProgress && roundClasses.every(c => c === 'transient' || c === 'quota')
        if (outage && round < outageWaits.length && !handoffAllowed) {
          const wait = Math.round(outageWaits[round] * (1 - OUTAGE_JITTER + 2 * OUTAGE_JITTER * random()))
          if (remaining() > wait + OUTAGE_MARGIN_MS) {
            const minutes = Math.max(1, Math.round(wait / 60_000))
            setNote(`上游故障，等待 ${minutes} 分钟后第 ${round + 2} 轮`)
            log(`all models failed in round ${round + 1}; waiting ${wait} ms`)
            if (!await sleepUnlessCancelled(wait)) return cancelled()
            continue
          }
          log(`all models failed in round ${round + 1}; not enough budget left to wait ${wait} ms`)
        }
        const why = outage ? '上游故障' : 'failed'
        const exhaustedBody = `DSH failed on every model (${why}, round ${round + 1}): ${summary() || 'no model was tried'}`
        return handoffAllowed ? handoff('exhausted', exhaustedBody) : finish('exhausted', exhaustedBody, true)
      }
    } catch (error) {
      return finish('error', `dsh run failed: ${error instanceof Error ? error.message : String(error)}`, true)
    }
  }
}
