#!/usr/bin/env node
/**
 * AI 任务看板（仿 t3code 的样子）：本地网页，左边按项目列出所有桥的全部任务，右边看任务的每一步。只读。
 *
 *   node board/server.mjs [--port 7312] [--root <任务目录>]… [--no-discover]
 *
 * 首页 / 是 ai-team-mcp 的完整版「AI Team 协同看板」（board-app.html，走 /api/ai-team/* 三个 POST 接口）；
 * 老版看板挂在 /legacy，/api/jobs、/api/job、/file、/api/reveal 不变。
 *
 * 任务目录怎么找见 job-roots.mjs；步骤怎么解析见 job-steps.mjs（和 watch.mjs 同一份）。
 * 只听 127.0.0.1，只认 Host 是 localhost / 127.0.0.1 的请求；能取的文件只有任务结果里点名的图片、视频、音频、模型。
 */
import { createServer } from 'node:http'
import { readFileSync, statSync, openSync, readSync, closeSync, existsSync, createReadStream } from 'node:fs'
import { join, extname, dirname } from 'node:path'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { readJson, one, who, ticket, summary, modelOf } from '../job-cards.mjs'
import { createBoardController } from '../../ai-team-mcp/server.mjs'
import { findRoots, listJobIds, bridgeOf, projectOf, JOB_ID } from '../job-roots.mjs'
import { steps } from '../job-steps.mjs'

const argv = process.argv.slice(2)
const opts = (f) => argv.flatMap((a, i) => (a === f && argv[i + 1] ? [argv[i + 1]] : []))
const port = Number(opts('--port')[0] || process.env.AI_BOARD_PORT || 7312)
let extra = opts('--root')
let discover = !argv.includes('--no-discover')
/** 换任务目录（demo.mjs、测试用）：roots 给定的目录；discover=false 不再自己找 */
export function configure(o = {}) { if (o.roots) extra = o.roots; if (o.discover !== undefined) discover = o.discover; cache.clear() }
const HERE = dirname(fileURLToPath(import.meta.url))

const LIVE = new Set(['running', 'queued'])
const MAX_FIRST_READ = 4 * 1024 * 1024 // 第一次打开任务时 stdout.log 最多从结尾往前读这么多
const MAX_STEP_TEXT = 4000
const MEDIA = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.glb': 'model/gltf-binary' }
const mediaKind = (p) => { const t = MEDIA[extname(p).toLowerCase()] || ''; return t.split('/')[0] === 'model' ? 'model' : t.split('/')[0] }

const roots = () => findRoots({ extra, discover })
// 完整版看板：同一套任务目录（configure 换了也跟着换）
const boardController = createBoardController({ getRoots: roots })

// ---- 任务列表：按 status.json 的修改时间缓存，没变就不重读
const cache = new Map() // `${root}\0${id}` -> { mtime, card }
const mtimeOf = (p) => { try { return statSync(p).mtimeMs } catch { return 0 } }

function taskText(args, st) {
  const text = args.task || args.prompt || st.title || ''
  if (text) return text
  // colab 之类没有提示词的：动作以外的参数拼一句
  const rest = Object.entries(args).filter(([k, v]) => !['action', 'cwd', 'timeoutMs'].includes(k) && v !== undefined && typeof v !== 'object')
  return rest.map(([k, v]) => `${k}=${v}`).join(' ')
}

function card(root, id) {
  const dir = join(root, id)
  const mt = mtimeOf(join(dir, 'status.json'))
  const key = `${root}\0${id}`
  const hit = cache.get(key)
  if (hit && hit.mtime === mt) return hit.card
  const st = readJson(join(dir, 'status.json'))
  if (!st) return null
  const bridge = st.bridge || bridgeOf(id)
  const args = readJson(join(dir, 'job.json'))?.args || {}
  const text = taskText(args, st)
  const tk = ticket(text, st.idempotencyKey)
  const c = {
    root, id, project: projectOf(root), bridge, who: who(bridge, args), model: modelOf(dir, bridge, args, st),
    ticket: tk, title: summary(text, tk) || args.action || id,
    state: st.state, createdAt: st.createdAt, startedAt: st.startedAt || st.createdAt, endedAt: st.endedAt || null,
    lastActivityAt: st.progress?.lastActivityAt || null, note: st.progress?.note || '',
    error: st.error ? one(st.error).slice(0, 300) : '',
  }
  cache.set(key, { mtime: mt, card: c })
  return c
}

function listJobs() {
  const out = []
  for (const root of roots()) for (const id of listJobIds(root)) { const c = card(root, id); if (c) out.push(c) }
  out.sort((a, b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0))
  return out
}

// ---- 单个任务：只认当前找得到的任务目录里、名字合规的任务
function jobDirOf(root, id) {
  if (typeof root !== 'string' || typeof id !== 'string' || !JOB_ID.test(id)) return null
  if (!roots().includes(root)) return null
  const dir = join(root, id)
  return existsSync(join(dir, 'status.json')) ? dir : null
}

