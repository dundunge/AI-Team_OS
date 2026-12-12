// Fake CLI. FAKE_KIND = grok | codex | gemini | dsh (output format), FAKE_MODE:
//   ok           sleep FAKE_SLEEP s, print a success result
//   ignore-term  ignore SIGTERM, run forever
//   orphan       start a descendant (same group) that ignores TERM and has closed its pipes; CLI dies on TERM
//   escape       start a descendant in its own session that holds stdout open; CLI ignores TERM
//   retry429     print a 429 error to stderr, then wait (dies on TERM)
// FAKE_PIDFILE gets "cli <pid>" / "desc <pid>" lines; FAKE_MARK gets one line per start.
import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const mode = process.env.FAKE_MODE || 'ok'
const kind = process.env.FAKE_KIND || 'grok'
const args = process.argv.slice(2)
const note = (s) => process.env.FAKE_PIDFILE && appendFileSync(process.env.FAKE_PIDFILE, `${s}\n`)
note(`cli ${process.pid}`)
if (process.env.FAKE_MARK) appendFileSync(process.env.FAKE_MARK, `${process.pid} ${args.join(' ').slice(0, 120)}\n`)
const forever = () => setInterval(() => {}, 1000)
if (mode === 'ignore-term') { process.on('SIGTERM', () => {}); forever() }
else if (mode === 'orphan') {
  const d = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: 'ignore' })
  note(`desc ${d.pid}`)
  forever()
} else if (mode === 'escape') {
  process.on('SIGTERM', () => {})
  const d = spawn('/usr/bin/perl', ['-MPOSIX', '-e', 'POSIX::setsid(); $SIG{TERM}="IGNORE"; sleep 120'], { stdio: ['ignore', 'inherit', 'inherit'] })
  note(`desc ${d.pid}`)
  forever()
} else if (mode === 'retry429') {
  process.stderr.write('error: 429 Too Many Requests (fake rate limit)\n')
  forever()
} else {
  setTimeout(() => {
    let prompt = ''
    const pf = args.indexOf('--prompt-file')
    if (pf >= 0) prompt = readFileSync(args[pf + 1], 'utf8')
    if (kind === 'grok') console.log(JSON.stringify({ text: `fake grok ok: ${prompt.slice(0, 80)}`, sessionId: 'fake', num_turns: 1 }))
    if (kind === 'codex') { const o = args.indexOf('-o'); if (o >= 0) writeFileSync(args[o + 1], 'fake codex ok'); console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fake' })) }
    if (kind === 'gemini') console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'fake gemini ok' } }))
    if (kind === 'dsh') console.log(JSON.stringify({ type: 'final', text: 'fake dsh ok' }))
    process.exit(0)
  }, Number(process.env.FAKE_SLEEP || 2) * 1000)
}
