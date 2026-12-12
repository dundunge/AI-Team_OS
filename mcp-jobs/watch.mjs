#!/usr/bin/env node
/**
 * 实时看各桥后台任务在干什么（只读，不碰任务本身）。
 *
 *   node watch.mjs [--jobs-dir tmp/ai-jobs] [--all] [--from-start] [job_id…]
 *
 * 不给 job_id：盯住所有 running / queued 的任务，新开的任务也会自动接上。
 * --all：连已结束的也显示（只打最后几步）。--from-start：从头回放，否则只打最后 8 步。
 * 每步一行：[时间 任务简名] 图标 内容。Ctrl-C 退出。
 */
import { readFileSync, statSync, openSync, readSync, closeSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { steps, noteWorthShowing } from './job-steps.mjs'
import { listJobIds } from './job-roots.mjs'

const argv = process.argv.slice(2)
const flag = (f) => { const i = argv.indexOf(f); if (i < 0) return false; argv.splice(i, 1); return true }
const opt = (f, d) => { const i = argv.indexOf(f); if (i < 0) return d; const v = argv[i + 1]; argv.splice(i, 2); return v }
const jobsDir = resolve(opt('--jobs-dir', 'tmp/ai-jobs'))
const showAll = flag('--all')
const fromStart = flag('--from-start')
const picked = argv.filter((a) => !a.startsWith('-'))
const TAIL_STEPS = 8
const WIDTH = Math.max(60, (process.stdout.columns || 120) - 26)

const C = process.stdout.isTTY
  ? { dim: '\x1b[2m', red: '\x1b[31m', grn: '\x1b[32m', yel: '\x1b[33m', blu: '\x1b[34m', mag: '\x1b[35m', cyn: '\x1b[36m', off: '\x1b[0m' }
  : new Proxy({}, { get: () => '' })
const BRIDGE_COLOR = { dsh: C.cyn, codex: C.mag, grok: C.yel, claude: C.grn }

const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
const cut = (s, n = WIDTH) => { s = one(s); return s.length > n ? `${s.slice(0, n - 1)}…` : s }
const hhmm = (d = new Date()) => d.toTimeString().slice(0, 8)
// 解析在 job-steps.mjs（看板网页也用）；这里只管图标和颜色
const LOOK = { tool: ['⚙', C.blu], fail: ['✗', C.red], think: ['…', C.dim], say: ['💬', ''], turn: ['▶', C.dim], file: ['✎', C.grn], warn: ['!', C.yel], misc: ['·', C.dim], end: ['■', C.dim], log: ['·', ''] }
/** 一行 stdout → 0..n 条要显示的 [图标, 文字, 颜色]。认不出的行返回空。 */
// agy 一小段一小段流出来的话（带 part）终端里不逐段打，免得刷屏
const describe = (bridge, line) => steps(bridge, line).filter((s) => !s.part).map((s) => [LOOK[s.kind][0], s.text, LOOK[s.kind][1]])

const jobs = new Map() // id -> { bridge, short, offset, buf, state, note }

function readJson(p) { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
function shortName(id) { const m = id.match(/^(\w+)-\d{8}-(\d{4})\d\d-(\w{3})/); return m ? `${m[1]} ${m[2].slice(0, 2)}:${m[2].slice(2)} ${m[3]}` : id }

function print(job, icon, text, color) {
  const tag = `${BRIDGE_COLOR[job.bridge] || ''}${job.short}${C.off}`
  console.log(`${C.dim}${hhmm()}${C.off} ${tag} ${color}${icon} ${cut(text)}${C.off}`)
}

function attach(id) {
  const dir = join(jobsDir, id)
  const st = readJson(join(dir, 'status.json'))
  if (!st) return
  const job = { id, dir, bridge: st.bridge || id.split('-')[0], short: shortName(id), offset: 0, buf: '', state: st.state, note: '', grokBlob: false }
  jobs.set(id, job)
  console.log(`${C.dim}────${C.off} ${BRIDGE_COLOR[job.bridge] || ''}${id}${C.off} ${C.dim}[${st.state}] ${cut(st.title, 70)}${C.off}`)
  // 先回放：只取最后 TAIL_STEPS 条
  const log = join(dir, 'stdout.log')
  if (existsSync(log)) {
    const text = readFileSync(log, 'utf8')
    job.offset = Buffer.byteLength(text)
    const lines = text.split('\n')
    job.buf = lines.pop() // 半行留着
    const got = lines.flatMap((l) => describe(job.bridge, l))
    for (const s of fromStart ? got : got.slice(-TAIL_STEPS)) print(job, ...s)
    if (job.bridge === 'grok' && !got.length && st.state === 'running') {
      print(job, '⏳', 'grok 用的是一次性 json 输出，跑完前看不到中间步骤', C.yel); job.grokBlob = true
    }
  }
  if (st.state !== 'running' && st.state !== 'queued') { print(job, '■', `状态：${st.state}`, C.dim); jobs.delete(id) }
}

function poll(job) {
  const log = join(job.dir, 'stdout.log')
  let size = 0
  try { size = statSync(log).size } catch {}
  if (size > job.offset) {
    const fd = openSync(log, 'r'); const b = Buffer.alloc(size - job.offset)
    readSync(fd, b, 0, b.length, job.offset); closeSync(fd)
    job.offset = size
    const lines = (job.buf + b.toString('utf8')).split('\n')
    job.buf = lines.pop()
    for (const l of lines) for (const s of describe(job.bridge, l)) print(job, ...s)
  }
  const st = readJson(join(job.dir, 'status.json'))
  if (!st) return
  const note = st.progress?.note || ''
  if (note && note !== job.note && noteWorthShowing(note)) print(job, 'ℹ', note, C.dim)
  job.note = note
  if (st.state !== job.state) {
    job.state = st.state
    if (st.state !== 'running' && st.state !== 'queued') {
      const col = st.state === 'done' ? C.grn : C.red
      print(job, '■', `结束：${st.state}${st.error ? ` ${cut(st.error, 80)}` : ''}`, col)
      jobs.delete(job.id)
    }
  }
}

function scan() {
  let ids
  ids = listJobIds(jobsDir)
  if (picked.length) ids = ids.filter((id) => picked.some((p) => id.includes(p)))
  for (const id of ids.sort()) {
    if (jobs.has(id) || seen.has(id)) continue
    seen.add(id)
    const st = readJson(join(jobsDir, id, 'status.json'))
    if (!st) { seen.delete(id); continue }
    if (picked.length || showAll || st.state === 'running' || st.state === 'queued') attach(id)
  }
}

const seen = new Set()
// 启动时已结束的任务不显示（除非 --all 或点名）；之后新开的都会接上
console.log(`${C.dim}盯着 ${jobsDir}（Ctrl-C 退出）${C.off}`)
scan()
if (!jobs.size && !picked.length) console.log(`${C.dim}现在没有在跑的任务，等新任务…${C.off}`)
setInterval(() => { for (const j of [...jobs.values()]) poll(j); scan() }, 1000)