/** 从 from 字节读到最后一个完整行；返回解析出的步骤和下次的起点 */
function readSteps(dir, bridge, from) {
  const log = join(dir, 'stdout.log')
  let size = 0
  try { size = statSync(log).size } catch { return { steps: [], offset: 0, size: 0, skipped: 0 } }
  let start = Math.max(0, Math.min(from, size))
  let skipped = 0
  if (start === 0 && size > MAX_FIRST_READ) { start = size - MAX_FIRST_READ; skipped = start }
  if (start >= size) return { steps: [], offset: start, size, skipped: 0 }
  const fd = openSync(log, 'r'); const b = Buffer.alloc(size - start); readSync(fd, b, 0, b.length, start); closeSync(fd)
  let end = b.lastIndexOf(0x0a) + 1 // 半行留到下次
  if (end === 0) return { steps: [], offset: start, size, skipped }
  let body = b.subarray(0, end).toString('utf8')
  if (skipped) body = body.slice(body.indexOf('\n') + 1) // 从中间截的，丢掉第一行半截
  const out = []
  for (const line of body.split('\n')) {
    for (const s of steps(bridge, line)) {
      const text = String(s.text ?? '')
      const prev = out[out.length - 1]
      // 同一个 part 的小段先在这里拼好；跨两次请求的由网页再拼
      if (s.part && prev?.part === s.part) { if (prev.text.length < MAX_STEP_TEXT) prev.text += text; continue }
      if (!s.part && !text.trim()) continue
      out.push({ kind: s.kind, text: text.length > MAX_STEP_TEXT ? `${text.slice(0, MAX_STEP_TEXT)}…（截断）` : text, ...(s.part ? { part: s.part } : {}) })
    }
  }
  return { steps: out.filter((s) => s.text.trim()), offset: start + end, size, skipped }
}

const tailFile = (p, n) => { try { const s = statSync(p).size; const len = Math.min(s, n); const fd = openSync(p, 'r'); const b = Buffer.alloc(len); readSync(fd, b, 0, len, s - len); closeSync(fd); return b.toString('utf8') } catch { return '' } }

function finalText(dir) {
  const r = readJson(join(dir, 'result.json'))
  if (r && typeof r.text === 'string') return { text: r.text, isError: !!r.isError }
  try { return { text: readFileSync(join(dir, 'final.md'), 'utf8'), isError: false } } catch { return null }
}

