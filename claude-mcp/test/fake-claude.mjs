// Fake `claude -p --output-format stream-json --verbose` for multi-account tests.
// Behaviour per CLAUDE_CONFIG_DIR from <configDir>/fake.json:
//   mode: ok | 429 | write429 | bashwrite429 | 401 | 401text | capacity | writecapacity | 529
//   models: optional { "<model>": mode } overriding mode for that --model
//   used5h, reset5h, used7d, reset7d: 0..100 percents and Unix sec, emitted as 0..1 fractions in rate_limit_event
//   rateLimitEventMode: "unified" (default) | "five_hour_only"
//   sleep: seconds (default 0.2)
//   barrier: wait until FAKE_SPAN has this many `start` lines before the sleep (20 s timeout -> exit 1)
//   leak: if true, include email + JWT + sk-ant-* + Bearer token in output/stderr
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'

const configDir = process.env.CLAUDE_CONFIG_DIR || ''
let cfg = {}
try { cfg = JSON.parse(readFileSync(join(configDir, 'fake.json'), 'utf8')) } catch {}

const args = process.argv.slice(2)
const argVal = (flag) => {
  const i = args.indexOf(flag)
  return i >= 0 && i + 1 < args.length ? args[i + 1] : ''
}
const resumeId = argVal('--resume')
const model = argVal('--model') || 'default'
const tools = argVal('--tools')
const sandbox = tools === 'Read,Glob,Grep' ? 'read-only' : 'workspace-write'
const sessionId = resumeId || randomUUID()
const cwd = process.cwd()

// Derive safe account label like "a1" or "acc1" from fake.json or directory layout
const dirBase = basename(configDir)
const acct = cfg.label || (dirBase === 'cli'
  ? (basename(dirname(configDir)).slice(0, 8) || 'cli')
  : dirBase.replace(/^\.claude-/, ''))

if (process.env.FAKE_ARGS) appendFileSync(process.env.FAKE_ARGS, `${JSON.stringify(args)}\n`)
if (process.env.FAKE_ENV) {
  appendFileSync(process.env.FAKE_ENV, `${JSON.stringify({
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
    CLAUDECODE: process.env.CLAUDECODE ?? null,
    CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB ?? null,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ?? null,
    NODE_OPTIONS: process.env.NODE_OPTIONS ?? null,
    DISABLE_AUTOUPDATER: process.env.DISABLE_AUTOUPDATER ?? null,
    DISABLE_TELEMETRY: process.env.DISABLE_TELEMETRY ?? null,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null,
  })}\n`)
}
if (process.env.FAKE_LOG) {
  appendFileSync(process.env.FAKE_LOG, `${acct} ${sessionId} ${resumeId ? 'resume' : 'new'} ${cwd} ${model} ${sandbox}\n`)
}

const span = (what) => process.env.FAKE_SPAN && appendFileSync(process.env.FAKE_SPAN, `${acct} ${what} ${Date.now()}\n`)
span('start')
process.on('exit', () => span('end'))

// Holds `go` until FAKE_SPAN shows `cfg.barrier` starts, so concurrency tests don't rely on fixed sleeps.
const afterBarrier = (go) => {
  if (!cfg.barrier || !process.env.FAKE_SPAN) return go()
  const deadline = Date.now() + 20_000
  const poll = () => {
    let starts = 0
    try { starts = readFileSync(process.env.FAKE_SPAN, 'utf8').split('\n').filter((l) => l.split(' ')[1] === 'start').length } catch {}
    if (starts >= cfg.barrier) return go()
    if (Date.now() > deadline) {
      process.stderr.write(`fake-claude: barrier timeout (${starts}/${cfg.barrier} starts after 20 s)\n`)
      process.exit(1)
    }
    setTimeout(poll, 20)
  }
  poll()
}

const emit = (ev) => process.stdout.write(`${JSON.stringify(ev)}\n`)

