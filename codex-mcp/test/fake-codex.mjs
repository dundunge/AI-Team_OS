// Fake `codex exec` for the multi-account tests. Behaviour per CODEX_HOME, from <home>/fake.json:
//   mode      ok | 429 | write429 | 401 | image | capacity | writecapacity
//   models    optional { "<model>": mode } overriding mode for that -m model ("default" = no -m)
//   used5h, reset5h, used7d, reset7d   rate_limits written to the session log (after the run)
//   sleep     seconds to run (default 0.3)
//   leak      if true, the final message and stderr contain an e-mail and a token-shaped string
// Every start appends "<home name> <thread> <new|resume> <cwd>" to $FAKE_LOG.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'

const home = process.env.CODEX_HOME || ''
let cfg = {}
try { cfg = JSON.parse(readFileSync(join(home, 'fake.json'), 'utf8')) } catch {}
const args = process.argv.slice(2)
const resume = args[1] === 'resume'
const o = args.indexOf('-o')
const lastFile = o >= 0 ? args[o + 1] : ''
const c = args.indexOf('-C')
const cwd = c >= 0 ? args[c + 1] : process.cwd()
const mi = args.indexOf('-m')
const model = mi >= 0 ? args[mi + 1] : 'default'
const thread = resume ? args[args.length - 2] : randomUUID()
const name = basename(home).replace(/^\.codex-/, '')
if (process.env.FAKE_ARGS) appendFileSync(process.env.FAKE_ARGS, `${JSON.stringify(args)}\n`)
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${name} ${thread} ${resume ? 'resume' : 'new'} ${cwd} ${model}\n`)
const span = (what) => process.env.FAKE_SPAN && appendFileSync(process.env.FAKE_SPAN, `${name} ${what} ${Date.now()}\n`)
span('start')
process.on('exit', () => span('end'))
const emit = (ev) => process.stdout.write(`${JSON.stringify(ev)}\n`)

function sessionLog() {
  const dir = join(home, 'sessions', '2026', '10', '27')
  mkdirSync(dir, { recursive: true })
  const f = join(dir, `rollout-2026-10-27T10-00-00-${thread}.jsonl`)
  const rl = {
    limit_id: 'codex',
    primary: { used_percent: cfg.used5h ?? 10, window_minutes: 300, resets_at: cfg.reset5h ?? Math.round(Date.now() / 1000) + 3600 },
    secondary: { used_percent: cfg.used7d ?? 5, window_minutes: 10080, resets_at: cfg.reset7d ?? Math.round(Date.now() / 1000) + 86400 },
  }
  appendFileSync(f, `${JSON.stringify({ type: 'session_meta', payload: { id: thread } })}\nnot json at all\n`)
  appendFileSync(f, `${JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', rate_limits: rl } })}\n`)
}

emit({ type: 'thread.started', thread_id: thread })
setTimeout(() => {
  const mode = cfg.models?.[model] || cfg.mode || 'ok'
  sessionLog()
  if (mode === 'write429' || mode === 'writecapacity') {
    const out = join(cwd, `written-by-${name}.txt`)
    writeFileSync(out, 'partial')
    emit({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: out, kind: 'add' }] } })
  }
  if (mode === '429' || mode === 'write429') {
    emit({ type: 'error', message: "You've hit your usage limit (429 Too Many Requests)." })
    emit({ type: 'turn.failed', error: { message: 'usage_limit_reached' } })
    process.exit(1)
  }
  if (mode === 'capacity' || mode === 'writecapacity') {
    emit({ type: 'error', message: 'Selected model is at capacity. Please try a different model.' })
    emit({ type: 'turn.failed', error: { message: 'Selected model is at capacity. Please try a different model.' } })
    process.exit(1)
  }
  if (mode === '401') {
    emit({ type: 'error', message: 'unexpected status 401 Unauthorized: refresh token expired, please log in again' })
    process.exit(1)
  }
  if (mode === 'image') {
    const d = join(home, 'generated_images', thread)
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'ig_1.png'), 'png')
  }
  const leak = cfg.leak ? ' contact someone@example.com, token ' + [Buffer.from('{"alg":"HS256"}').toString('base64url'), Buffer.from('{"sub":"1234567890"}').toString('base64url'), 'abcdefghijk'].join('.') : ''
  if (cfg.leak) process.stderr.write(`warn: Bearer abcdefghijklmnopqrstuvwxyz0123 for someone@example.com\n`)
  if (lastFile) writeFileSync(lastFile, `fake codex ok from ${name}${leak}`)
  emit({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } })
  process.exit(cfg.leak ? 2 : 0)
}, (cfg.sleep ?? 0.3) * 1000)