/** 结果里点名的媒体文件（绝对路径、文件存在） */
function mediaIn(text) {
  const seen = new Set()
  const out = []
  for (const m of String(text || '').matchAll(/(\/[^\s`'"<>()|*]+\.(?:png|jpe?g|webp|gif|mp4|webm|mov|wav|mp3|glb))/gi)) {
    const p = m[1]
    if (seen.has(p)) continue
    seen.add(p)
    try { if (statSync(p).isFile()) out.push({ path: p, kind: mediaKind(p) }) } catch {}
  }
  return out
}

/** 派单参数：提示词单独显示；账号对象（有邮箱）不显示；长串截断 */
function paramsOf(args) {
  const out = []
  for (const [k, v] of Object.entries(args)) {
    if (k === 'task' || k === 'prompt' || k === 'acc' || v === undefined || v === null || v === '') continue
    if (Array.isArray(v)) { if (v.length) out.push([k, v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join('\n')]) }
    else if (typeof v === 'object') continue
    else out.push([k, String(v).length > 300 ? `${String(v).slice(0, 299)}…` : String(v)])
  }
  return out
}

function jobDetail(root, id, from) {
  const dir = jobDirOf(root, id)
  if (!dir) return null
  const c = card(root, id)
  const st = readJson(join(dir, 'status.json')) || {}
  const args = readJson(join(dir, 'job.json'))?.args || {}
  const live = LIVE.has(st.state)
  const r = readSteps(dir, c.bridge, from)
  const out = { job: c, offset: r.offset, steps: r.steps, skippedBytes: r.skipped, hasLog: r.size > 0 }
  if (from === 0) { out.prompt = args.task || args.prompt || ''; out.params = paramsOf(args); out.dir = dir }
  if (!live) {
    const f = finalText(dir)
    out.final = f
    out.media = mediaIn(f?.text)
    if (st.state !== 'done') out.logTail = (tailFile(join(dir, 'stderr.log'), 3000) + '\n' + tailFile(join(dir, 'worker.log'), 3000)).trim()
  }
  return out
}

// ---- HTTP
const send = (res, code, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
}
const STATIC = { '/legacy': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'] }

function serveFile(req, res, p) {
  const size = statSync(p).size
  const type = MEDIA[extname(p).toLowerCase()] || 'application/octet-stream'
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
    const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
    if (start > end || start >= size) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end() }
    res.writeHead(206, { 'content-type': type, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes' })
    return createReadStream(p, { start, end }).pipe(res)
  }
  res.writeHead(200, { 'content-type': type, 'content-length': size, 'accept-ranges': 'bytes' })
  createReadStream(p).pipe(res)
}

const MAX_BODY = 64 * 1024
/** JSON 请求体，最多 MAX_BODY 字节；超了或不是 JSON 对象就抛 status 413 / 400 */
function readBody(req) {
  return new Promise((ok, bad) => {
    const chunks = []
    let size = 0
    let done = false
    const fail = (status, msg) => { if (!done) { done = true; bad(Object.assign(new Error(msg), { status })) } }
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) { fail(413, 'body too large'); req.resume(); return }
      chunks.push(c)
    })
    req.on('error', () => fail(400, 'bad body'))
    req.on('end', () => {
      if (done) return
      done = true
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return ok({})
      try {
        const v = JSON.parse(text)
        if (!v || typeof v !== 'object' || Array.isArray(v)) return bad(Object.assign(new Error('body must be a JSON object'), { status: 400 }))
        ok(v)
      } catch { bad(Object.assign(new Error('bad json'), { status: 400 })) }
    })
  })
}

/** 完整版看板的 POST 接口。必须带 x-ai-team-board: 1（别的网站跨域发不过来） */
async function aiTeamApi(req, res, path) {
  if (req.headers['x-ai-team-board'] !== '1') return send(res, 403, { error: 'missing header' })
  let body
  try { body = await readBody(req) } catch (e) { return send(res, e.status || 400, { error: e.message }) }
  if (path === '/api/ai-team/poll') {
    return send(res, 200, { structuredContent: await boardController.poll(body) })
  }
  if (path === '/api/ai-team/cancel') {
    const r = boardController.cancel(body.job_id, body.root)
    return send(res, 200, { ok: r.ok, message: r.message, isError: !r.ok })
  }
  // 在访达里定位改动文件：只认这个任务 changedFiles 里列出的文件
  const files = typeof body.job_id === 'string' && body.job_id ? boardController.changedFiles(body.job_id, body.root) : null
  const uri = typeof body.uri === 'string' ? body.uri : ''
  if (!files || !uri.startsWith('file://') || !files.some((f) => f.uri === uri)) return send(res, 404, { error: 'not a changed file of this job' })
  let filePath
  try { filePath = fileURLToPath(uri) } catch { return send(res, 404, { error: 'bad uri' }) }
  execFile('/usr/bin/open', ['-R', filePath], () => {})
  return send(res, 200, { ok: true })
}
const AI_TEAM_API = new Set(['/api/ai-team/poll', '/api/ai-team/cancel', '/api/ai-team/reveal-file'])

export async function handler(req, res) {
  // 只认本机地址，挡住 DNS rebinding
  const host = String(req.headers.host || '').replace(/:\d+$/, '')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return send(res, 403, { error: 'forbidden host' })
  const url = new URL(req.url, 'http://localhost')
  const q = url.searchParams
  try {
    if (req.method === 'GET' && url.pathname === '/') return send(res, 200, boardController.html(), 'text/html; charset=utf-8')
    if (req.method === 'GET' && url.pathname === '/api/ai-team/health') return send(res, 200, { ok: true })
    if (req.method === 'POST' && AI_TEAM_API.has(url.pathname)) return await aiTeamApi(req, res, url.pathname)
    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [f, type] = STATIC[url.pathname]
      return send(res, 200, readFileSync(join(HERE, f)), type)
    }
    if (req.method === 'GET' && url.pathname === '/api/jobs') {
      // 没变就回 304，省得每两秒传几百 KB
      const body = JSON.stringify({ jobs: listJobs() })
      const tag = `"${createHash('sha1').update(body).digest('base64url')}"`
      if (req.headers['if-none-match'] === tag) { res.writeHead(304, { etag: tag, 'cache-control': 'no-cache' }); return res.end() }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache', etag: tag })
      return res.end(body)
    }
    if (req.method === 'GET' && url.pathname === '/api/job') {
      const d = jobDetail(q.get('root'), q.get('id'), Math.max(0, Number(q.get('from')) || 0))
      return d ? send(res, 200, d) : send(res, 404, { error: 'no such job' })
    }
    if (req.method === 'GET' && url.pathname === '/file') {
      const dir = jobDirOf(q.get('root'), q.get('id'))
      const p = q.get('path')
      if (!dir || !p) return send(res, 404, { error: 'not found' })
      const f = finalText(dir)
      if (!mediaIn(f?.text).some((m) => m.path === p)) return send(res, 404, { error: 'not listed in this job result' })
      return serveFile(req, res, p)
    }
    // 在访达里打开任务目录。要带自定义头，别的网站跨域发不过来
    if (req.method === 'POST' && url.pathname === '/api/reveal') {
      if (req.headers['x-board'] !== '1') return send(res, 403, { error: 'missing header' })
      const dir = jobDirOf(q.get('root'), q.get('id'))
      if (!dir) return send(res, 404, { error: 'no such job' })
      execFile('/usr/bin/open', [dir], () => {})
      return send(res, 200, { ok: true })
    }
    return send(res, 404, { error: 'not found' })
  } catch (e) {
    return send(res, 500, { error: String(e?.message || e) })
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  createServer(handler).listen(port, '127.0.0.1', () => {
    console.log(`AI 任务看板：http://127.0.0.1:${port}（${roots().length} 个任务目录）`)
  })
}