let stdinData = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (c) => { stdinData += c })
process.stdin.on('end', () => {
  if (!args.includes('-p') || !args.includes('--verbose') || argVal('--output-format') !== 'stream-json') {
    process.stderr.write('Error: When using --print, --output-format=stream-json requires --verbose\n')
    process.exit(1)
  }
  const wireModel = model === 'default' ? 'claude-opus-5-5' : model
  emit({ type: 'system', subtype: 'init', session_id: sessionId, model: wireModel })

  afterBarrier(() => setTimeout(() => {
    const mode = cfg.models?.[model] || cfg.mode || 'ok'
    const nowSec = Math.round(Date.now() / 1000)
    const r5 = cfg.reset5h ?? nowSec + 3600
    const r7 = cfg.reset7d ?? nowSec + 86400
    const u5 = (cfg.used5h ?? 10) / 100
    const u7 = (cfg.used7d ?? 5) / 100

    if (cfg.saveTranscript !== false && configDir) {
      const pdir = join(configDir, 'projects', 'fake-proj')
      mkdirSync(pdir, { recursive: true })
      appendFileSync(join(pdir, `${sessionId}.jsonl`), `${JSON.stringify({ type: 'user', promptLen: stdinData.length })}\n`)
    }

    if (mode === 'write429' || mode === 'writecapacity') {
      const out = join(cwd, `written-by-${acct}.txt`)
      writeFileSync(out, 'partial')
      emit({
        type: 'assistant',
        session_id: sessionId,
        message: { role: 'assistant', model: wireModel, content: [{ type: 'tool_use', id: 'tu1', name: 'Write', input: { file_path: out, content: 'partial' } }] },
      })
    } else if (mode === 'bashwrite429') {
      emit({
        type: 'assistant',
        session_id: sessionId,
        message: { role: 'assistant', model: wireModel, content: [{ type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'npm test && touch out.tmp' } }] },
      })
    }

    if (mode === '429' || mode === 'write429' || mode === 'bashwrite429') {
      emit({
        type: 'rate_limit_event',
        session_id: sessionId,
        rate_limit_info: {
          status: 'rejected',
          rateLimitType: 'five_hour',
          resetsAt: r5,
          utilization: 1,
          unifiedWindows: {
            five_hour: { utilization: 1, resetsAt: r5, status: 'rejected' },
            seven_day: { utilization: u7, resetsAt: r7, status: 'allowed' },
          },
        },
      })
      emit({
        type: 'result',
        subtype: 'success',
        is_error: true,
        api_error_status: 429,
        result: "You've hit your limit · resets soon",
        session_id: sessionId,
        num_turns: 1,
      })
      process.exit(1)
    }

    if (mode === '401' || mode === '401text') {
      const msg = 'Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.'
      emit({
        type: 'assistant',
        session_id: sessionId,
        is_api_error_message: true,
        ...(mode === '401' ? { api_error_status: 401 } : {}),
        message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: msg }] },
      })
      emit({
        type: 'result',
        subtype: 'success',
        is_error: true,
        ...(mode === '401' ? { api_error_status: 401 } : {}),
        result: msg,
        session_id: sessionId,
        num_turns: 1,
      })
      process.exit(1)
    }

    if (mode === 'capacity' || mode === 'writecapacity' || mode === '529') {
      const errText = mode === '529'
        ? 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'
        : 'Selected model is at capacity. Please try a different model.'
      emit({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        ...(mode === '529' ? { api_error_status: 529 } : {}),
        errors: [errText],
        result: errText,
        session_id: sessionId,
        num_turns: 1,
      })
      process.exit(1)
    }

    if (cfg.rateLimitEventMode === 'five_hour_only') {
      emit({
        type: 'rate_limit_event',
        session_id: sessionId,
        rate_limit_info: {
          status: 'allowed',
          rateLimitType: 'five_hour',
          resetsAt: r5,
          utilization: u5,
          unifiedWindows: { five_hour: { utilization: u5, resetsAt: r5, status: 'allowed' } },
        },
      })
    } else {
      emit({
        type: 'rate_limit_event',
        session_id: sessionId,
        rate_limit_info: {
          status: 'allowed',
          rateLimitType: 'five_hour',
          resetsAt: r5,
          utilization: u5,
          unifiedWindows: {
            five_hour: { utilization: u5, resetsAt: r5, status: 'allowed' },
            seven_day: { utilization: u7, resetsAt: r7, status: 'allowed' },
          },
        },
      })
    }

    const leak = cfg.leak
      ? ' contact someone@example.com, jwt ' + [Buffer.from('{"alg":"HS256"}').toString('base64url'), Buffer.from('{"sub":"1234567890"}').toString('base64url'), 'abcdefghijk'].join('.') + ', key sk-ant-api03-abcdefghijklmnopqrstuvwx'
      : ''
    if (cfg.leak) process.stderr.write('warn: Bearer abcdefghijklmnopqrstuvwxyz0123 for someone@example.com\n')
    const reply = `fake claude ok from ${acct}${leak}`
    emit({
      type: 'assistant',
      session_id: sessionId,
      message: { role: 'assistant', model: wireModel, content: [{ type: 'text', text: reply }] },
    })
    emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: reply,
      session_id: sessionId,
      num_turns: 1,
      total_cost_usd: 0.01,
      usage: { input_tokens: 10, output_tokens: 5 },
      modelUsage: { [wireModel]: { inputTokens: 10, outputTokens: 5 } },
    })
    process.exit(cfg.leak ? 2 : 0)
  }, (cfg.sleep ?? 0.2) * 1000))
})
