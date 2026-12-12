// P1-2 primitive test: node slot-race.mjs <impl: before|after> <jobs.mjs path> <slot file> <hold ms> <out file>
// One pass of slot acquisition on <slot file> (holding a dead pid), hold it, release it.
// Old algorithm = jobs.mjs.before-p1fix lines 233-241 + releaseSlot (line 194), verbatim logic.
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync, appendFileSync } from 'node:fs'
const [impl, jobsPath, p, holdMs, out] = process.argv.slice(2)
const log = (s) => appendFileSync(out, `${Date.now()} ${process.pid} ${s}\n`)
const pidAlive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
let got = false
let release
if (impl === 'before') {
  let holder = null
  try { holder = JSON.parse(readFileSync(p, 'utf8')) } catch {}
  if (holder && !pidAlive(holder.pid)) { try { unlinkSync(p) } catch {} }
  try { const fd = openSync(p, 'wx'); writeFileSync(fd, JSON.stringify({ job: 'x', pid: process.pid })); closeSync(fd); got = true } catch {}
  release = () => { try { unlinkSync(p) } catch {} }
} else {
  const { lockPrimitivesForTests: L } = await import(jobsPath)
  const token = `t-${process.pid}`
  L.removeDeadLock(p, L.ownerDead)
  got = L.createLock(p, { job: 'x', pid: process.pid, start: '', token })
  release = () => L.releaseLock(p, token)
}
log(got ? 'acquired' : 'busy')
if (got) { await new Promise((r) => setTimeout(r, Number(holdMs))); log('release'); release() }
