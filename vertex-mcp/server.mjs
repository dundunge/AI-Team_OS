#!/usr/bin/env node

/**
 * Vertex AI 桥 v0.10.0（视频、出图、文本、配音 speech、配乐 music；出图默认 Nano Banana 3，接图层 / SVG / 透明 / 蒙版 / 放大）：
 * 用你自己的 Google Cloud 项目调谷歌自家模型，费用记在该项目的结算账号上。
 * 能不能用赠金 / 试用额度抵扣以 Google Cloud 官方条款和控制台结算页为准，本桥不做判断。
 *
 * 认证：不装 SDK，每个任务开头跑一次 `gcloud auth print-access-token` 拿令牌，直接调 REST。
 * 项目 ID：accounts.json 里按账号写；没有就用环境变量 VERTEX_PROJECT，再没有用 gcloud 当前项目。
 * 区域：Omni 固定走 global 端点；Veo 走 VERTEX_LOCATION（默认 us-central1）；出图走 global 端点。
 *
 * 两种活（kind）：
 *   video  默认 gemini-omni-1.2-flash（Interactions API，background+store 异步轮询，
 *          支持 3–15 秒，有首尾帧时 3–10 秒，参考图最多 10 张，默认带同步音频且不能关闭）；
 *          也支持传 model 切回 Veo 3.1 系列（veo-3.1-fast-generate-001 / veo-3.1-generate-001 /
 *          veo-3.1-lite-generate-001，走 predictLongRunning + fetchPredictOperation，4/6/8 秒，可选关音频）。
 *   image  Nano Banana 系列（默认 gemini-nano-banana-3，1K–8K 分档计价），generateContent 出图，可带参考图。
 *   text   Gemini 4 Carbon（默认）/ Argon / Neon / Hydrogen、3.8 Flash，streamGenerateContent 流式拿回复；
 *          files 把文本文件拼进提示词，refs 可带图，media 带视频/音频/PDF（默认改用 Neon + xhigh），
 *          effort 映射 thinkingLevel。先调免费 countTokens 拿准输入量，估价 = 输入 + 输出上限，429 自动退避重交，
 *          记账按返回的实际 token。回复存成 tmp/vertex-text/<name>_tNN.md。
 *
 * 花钱保护与不断片机制：
 *   - 先按单价表估价，超过 maxUsd（默认 2 美元）不发；查不到单价的组合也不发。
 *   - tag + budgetUsd：同一个 tag（比如 ep01）在账本里已花的加上这次，超过 budgetUsd 不发。
 *   - dryRun：只报价，不联网、不花钱。
 *   - 提交成功马上往 ledger.jsonl 记一行 phase=submitted（带 opName），出结果再记一行；
 *     同一个 opName 以后一行为准。Omni 若传 n>1，会拆成 n 次独立提交并各自记账与存盘。
 *   - resumeOp=<任务号>：支持 Veo operations/... 与 Omni projects/.../locations/global/interactions/...，
 *     只查询、取回片，不重新提交、不再扣费。
 *   - 取消留最多 45 秒收尾：正在交的提交等它回来并把任务号记进账本；存盘失败仍保留任务号。
 *   - 存文件用独占创建（wx），同目录写同名自动递增 _tNN，绝不覆盖。
 *
 * 两种调法：
 *   MCP：vertex_start / _wait / _result / _cancel / _run。
 *   命令行：node server.mjs --cli '<JSON 参数>'（或 --cli - 从标准输入读），
 *     标准输出打一行 JSON：{ ok, text, files, estUsd, opName, ... }。
 */

import { existsSync, statSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs'
import { basename, extname, join, resolve, dirname } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import http from 'node:http'
import https from 'node:https'
import { runBridge, jobCancelled, setProgressNote } from '../mcp-jobs/jobs.mjs'
import { applyProxyDefaults } from '../mcp-jobs/proxy.mjs'

const IS_CLI = process.argv[2] === '--cli'
const hadEnvProxyFlag = !!process.env.NODE_USE_ENV_PROXY
applyProxyDefaults()
// Node 只在启动时读 NODE_USE_ENV_PROXY。MCP 模式下干活的是另起的任务进程，自然带上了；
// 命令行模式是本进程自己发请求，所以带着补好的环境变量重启一次自己。
if (IS_CLI && !hadEnvProxyFlag && process.env.NODE_USE_ENV_PROXY) {
  const c = spawn(process.execPath, process.argv.slice(1), { stdio: 'inherit', env: process.env })
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { try { c.kill(s) } catch {} })
  process.exit(await new Promise((ok) => c.on('exit', (code) => ok(code ?? 1)).on('error', () => ok(1))))
}

const HERE = dirname(fileURLToPath(import.meta.url))
const LEDGER = process.env.VERTEX_LEDGER || join(HERE, 'ledger.jsonl')
const defaultCwd = process.env.VERTEX_DEFAULT_CWD || process.cwd()
const jobsRoot = resolve(process.env.AI_JOBS_DIR || join(defaultCwd, 'tmp/ai-jobs'))
const maxConcurrent = Math.max(1, Number(process.env.VERTEX_MAX_CONCURRENT) || 3)
const LOCATION = process.env.VERTEX_LOCATION || 'us-central1'
const API_BASE = (process.env.VERTEX_API_BASE || '').replace(/\/+$/, '')
const GCLOUD = process.env.GCLOUD_PATH || ['/opt/homebrew/bin/gcloud', '/usr/local/bin/gcloud'].find(existsSync) || 'gcloud'
const MAX_FILE_BYTES = 20 * 1024 * 1024
const POLL_MS = Number(process.env.VERTEX_POLL_MS) || 10_000
const VIDEO_TIMEOUT_MS = Number(process.env.VERTEX_VIDEO_TIMEOUT_MS) || 15 * 60 * 1000
const SUBMIT_RETRIES = 3
// 还有备胎号时，前面的号回 429 只重交这么多次就换号（不用把 20s+40s+80s 都等完）
const FAILOVER_RETRIES = Math.max(0, Number(process.env.VERTEX_FAILOVER_RETRIES ?? 1))
let retryLimit = SUBMIT_RETRIES
const SUBMIT_BACKOFF_MS = Number(process.env.VERTEX_SUBMIT_BACKOFF_MS) || 20_000

const OMNI_MODEL = 'gemini-omni-1.2-flash'
const DEFAULT_VIDEO_MODEL = OMNI_MODEL
const VIDEO_MODELS = {
  [OMNI_MODEL]: 'omni',
  'veo-3.1-generate-001': 'std',
  'veo-3.1-fast-generate-001': 'fast',
  'veo-3.1-lite-generate-001': 'lite',
}
// 美元 / 秒视频
// Veo: [带音频, 不带音频]，按分辨率
// Omni 1.2 Flash: 官方 $12 / 1M video tokens (含音频)；按官方分辨率 token 速率折算（输入图 1120 tokens/图 ≈ $0.0017，估算略）
const VIDEO_PRICE = {
  omni: {
    '360p': 1931 * 12 / 1e6,   // $0.023172 / s
    '720p': 5792 * 12 / 1e6,   // $0.069504 / s (~$0.070/s)
    '1080p': 8688 * 12 / 1e6,  // $0.104256 / s
    '4k': 17376 * 12 / 1e6,    // $0.208512 / s
  },
  std: { '720p': [0.40, 0.20], '1080p': [0.40, 0.20], '4k': [0.60, 0.40] },
  fast: { '720p': [0.10, 0.08], '1080p': [0.12, 0.10], '4k': [0.30, 0.25] },
  lite: { '720p': [0.05, 0.03], '1080p': [0.08, 0.05] },
}
const DEFAULT_DURATION = 4
const VEO_DURATIONS = [4, 6, 8]
const VEO_RESOLUTIONS = ['720p', '1080p', '4k']
const OMNI_RESOLUTIONS = ['360p', '720p', '1080p', '4k']
const OMNI_ASPECTS = ['16:9', '9:16']

// 美元 / 张（输出）。写成对象的按 imageSize 分档；写成数字的老模型不分档（按 1K 估）。
// Nano Banana 3 / 2.1：12-09 按 Gemini API 标准价（输出图 $30/M token）抄的，Vertex 官方页没写 2K 以上的数，以结算页为准。
const NB_PRICE = { '1K': 0.0336, '2K': 0.0504, '4K': 0.1134 }
const IMAGE_PRICE = {
  'gemini-nano-banana-3': { ...NB_PRICE, '8K': 0.3402 },
  'gemini-nano-banana-2.1': NB_PRICE,
  'gemini-3.1-flash-image': 0.067,
  'gemini-3.1-flash-lite-image': 0.034,
  'gemini-3-pro-image': 0.134,
}
const IMAGE_SIZES = ['1K', '2K', '4K', '8K']
// 按 token 计费的出图模型：[输入, 文字+思考输出, 图片输出] 美元 / 100 万 token（12-09 第三方整理，NB3 与 2.1 同价）。
// 12-09 真调看到：Nano Banana 3 每次都会思考（几百到几千 token），图层 / SVG 还会出文字 token，这些都另收钱。
const IMAGE_TOKEN_PRICE = {
  'gemini-nano-banana-3': [1.5, 7.5, 30],
  'gemini-nano-banana-2.1': [1.5, 7.5, 30],
}
const IMAGE_OUT_TOKENS = { '1K': 1120, '2K': 1680, '4K': 3780, '8K': 11340 }
// 报价时给思考 + 文字留的上限（实际按返回的 usage 记账）
const IMAGE_THINK_ALLOW = Number(process.env.VERTEX_IMAGE_THINK_ALLOW) || 12000
const IMAGE_EFFORTS = ['minimal', 'medium', 'high']
const NB3 = 'gemini-nano-banana-3'
function imageUsageCost(model, u) {
  const p = IMAGE_TOKEN_PRICE[model]
  if (!p || !u) return null
  const det = u.candidatesTokensDetails || []
  const img = det.filter((d) => d.modality === 'IMAGE').reduce((x, d) => x + (d.tokenCount || 0), 0)
  const txt = (u.candidatesTokenCount || 0) - img + (u.thoughtsTokenCount || 0)
  return Math.round(((u.promptTokenCount || 0) * p[0] + txt * p[1] + img * p[2]) / 1e6 * 1e6) / 1e6
}
const DEFAULT_IMAGE_MODEL = 'gemini-nano-banana-3'
const imageUnit = (model, size) => {
  const p = IMAGE_PRICE[model]
  return p == null ? null : typeof p === 'number' ? (size === '8K' ? null : p) : (p[size] ?? null)
}

// 文本模型：美元 / 100 万 token，[输入, 输出(含推理)]，global 端点标准价。
// 2026-12-09 从 cloud.google.com/vertex-ai/generative-ai/pricing 抄的；Carbon/Argon 的五折促销 11-30 已结束。
// 3.8 Flash 到 2026-12-31 是体验价 0.75/3.75，这里按 2027-01-01 起的标准价估（估高不估低）。
const TEXT_PRICE = {
  'gemini-4-carbon': [4.0, 20.0],
  'gemini-4-argon': [4.0, 20.0],
  'gemini-4-neon': [3.0, 15.0],
  'gemini-4-hydrogen': [1.5, 7.5],
  'gemini-3.8-flash': [1.5, 7.5],
}
const DEFAULT_TEXT_MODEL = 'gemini-4-carbon'

// 配音（Gemini TTS）：[输入文字, 输出音频] 美元 / 100 万 token，音频约 25 token/秒（12-09 实测 6.16 秒 = 154 token）。
// 价格抄自 Gemini API 模型页（Vertex 定价页没抓到），2027-01-01 起翻倍。
const SPEECH_PRICE = {
  'gemini-3.8-flash-tts': [[0.5, 9], [1, 18]],
  'gemini-3.8-flash-lite-tts': [[0.5, 6], [1, 12]],
}
const speechRate = (m) => SPEECH_PRICE[m]?.[new Date().toISOString().slice(0, 10) >= '2027-01-01' ? 1 : 0]
const DEFAULT_SPEECH_MODEL = 'gemini-3.8-flash-tts'
const DEFAULT_VOICE = 'Kore'
const VOICES = ['Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Aoede', 'Callirrhoe', 'Autonoe', 'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina', 'Erinome', 'Algenib', 'Rasalgethi', 'Laomedeia', 'Achernar', 'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird', 'Zubenelgenubi', 'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat']
const SPEECH_MAX_OUT = 16384 // 输出上限，约 11 分钟音频
// 配乐（Lyria 3）：按次估价。Vertex 官方价没查到，用 Gemini API 第三方整理的数：clip 30 秒 $0.04，pro 整首 $0.08。
const MUSIC_PRICE = { 'lyria-3-clip-preview': 0.04, 'lyria-3-pro-preview': 0.08 }
const DEFAULT_MUSIC_MODEL = 'lyria-3-clip-preview'
const AUDIO_KINDS = ['speech', 'music']
const DEFAULT_TEXT_MAX_OUT = 32768
const MAX_TEXT_FILES_BYTES = 4 * 1024 * 1024
const TEXT_TIMEOUT_MS = Number(process.env.VERTEX_TEXT_TIMEOUT_MS) || 60 * 60 * 1000
// 带 media（视频/音频/PDF）时默认用 Neon + xhigh（用户 12-09 定）；纯文本仍默认 Carbon
const DEFAULT_MEDIA_MODEL = 'gemini-4-neon'
const DEFAULT_MEDIA_EFFORT = 'xhigh'
const TEXT_EFFORTS = ['low', 'medium', 'high', 'xhigh']
// 内联上限：12-09 实测 110 MB 的 mp4（请求体 152 MB）能正常生成，更大的没测
const MAX_MEDIA_BYTES = Number(process.env.VERTEX_MAX_MEDIA_BYTES) || 110 * 1024 * 1024
const MEDIA_MIME = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mpeg': 'video/mpeg', '.mpg': 'video/mpeg', '.avi': 'video/x-msvideo', '.3gp': 'video/3gpp',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
}
// 粗估输入 token（只用来拦超额，记账按返回的实际 usage）：中日韩字符按 1 个，其余字符按 0.35 个，往高估
const estTokens = (s) => {
  const cjk = (s.match(/[　-鿿가-힯＀-￯]/g) || []).length
  return Math.ceil(cjk + (s.length - cjk) * 0.35)
}

const VEO_OP_RE = /^projects\/([^/]+)\/locations\/([^/]+)\/publishers\/google\/models\/([^/]+)\/operations\/[^/]+$/
const OMNI_OP_RE = /^projects\/([^/]+)\/locations\/(global)\/interactions\/([^/]+)$/
const OMNI_IN_PROGRESS = new Set(['in_progress', 'queued', 'pending', 'starting', 'processing', 'running'])

const mimeOf = (p) => ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' })[extname(p).toLowerCase()] || ''
const b64 = (p) => readFileSync(p).toString('base64')
const imgObj = (p) => ({ bytesBase64Encoded: b64(p), mimeType: mimeOf(p) })
const omniImgBlock = (p) => ({ type: 'image', mime_type: mimeOf(p), data: b64(p) })

let stopAt = 0
if (IS_CLI) for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { if (stopAt && Date.now() - stopAt > 1500) process.exit(130); stopAt ||= Date.now() })
const cancelled = () => jobCancelled() || stopAt > 0
const sleep = async (ms) => { for (const end = Date.now() + ms; Date.now() < end && !cancelled();) await new Promise((r) => setTimeout(r, Math.min(250, Math.max(1, end - Date.now())))) }
const round3 = (x) => Math.round(x * 1000) / 1000
const fail = (msg, extra) => Object.assign(new Error(msg), extra)

// ---------- 账本 ----------
function ledger(rec) {
  try { appendFileSync(LEDGER, JSON.stringify({ at: new Date().toISOString(), ...rec }) + '\n') } catch (e) {
    console.error(`[vertex-mcp] 账本写不进去（${e?.message || e}）：${JSON.stringify(rec).slice(0, 600)}`)
  }
}
function ledgerView() {
  const last = new Map()
  let i = 0
  try {
    for (const l of readFileSync(LEDGER, 'utf8').split('\n')) {
      if (!l) continue
      try { const r = JSON.parse(l); last.set(r.opName || `#${i++}`, r) } catch {}
    }
  } catch {}
  const rows = [...last.values()]
  const spent = (f = () => true) => round3(rows.filter((r) => r.charged && f(r)).reduce((s, r) => s + (r.estUsd || 0), 0))
  return {
    spent,
    find: (opName) => last.get(opName) || null,
    pending: rows.filter((r) => r.opName && r.charged && !r.ok),
  }
}

// ---------- 账号与认证 ----------
function gcloud(args) {
  return execFileSync(GCLOUD, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }).trim()
}
const ACCOUNTS_FILE = process.env.VERTEX_ACCOUNTS || join(HERE, 'accounts.json')
function loadAccounts() { try { return JSON.parse(readFileSync(ACCOUNTS_FILE, 'utf8')) } catch { return {} } }
// 额度余量（账本估算）：creditUsd 减去账本里这个项目已花的；没写 creditUsd 当作不限
const CREDIT_RESERVE = Number(process.env.VERTEX_CREDIT_RESERVE ?? 10)
function creditOf(acc, v = ledgerView()) {
  const spent = v.spent((r) => r.project === acc.project)
  const left = typeof acc.creditUsd === 'number' ? round3(acc.creditUsd - spent) : null
  const today = new Date().toISOString().slice(0, 10)
  const expired = !!(acc.creditUntil && today > acc.creditUntil)
  return { spent, left, expired, usable: !expired && (left == null || left > CREDIT_RESERVE) }
}
// auto（默认）：按 accounts.json 的先后顺序用第一个额度还够、没过期的号；
// 其余能用的号排成备胎，前面的号一直回 429 时依次换（只在没扣钱的情况下换）。
// 显式写 account=<标签> 就钉死这个号，不换。没有 accounts.json 时用 gcloud 当前账号和项目。
function pickAccount(name, byProject = '') {
  const accs = loadAccounts()
  const keys = Object.keys(accs)
  if (!keys.length) return { label: '', account: '', project: byProject }
  let label = name || process.env.VERTEX_DEFAULT_ACCOUNT || 'auto'
  const one = (k, extra = {}) => ({ label: k, account: accs[k].account || '', project: accs[k].project || '', ...extra })
  if (byProject) {
    label = keys.find((k) => accs[k].project === byProject) || ''
    if (!label) throw new Error(`任务号里的项目 ${byProject} 不在 accounts.json 里，不知道用哪个号取。`)
    return one(label)
  }
  if (label === 'auto') {
    // 写了 "auto": false 的号（比如纯付费、不想被自动花的号）不进自动选号，只能显式指定
    const pool = keys.filter((k) => accs[k].auto !== false)
    const manual = keys.filter((k) => accs[k].auto === false)
    if (!pool.length) throw new Error(`accounts.json 里没有参加自动选号的号，请显式传 account（${keys.join(' / ')}）。`)
    const v = ledgerView()
    const credit = Object.fromEntries(keys.map((k) => [k, creditOf(accs[k], v)]))
    const order = pool.filter((k) => credit[k].usable)
    if (!order.length) {
      // 自动池里的号都见底或过期：不偷偷花别的号，拒发
      throw new Error(`自动选号的 ${pool.map((k) => `${k}（额度按账本剩 $${credit[k].left ?? '?'}${credit[k].expired ? '，已过期' : ''}）`).join('、')} 都不够 $${CREDIT_RESERVE} 余量，没发。先去控制台结算页核实额度；确定要花${manual.length ? ` ${manual.join(' / ')} 的钱` : '这个号'}就显式传 account。`)
    }
    const note = order[0] !== pool[0] ? `${pool[0]} 额度${credit[pool[0]].expired ? '已过期' : `按账本只剩 $${credit[pool[0]].left}`}，改用 ${order[0]}。` : ''
    return one(order[0], { auto: true, fallbacks: order.slice(1), credit, note, manual })
  }
  if (!accs[label]) throw new Error(`不认识的账号 ${label}，可选：${keys.join(' / ')} / auto`)
  return one(label)
}
function accountLine(acc) {
  if (!acc.auto) return ''
  const c = acc.credit?.[acc.label]
  return `自动选号：${acc.label}${c?.left != null ? `（额度按账本估算还剩 $${c.left}）` : ''}${acc.fallbacks.length ? `，回 429 时换 ${acc.fallbacks.join(' → ')}` : '，没有备用号，回 429 只重试'}${acc.manual?.length ? `；${acc.manual.join(' / ')} 不参加自动选号，要用得显式指定` : ''}${acc.note ? `。${acc.note}` : ''}`
}
function auth(acc) {
  let token, project
  const who = acc.account ? [`--account=${acc.account}`] : []
  try { token = gcloud(['auth', 'print-access-token', ...who]) } catch (e) {
    throw new Error(`拿不到 gcloud 令牌${acc.account ? `（${acc.account}）` : ''}：${String(e.stderr || e.message).trim().split('\n').slice(-3).join(' ')}。在终端跑一次 gcloud auth login。`)
  }
  project = acc.project || process.env.VERTEX_PROJECT || ''
  if (!project) { try { project = gcloud(['config', 'get-value', 'project']) } catch {} }
  if (!project || project === '(unset)') throw new Error('没有项目 ID：在 accounts.json 里写 project，或设环境变量 VERTEX_PROJECT。')
  return { token, project }
}

// ---------- REST 与公共重试 ----------
async function callJson(url, token, project, { method = 'POST', body } = {}) {
  const headers = { Authorization: `Bearer ${token}` }
  if (project) headers['x-goog-user-project'] = project
  if (body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8'
  let res, text
  try {
    res = await fetch(url, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    text = await res.text()
  } catch (e) {
    throw fail(`网络错误：${e?.cause?.code || e?.cause?.message || e?.message || e}`, { network: true })
  }
  let json = null
  try { json = JSON.parse(text) } catch {}
  if (!res.ok) throw fail(`HTTP ${res.status}: ${(json?.error?.message || text).slice(0, 1500)}`, { status: res.status })
  return json
}

async function submitWithRetry(label, fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (e) {
      if (e.network) throw fail(`${e.message}。提交时断的，不确定谷歌收没收到，没自动重发（怕重复扣费）；过几分钟看控制台结算页，没扣再重发。`, { network: true })
      if (![429, 503].includes(e.status) || i >= retryLimit || cancelled()) throw e
      const wait = SUBMIT_BACKOFF_MS * 2 ** i
      setProgressNote(`${label} 回 ${e.status}（限流或忙，没收这次提交），${Math.round(wait / 1000)} 秒后重交，第 ${i + 2} 次`)
      await sleep(wait)
      if (cancelled()) throw e
    }
  }
}

// 存成 <name>_tNN<ext>，独占创建（wx）：并发写同名也不会互相盖
function saveNext(outDir, name, ext, buf) {
  mkdirSync(outDir, { recursive: true })
  for (let i = 1; i < 10000; i++) {
    const f = join(outDir, `${name}_t${String(i).padStart(2, '0')}${ext}`)
    try { writeFileSync(f, buf, { flag: 'wx' }); return f } catch (e) { if (e.code !== 'EEXIST') throw e }
  }
  throw new Error(`${outDir} 里 ${name}_tNN${ext} 的号用完了`)
}

function checkFile(cwd, p, what) {
  const f = resolve(cwd, p)
  if (!existsSync(f) || !statSync(f).isFile()) return [null, `${what} 不存在：${f}`]
  if (statSync(f).size > MAX_FILE_BYTES) return [null, `${what} 超过 20 MB：${f}`]
  if (!mimeOf(f)) return [null, `${what} 只认 png / jpg / webp：${f}`]
  return [f, '']
}

function estimate(a) {
  if (a.kind === 'video') {
    const tier = VIDEO_MODELS[a.model]
    if (tier === 'omni') {
      const rate = VIDEO_PRICE.omni[a.resolution]
      return rate == null ? null : round3(rate * a.durationSec * a.n)
    }
    const row = VIDEO_PRICE[tier]?.[a.resolution]
    return row ? round3(row[a.audio ? 0 : 1] * a.durationSec * a.n) : null
  }
  if (a.kind === 'speech') {
    const p = speechRate(a.model)
    return p ? round3(a.n * (a.inTokens * p[0] + a.outTokens * p[1]) / 1e6) : null
  }
  if (a.kind === 'music') return MUSIC_PRICE[a.model] == null ? null : round3(MUSIC_PRICE[a.model] * a.n)
  if (a.kind === 'text') {
    const p = TEXT_PRICE[a.model]
    return p ? round3((a.inTokens * p[0] + a.maxOutputTokens * p[1]) / 1e6) : null
  }
  const tp = IMAGE_TOKEN_PRICE[a.model]
  if (tp) {
    const outImgs = a.layers || 1
    const inTok = estTokens(a.prompt) + 1120 * (a.refs.length + (a.image ? 1 : 0) + (a.mask ? 1 : 0))
    const think = IMAGE_THINK_ALLOW + (a.svg ? 8000 : 0) + 600 * outImgs
    return round3(a.n * (inTok * tp[0] + think * tp[1] + outImgs * IMAGE_OUT_TOKENS[a.imageSize] * tp[2]) / 1e6)
  }
  const per = imageUnit(a.model, a.imageSize)
  return per == null ? null : round3(per * a.n)
}

// 文本：把 files 里的文本文件按顺序拼进提示词，返回 [拼好的字符串, 错误]
function readTextFiles(cwd, list) {
  let total = 0
  const blocks = []
  for (const p of list) {
    const f = resolve(cwd, String(p))
    if (!existsSync(f) || !statSync(f).isFile()) return ['', `文件不存在：${f}`]
    const buf = readFileSync(f)
    total += buf.length
    if (total > MAX_TEXT_FILES_BYTES) return ['', `files 合计超过 ${MAX_TEXT_FILES_BYTES / 1024 / 1024} MB，拆开发。`]
    if (buf.includes(0)) return ['', `不是文本文件（含 0 字节）：${f}；图片请放 refs。`]
    const rel = f.startsWith(cwd + '/') ? f.slice(cwd.length + 1) : f
    blocks.push(`<file path="${rel}">\n${buf.toString('utf8')}\n</file>`)
  }
  return [blocks.join('\n\n'), '']
}

function prepare(a) {
  const kind = ['image', 'video', 'text', 'speech', 'music'].includes(a.kind) ? a.kind : ''
  if (!kind) return { error: '`kind` 要写 video、image、text、speech（配音）或 music（配乐）。' }
  const cwd = resolve(a.cwd || defaultCwd)
  if (!existsSync(cwd)) return { error: `cwd 不存在：${cwd}` }
  const base = {
    kind, cwd,
    outDir: resolve(cwd, a.outDir || `tmp/vertex-${kind === 'text' ? 'text' : AUDIO_KINDS.includes(kind) ? 'audio' : kind + 's'}`),
    name: (a.name || (kind === 'text' ? 'reply' : kind)).replace(/[^\w.-]/g, '_'),
  }

  if (a.resumeOp) {
    if (kind !== 'video') return { error: 'resumeOp 只用于视频任务。' }
    const opStr = String(a.resumeOp).trim()
    const vm = VEO_OP_RE.exec(opStr)
    const om = OMNI_OP_RE.exec(opStr)
    if (!vm && !om) {
      return { error: 'resumeOp 要写完整任务号：Veo 写成 projects/…/locations/…/publishers/google/models/…/operations/…，Omni 写成 projects/…/locations/global/interactions/…（账本 ledger.jsonl 里的 opName）。' }
    }
    const m = vm || om
    let acc
    try { acc = pickAccount('', m[1]) } catch (e) { return { error: e.message } }
    const prev = ledgerView().find(m[0])
    const api = om ? 'interactions' : 'veo'
    const model = om ? (prev?.model || OMNI_MODEL) : m[3]
    return {
      args: {
        ...base, api, model, name: a.name ? base.name : (prev?.name || base.name),
        acc, resumeOp: m[0], opLocation: m[2], interactionId: om ? m[3] : '', prev,
      },
    }
  }

  const promptOptional = (kind === 'image' && a.upscale === true) || (kind === 'speech' && Array.isArray(a.lines) && a.lines.length > 0)
  if (!promptOptional && (typeof a.prompt !== 'string' || !a.prompt.trim())) return { error: '`prompt` 必填。' }
  let acc
  try { acc = pickAccount(a.account) } catch (e) { return { error: e.message } }
  const out = {
    ...base, prompt: typeof a.prompt === 'string' ? a.prompt.trim() : '', acc,
    n: Number.isInteger(a.n) ? Math.min(Math.max(a.n, 1), 4) : 1,
    maxUsd: typeof a.maxUsd === 'number' && a.maxUsd > 0 ? a.maxUsd : 2,
    aspectRatio: a.aspectRatio || '16:9',
    negativePrompt: typeof a.negativePrompt === 'string' ? a.negativePrompt : '',
    seed: Number.isInteger(a.seed) ? a.seed : undefined,
    tag: typeof a.tag === 'string' ? a.tag.trim().slice(0, 60) : '',
    budgetUsd: typeof a.budgetUsd === 'number' && a.budgetUsd > 0 ? a.budgetUsd : 0,
    dryRun: a.dryRun === true,
  }
  if (out.budgetUsd && !out.tag) return { error: '写了 budgetUsd 就要写 tag（按 tag 累计，比如 ep01）。' }
  const refs = Array.isArray(a.refs) ? a.refs : []
  out.refs = []
  for (const r of refs) { const [f, err] = checkFile(cwd, r, '参考图'); if (err) return { error: err }; out.refs.push(f) }

  if (kind === 'video') {
    out.model = a.model || DEFAULT_VIDEO_MODEL
    if (!VIDEO_MODELS[out.model]) return { error: `不认识的视频模型 ${out.model}，可选：${Object.keys(VIDEO_MODELS).join(' / ')}` }
    const isOmni = VIDEO_MODELS[out.model] === 'omni'
    out.api = isOmni ? 'interactions' : 'veo'
    out.image = ''
    out.lastFrame = ''
    if (a.image) { const [f, err] = checkFile(cwd, a.image, '首帧'); if (err) return { error: err }; out.image = f }
    if (a.lastFrame) { const [f, err] = checkFile(cwd, a.lastFrame, '尾帧'); if (err) return { error: err }; if (!out.image) return { error: '有尾帧就必须有首帧。' }; out.lastFrame = f }
    if (out.refs.length && out.image) return { error: '参考图（refs）不能和首帧（image）同用，二选一。' }

    if (isOmni) {
      if (out.negativePrompt.trim()) return { error: `${OMNI_MODEL} 不支持 negativePrompt；请把否定要求直接写进 prompt。` }
      if (a.audio === false) return { error: 'Omni 不能关音频，要无声的片在剪辑里静音。' }
      out.audio = true
      if (!OMNI_ASPECTS.includes(out.aspectRatio)) return { error: `Omni aspectRatio 只能是 ${OMNI_ASPECTS.join(' / ')}，收到 ${JSON.stringify(out.aspectRatio)}。` }
      out.resolution = a.resolution ?? '720p'
      if (!OMNI_RESOLUTIONS.includes(out.resolution)) return { error: `Omni resolution 只能是 ${OMNI_RESOLUTIONS.join(' / ')}，收到 ${JSON.stringify(a.resolution)}。` }
      out.durationSec = a.durationSec ?? DEFAULT_DURATION
      const maxDur = out.lastFrame ? 10 : 15
      if (!Number.isInteger(out.durationSec) || out.durationSec < 3 || out.durationSec > maxDur) {
        return { error: `Omni ${out.lastFrame ? '带首尾帧时 ' : ''}durationSec 必须是 3–${maxDur} 的整数，收到 ${JSON.stringify(a.durationSec)}。` }
      }
      if (out.refs.length > 10) return { error: 'Omni 参考图最多 10 张。' }
    } else {
      out.resolution = a.resolution ?? '720p'
      if (!VEO_RESOLUTIONS.includes(out.resolution)) return { error: `Veo resolution 只能是 ${VEO_RESOLUTIONS.join(' / ')}，收到 ${JSON.stringify(a.resolution)}。` }
      out.durationSec = a.durationSec ?? DEFAULT_DURATION
      if (!VEO_DURATIONS.includes(out.durationSec)) return { error: `Veo durationSec 只能是 ${VEO_DURATIONS.join(' / ')}，收到 ${JSON.stringify(a.durationSec)}。` }
      out.audio = a.audio === true
      if (out.refs.length > 3) return { error: 'Veo 参考图最多 3 张。' }
    }
  } else if (kind === 'speech') {
    out.api = 'speech'
    out.model = a.model || DEFAULT_SPEECH_MODEL
    if (!SPEECH_PRICE[out.model]) return { error: `配音模型只有 ${Object.keys(SPEECH_PRICE).join(' / ')}。` }
    if (out.refs.length) return { error: '配音不收图片。' }
    const voiceOf = (v) => VOICES.find((x) => x.toLowerCase() === String(v).toLowerCase())
    out.voice = voiceOf(a.voice || DEFAULT_VOICE)
    if (!out.voice) return { error: `voice 只能是这 30 个之一：${VOICES.join(' ')}。` }
    out.style = typeof a.style === 'string' ? a.style.trim() : ''
    out.languageCode = typeof a.languageCode === 'string' ? a.languageCode.trim() : ''
    out.lines = []
    if (Array.isArray(a.lines) && a.lines.length) {
      if (out.prompt) return { error: 'prompt 和 lines 只写一个：单人一段话用 prompt，按角色分句用 lines。' }
      for (const l of a.lines) {
        if (!l || typeof l.text !== 'string' || !l.text.trim()) return { error: 'lines 每一项要有 text。' }
        out.lines.push({ speaker: typeof l.speaker === 'string' ? l.speaker.trim() : '', text: l.text.trim(), style: typeof l.style === 'string' ? l.style.trim() : '' })
      }
      const names = [...new Set(out.lines.map((l) => l.speaker).filter(Boolean))]
      if (names.length > 2) return { error: `一次最多 2 个说话人，现在有 ${names.length} 个：${names.join('、')}。多的分几次生成再拼。` }
      if (names.length === 2 && out.lines.some((l) => !l.speaker)) return { error: '两个人对话时 lines 每一句都要写 speaker。' }
      const sp = a.speakers && typeof a.speakers === 'object' ? a.speakers : {}
      out.speakers = {}
      const fallback = ['Kore', 'Puck']
      names.forEach((n, i) => { out.speakers[n] = voiceOf(sp[n] || (names.length === 1 ? out.voice : fallback[i])) })
      const bad = names.filter((n) => !out.speakers[n])
      if (bad.length) return { error: `speakers 里 ${bad.join('、')} 的声音不在 30 个预设里：${VOICES.join(' ')}。` }
    }
    out.chars = (out.prompt + out.lines.map((l) => l.text).join('')).length
    out.inTokens = estTokens(out.prompt + out.style + out.lines.map((l) => l.speaker + l.text + l.style).join('')) + 30
    out.outTokens = Math.min(SPEECH_MAX_OUT, Math.max(300, out.chars * 10))
  } else if (kind === 'music') {
    out.api = 'music'
    out.model = a.model || DEFAULT_MUSIC_MODEL
    if (MUSIC_PRICE[out.model] == null) return { error: `配乐模型只有 ${Object.keys(MUSIC_PRICE).join(' / ')}（clip 固定约 30 秒，pro 出整首，时长写进 prompt）。` }
    if (out.refs.length) return { error: '配乐暂不支持参考图（没测过）。' }
    out.instrumental = a.instrumental === true
    out.lyrics = typeof a.lyrics === 'string' ? a.lyrics.trim() : ''
    if (out.instrumental && out.lyrics) return { error: 'instrumental 和 lyrics 只能二选一。' }
  } else if (kind === 'text') {
    out.api = 'text'
    out.n = 1
    out.media = []
    let mediaBytes = 0
    for (const m of Array.isArray(a.media) ? a.media : []) {
      const f = resolve(cwd, String(m))
      if (!existsSync(f) || !statSync(f).isFile()) return { error: `media 文件不存在：${f}` }
      const mime = MEDIA_MIME[extname(f).toLowerCase()]
      if (!mime) return { error: `media 不认这个格式：${f}（视频 mp4/mov/webm/mpeg/avi/3gp，音频 mp3/wav/m4a/aac/flac/ogg/opus，pdf，图片 png/jpg/webp）` }
      mediaBytes += statSync(f).size
      if (mediaBytes > MAX_MEDIA_BYTES) return { error: `media 合计超过 ${Math.round(MAX_MEDIA_BYTES / 1024 / 1024)} MB（内联上限，只实测到这么大）。先用 ffmpeg 压小或切段，例如 ffmpeg -i in.mp4 -vf scale=-2:720 -crf 30 out.mp4。` }
      out.media.push({ path: f, mime })
    }
    out.mediaMB = Math.round(mediaBytes / 1024 / 102.4) / 10
    const hasMedia = out.media.length > 0
    out.model = a.model || (hasMedia ? DEFAULT_MEDIA_MODEL : DEFAULT_TEXT_MODEL)
    if (!TEXT_PRICE[out.model]) return { error: `不认识的文本模型 ${out.model}，可选：${Object.keys(TEXT_PRICE).join(' / ')}（要加新模型先在 TEXT_PRICE 里补单价）。` }
    if (out.refs.length > 10) return { error: '文本任务参考图最多 10 张。' }
    out.system = typeof a.system === 'string' ? a.system.trim() : ''
    const [filesText, ferr] = readTextFiles(cwd, Array.isArray(a.files) ? a.files : [])
    if (ferr) return { error: ferr }
    out.filesText = filesText
    out.fileCount = Array.isArray(a.files) ? a.files.length : 0
    out.effort = a.effort == null ? (hasMedia && !a.model ? DEFAULT_MEDIA_EFFORT : '') : String(a.effort)
    if (out.effort && !TEXT_EFFORTS.includes(out.effort)) return { error: `effort 只能是 ${TEXT_EFFORTS.join(' / ')}，收到 ${JSON.stringify(a.effort)}。` }
    out.maxOutputTokens = a.maxOutputTokens ?? DEFAULT_TEXT_MAX_OUT
    if (!Number.isInteger(out.maxOutputTokens) || out.maxOutputTokens < 256 || out.maxOutputTokens > 1_000_000) return { error: 'maxOutputTokens 要是 256–1000000 的整数。' }
    out.temperature = typeof a.temperature === 'number' ? a.temperature : undefined
    out.inTokens = estTokens(out.system) + estTokens(out.filesText) + estTokens(out.prompt) + 1120 * out.refs.length
  } else {
    out.api = 'image'
    out.model = a.model || DEFAULT_IMAGE_MODEL
    out.upscale = a.upscale === true
    out.imageSize = IMAGE_SIZES.includes(a.imageSize) ? a.imageSize : (out.upscale ? '2K' : '1K')
    if (IMAGE_PRICE[out.model] != null && imageUnit(out.model, out.imageSize) == null) return { error: `${out.model} 不支持 ${out.imageSize}（8K 只有 gemini-nano-banana-3 有）。` }
    out.aspectGiven = typeof a.aspectRatio === 'string' && !!a.aspectRatio
    out.svg = a.svg === true
    out.layers = a.layers === undefined ? 0 : a.layers
    out.background = a.background ? String(a.background).toLowerCase() : ''
    out.effort = a.effort ? String(a.effort).toLowerCase() : ''
    const nb3Only = [out.upscale && 'upscale', out.svg && 'svg', out.layers && 'layers', out.background && 'background', a.mask && 'mask', out.effort && 'effort'].filter(Boolean)
    if (nb3Only.length && out.model !== NB3) return { error: `${nb3Only.join(' / ')} 只有 ${NB3} 支持，现在是 ${out.model}。` }
    if (out.layers && (!Number.isInteger(out.layers) || out.layers < 2 || out.layers > 6)) return { error: 'layers 要是 2–6 的整数（拆成几层全画布 PNG，第 0 层是背景）。' }
    if (out.background && !['auto', 'opaque', 'transparent'].includes(out.background)) return { error: 'background 只能是 auto / opaque / transparent。' }
    if (out.effort && !IMAGE_EFFORTS.includes(out.effort)) return { error: `出图的 effort 只能是 ${IMAGE_EFFORTS.join(' / ')}。` }
    if ([out.upscale, out.svg, out.layers > 0].filter(Boolean).length > 1) return { error: 'upscale、svg、layers 一次只能选一个。' }
    if (a.image) { const [f, err] = checkFile(cwd, a.image, '底图 image'); if (err) return { error: err }; out.image = f }
    if (a.mask) {
      const [f, err] = checkFile(cwd, a.mask, '蒙版 mask'); if (err) return { error: err }
      if (mimeOf(f) !== 'image/png') return { error: '蒙版要是 png（白色 = 要改的地方，和底图同尺寸）。' }
      if (!out.image) return { error: '传了 mask 就要传 image（要改的底图）。' }
      out.mask = f
    }
    if (out.upscale) {
      if (!out.image && !out.refs.length) return { error: 'upscale 要用 image 传要放大的图。' }
      if (out.prompt) return { error: 'upscale 不能带 prompt（谷歌规定只收图片，带字回 400）。' }
      if (out.imageSize === '1K') return { error: 'upscale 只放大到 2K / 4K / 8K。' }
    }
    if (out.svg && ['4K', '8K'].includes(out.imageSize)) return { error: 'svg 里嵌的位图最大 2K，imageSize 用 1K 或 2K。' }
    const maxRefs = out.model === NB3 ? 14 : 6
    if (out.refs.length + (out.image ? 1 : 0) > maxRefs) return { error: `参考图最多 ${maxRefs} 张（含 image）。` }
  }

  const est = estimate(out)
  out.estUsd = est
  if (est == null) return { error: `单价表里没有 ${out.model}${kind === 'video' ? ` ${out.resolution}` : ''}，估不了价，没发。先在 server.mjs 的单价表里补上。` }
  out.stops = moneyStops(out)
  // 文本任务在 execute 里先调免费的 countTokens 拿准数再拦，这里不拦
  if (kind !== 'text' && out.stops.length && !out.dryRun) return { error: `${out.stops.join('；')}，没发。确认要花再调高。` }
  return { args: out }
}

function moneyStops(out) {
  const est = out.estUsd
  out.tagSpent = out.tag ? ledgerView().spent((r) => r.tag === out.tag) : 0
  const stops = []
  if (est > out.maxUsd) stops.push(`估价 $${est} 超过 maxUsd $${out.maxUsd}`)
  if (out.budgetUsd && round3(out.tagSpent + est) > out.budgetUsd) stops.push(`${out.tag} 已花 $${out.tagSpent}，加上这次 $${est} 超过预算 $${out.budgetUsd}`)
  return stops
}

// ---------- Veo (predictLongRunning) ----------
const videoBase = (project, location, model) =>
  `${API_BASE || `https://${location}-aiplatform.googleapis.com`}/v1/projects/${project}/locations/${location}/publishers/google/models/${model}`

function videoBody(a) {
  const instance = { prompt: a.prompt }
  if (a.image) instance.image = imgObj(a.image)
  if (a.lastFrame) instance.lastFrame = imgObj(a.lastFrame)
  if (a.refs.length) instance.referenceImages = a.refs.map((r) => ({ image: imgObj(r), referenceType: 'asset' }))
  const parameters = {
    aspectRatio: a.aspectRatio, durationSeconds: a.durationSec, generateAudio: a.audio,
    resolution: a.resolution, sampleCount: a.n, personGeneration: 'allow_adult',
  }
  if (a.negativePrompt) parameters.negativePrompt = a.negativePrompt
  if (a.seed != null) parameters.seed = a.seed
  return { instances: [instance], parameters }
}

async function submitVeo(a, token, project) {
  const url = `${videoBase(project, LOCATION, a.model)}:predictLongRunning`
  const body = videoBody(a)
  return submitWithRetry('Vertex Veo', async () => {
    const op = await callJson(url, token, project, { body })
    if (!op?.name) throw new Error(`没拿到任务号：${JSON.stringify(op).slice(0, 500)}`)
    return op.name
  })
}

async function pollVeo(a, token, project, location, opName, firstWaitMs) {
  const url = `${videoBase(project, location, a.model)}:fetchPredictOperation`
  const t0 = Date.now()
  let bad = 0
  for (let wait = firstWaitMs; ; wait = POLL_MS) {
    if (cancelled()) return { cancelled: true, opName }
    if (Date.now() - t0 > VIDEO_TIMEOUT_MS) throw fail(`等了 ${Math.round(VIDEO_TIMEOUT_MS / 60000)} 分钟还没出。任务还在谷歌那边，之后用 resumeOp 取回（不重复扣费）：${opName}`, { opName, charged: true })
    await sleep(wait)
    if (cancelled()) return { cancelled: true, opName }
    let st
    try { st = await callJson(url, token, project, { body: { operationName: opName } }); bad = 0 } catch (e) {
      if (e.status === 400 || e.status === 404) throw fail(`查不到这个任务（${e.message}）：${opName}`, { opName, charged: true })
      bad++
      if (e.status === 401) { try { token = auth(a.acc).token } catch {} }
      setProgressNote(`查询失败 ${bad} 次（${String(e.message).slice(0, 80)}），接着等`)
      continue
    }
    if (!st?.done) { setProgressNote(`Veo 生成中 ${Math.round((Date.now() - t0) / 1000)} 秒`); continue }
    if (st.error) throw fail(`Veo 报错：${JSON.stringify(st.error).slice(0, 1500)}`, { opName, charged: false })
    const resp = st.response || {}
    const all = resp.videos || resp.generatedSamples?.map((s) => s.video) || []
    const vids = all.filter((v) => v?.bytesBase64Encoded)
    const files = []
    try { for (const v of vids) files.push(saveNext(a.outDir, a.name, '.mp4', Buffer.from(v.bytesBase64Encoded, 'base64'))) } catch (e) {
      throw fail(`片出了但存不下来（${e?.message || e}）。修好后用 resumeOp 取回（不重复扣费）：${opName}`, { opName, charged: true })
    }
    const notes = all.length > vids.length ? [`有 ${all.length - vids.length} 条没带视频数据：${JSON.stringify(all.filter((v) => !v?.bytesBase64Encoded)).slice(0, 300)}`] : []
    return { files, notes, filtered: resp.raiMediaFilteredCount || 0, reasons: resp.raiMediaFilteredReasons || [], opName, sec: Math.round((Date.now() - t0) / 1000) }
  }
}

// ---------- Omni 1.2 Flash (Interactions API) ----------
const omniBase = (project) =>
  `${API_BASE || 'https://aiplatform.googleapis.com'}/v1beta1/projects/${project}/locations/global/interactions`

function omniBody(a) {
  let task = 'text_to_video'
  const input = []
  if (a.image) {
    task = 'image_to_video'
    input.push(omniImgBlock(a.image))
    if (a.lastFrame) input.push(omniImgBlock(a.lastFrame))
  } else if (a.refs.length) {
    task = 'reference_to_video'
    for (const r of a.refs) input.push(omniImgBlock(r))
  }
  input.push({ type: 'text', text: a.prompt })
  const generation_config = { video_config: { task } }
  if (a.seed != null) generation_config.seed = a.seed
  return {
    model: a.model,
    store: true,
    background: true,
    input,
    response_format: {
      type: 'video',
      delivery: 'inline',
      aspect_ratio: a.aspectRatio,
      resolution: a.resolution,
      duration: `${a.durationSec}s`,
    },
    generation_config,
  }
}

function extractOmniVideos(st) {
  const vids = []
  const texts = []
  for (const step of st?.steps || []) {
    if (step?.type !== 'model_output') continue
    for (const c of step.content || []) {
      if (c?.type === 'video' && c.data) vids.push(c.data)
      else if (c?.type === 'text' && c.text) texts.push(c.text)
    }
  }
  if (!vids.length) {
    for (const c of st?.outputs || []) {
      if (c?.type === 'video' && c.data) vids.push(c.data)
      else if (c?.type === 'text' && c.text) texts.push(c.text)
    }
  }
  if (!vids.length && st?.output_video?.data) vids.push(st.output_video.data)
  return { vids, texts }
}

async function submitOmni(a, token, project) {
  const url = omniBase(project)
  const body = omniBody(a)
  return submitWithRetry('Vertex Omni', async () => {
    const inter = await callJson(url, token, project, { body })
    const rawId = inter?.id
    if (!rawId) throw new Error(`没拿到 interaction id：${JSON.stringify(inter).slice(0, 500)}`)
    const opName = String(rawId).startsWith('projects/')
      ? String(rawId)
      : `projects/${project}/locations/global/interactions/${rawId}`
    return { opName, interactionId: String(rawId).split('/').pop(), initial: inter }
  })
}

async function pollOmni(a, token, project, opName, interactionId, firstWaitMs) {
  const url = `${omniBase(project)}/${encodeURIComponent(interactionId)}?stream=false`
  const t0 = Date.now()
  let bad = 0
  for (let wait = firstWaitMs; ; wait = POLL_MS) {
    if (cancelled()) return { cancelled: true, opName }
    if (Date.now() - t0 > VIDEO_TIMEOUT_MS) throw fail(`等了 ${Math.round(VIDEO_TIMEOUT_MS / 60000)} 分钟还没出。任务还在谷歌那边，7 天内可用 resumeOp 取回（不重复扣费）：${opName}`, { opName, charged: true })
    await sleep(wait)
    if (cancelled()) return { cancelled: true, opName }
    let st
    try { st = await callJson(url, token, project, { method: 'GET' }); bad = 0 } catch (e) {
      if (e.status === 400 || e.status === 404) throw fail(`查不到这个 interaction（${e.message}）：${opName}`, { opName, charged: true })
      bad++
      if (e.status === 401) { try { token = auth(a.acc).token } catch {} }
      setProgressNote(`Omni 查询失败 ${bad} 次（${String(e.message).slice(0, 80)}），接着等`)
      continue
    }
    if (OMNI_IN_PROGRESS.has(st?.status)) {
      setProgressNote(`Omni 生成中（${st.status}）${Math.round((Date.now() - t0) / 1000)} 秒`)
      continue
    }
    if (st?.status !== 'completed') {
      throw fail(`Omni 状态 ${st?.status || '?'}：${JSON.stringify(st?.errors || st?.error || st).slice(0, 1200)}`, { opName, charged: false })
    }
    const { vids, texts } = extractOmniVideos(st)
    const files = []
    try { for (const d of vids) files.push(saveNext(a.outDir, a.name, '.mp4', Buffer.from(d, 'base64'))) } catch (e) {
      throw fail(`片出了但存不下来（${e?.message || e}）。修好后用 resumeOp 取回（不重复扣费）：${opName}`, { opName, charged: true })
    }
    const notes = texts.length ? [texts.join(' ').slice(0, 500)] : []
    return { files, notes, filtered: 0, reasons: [], opName, sec: Math.round((Date.now() - t0) / 1000) }
  }
}

// ---------- Image (Nano Banana) ----------
async function runImage(a, token, project) {
  const nb3 = a.model === NB3
  const urlBase = `${API_BASE || 'https://aiplatform.googleapis.com'}/v1/projects/${project}/locations/global/publishers/google/models/${a.model}`
  const img = (p, ref) => ({ inlineData: { mimeType: mimeOf(p), data: b64(p) }, ...(ref ? { imageMetadata: { referenceType: ref } } : {}) })
  const parts = []
  if (a.image) parts.push(img(a.image, a.mask ? 'BASE_IMAGE' : ''))
  if (a.mask) parts.push(img(a.mask, 'MASK'))
  parts.push(...a.refs.map((r) => img(r)))
  let text = a.prompt
  if (a.layers) text += `\n\nOutput the picture as ${a.layers} separate full-canvas layers in z-order (same width and height): layer 0 is the opaque background, layers 1–${a.layers - 1} are transparent RGBA PNG layers stacked on top.`
  if (text) parts.push({ text })
  const imageConfig = { imageSize: a.imageSize }
  if (!a.upscale && (a.aspectGiven || !(a.image || a.mask))) imageConfig.aspectRatio = a.aspectRatio
  if (a.background) imageConfig.background = a.background.toUpperCase()
  if (a.svg) imageConfig.task = 'SVG_LAYERING'
  if (a.upscale) imageConfig.task = 'UPSCALE'
  if (nb3 && (a.background === 'transparent' || a.layers)) imageConfig.imageOutputOptions = { mimeType: 'image/png' }
  const generationConfig = { responseModalities: nb3 ? ['IMAGE'] : ['TEXT', 'IMAGE'], imageConfig }
  if (a.effort) generationConfig.thinkingConfig = { thinkingLevel: a.effort.toUpperCase() }
  const body = { contents: [{ role: 'user', parts }], generationConfig }

  // Nano Banana 3 走流式（8K 要求，且长思考不怕 fetch 300 秒断）；老模型照旧一次性
  const once = () => submitWithRetry(a.model, async () => {
    if (!nb3) {
      const r = await callJson(`${urlBase}:generateContent`, token, project, { body })
      const c = r?.candidates?.[0]
      return { parts: c?.content?.parts || [], finish: c?.finishReason, usage: r?.usageMetadata, feedback: r?.promptFeedback }
    }
    const out = { parts: [], finish: '', usage: null, feedback: null }
    const r = await postSse(`${urlBase}:streamGenerateContent?alt=sse`, token, project, body, (j) => {
      const c = j?.candidates?.[0]
      for (const p of c?.content?.parts || []) {
        // 流式里文字可能被切成多段，连着的文字并成一段
        const last = out.parts.at(-1)
        if (p.text && !p.thought && last?.text !== undefined && !last.thought) last.text += p.text
        else out.parts.push(p)
      }
      if (c?.finishReason) out.finish = c.finishReason
      if (j?.usageMetadata) out.usage = j.usageMetadata
      if (j?.promptFeedback) out.feedback = j.promptFeedback
      const n = out.parts.filter((p) => p.inlineData && !p.thought).length
      setProgressNote(`${a.model} 思考 / 出图中${n ? `，已收到 ${n} 张` : ''}`)
    })
    if (r.aborted) out.aborted = true
    return out
  })

  const files = []
  const notes = []
  let cost = 0
  let usageSeen = false
  for (let i = 0; i < a.n; i++) {
    if (cancelled()) break
    setProgressNote(`出图 ${i + 1}/${a.n}`)
    let r
    try {
      r = await once()
    } catch (e) {
      if (!files.length) throw e
      notes.push(`第 ${i + 1} 张出错，后面的没再发：${String(e.message).slice(0, 300)}`)
      break
    }
    const c = imageUsageCost(a.model, r.usage)
    if (c != null) { cost += c; usageSeen = true }
    if (r.aborted) { notes.push('已取消：请求已发出，谷歌多半照样收钱。'); break }
    const ps = r.parts.filter((p) => !p.thought)
    const imgs = ps.filter((p) => p.inlineData?.data)
    const txt = ps.filter((p) => p.text).map((p) => p.text).join(' ').trim()
    if (txt) notes.push(txt.slice(0, 500))
    if (!imgs.length) { notes.push(`第 ${i + 1} 次没出图：finishReason=${r.finish || '?'} ${JSON.stringify(r.feedback || '')}`); continue }
    const rasters = imgs.filter((p) => p.inlineData.mimeType !== 'image/svg+xml')
    if (a.layers && rasters.length !== a.layers) notes.push(`要了 ${a.layers} 层，模型给了 ${rasters.length} 层。`)
    let k = 0
    for (const p of imgs) {
      const mt = p.inlineData.mimeType
      const ext = { 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/svg+xml': '.svg' }[mt] || '.png'
      let name = a.name
      if (a.svg) name = mt === 'image/svg+xml' ? a.name : `${a.name}_preview`
      else if (a.layers || rasters.length > 1) name = `${a.name}_L${k++}`
      files.push(saveNext(a.outDir, name, ext, Buffer.from(p.inlineData.data, 'base64')))
    }
  }
  return { files, notes, costUsd: usageSeen ? Math.round(cost * 1e6) / 1e6 : undefined }
}

// ---------- Text (Gemini 4 等, streamGenerateContent SSE) ----------
// 不用全局 fetch：长推理可能几分钟才出第一个字，fetch 默认 300 秒没响应头/没数据就断。
// node:http(s) 自己定超时；NODE_USE_ENV_PROXY=1 时 Node 24 的 http(s) 也走代理。
function postSse(url, token, project, body, onChunk) {
  return new Promise((ok, bad) => {
    const u = new URL(url)
    const mod = u.protocol === 'http:' ? http : https
    const payload = Buffer.from(JSON.stringify(body))
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length, Accept: 'text/event-stream' }
    if (project) headers['x-goog-user-project'] = project
    let settled = false
    const done = (fn, v) => { if (!settled) { settled = true; clearInterval(watch); fn(v) } }
    const req = mod.request(u, { method: 'POST', headers, timeout: TEXT_TIMEOUT_MS }, (res) => {
      res.setEncoding('utf8')
      if (res.statusCode !== 200) {
        let t = ''
        res.on('data', (c) => { t += c })
        res.on('end', () => {
          let msg = t
          try { const j = JSON.parse(t); msg = (Array.isArray(j) ? j[0] : j)?.error?.message || t } catch {}
          done(bad, fail(`HTTP ${res.statusCode}: ${String(msg).slice(0, 1500)}`, { status: res.statusCode }))
        })
        return
      }
      let buf = ''
      res.on('data', (c) => {
        buf += c
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, '')
          buf = buf.slice(i + 1)
          if (!line.startsWith('data:')) continue
          try { onChunk(JSON.parse(line.slice(5).trim())) } catch {}
        }
      })
      res.on('end', () => done(ok, { aborted: false }))
      res.on('error', (e) => done(bad, fail(`读回复时断了：${e.message}`, { sent: true })))
    })
    // 取消：断开连接（已经发出去的请求谷歌多半照样算钱）
    const watch = setInterval(() => { if (cancelled()) { req.destroy(); done(ok, { aborted: true }) } }, 250)
    req.on('timeout', () => { req.destroy(); done(bad, fail(`${Math.round(TEXT_TIMEOUT_MS / 60000)} 分钟没收到数据，断开了（可调 VERTEX_TEXT_TIMEOUT_MS）`, { sent: true })) })
    req.on('error', (e) => done(bad, fail(`网络错误：${e.code || e.message}`, { network: true })))
    req.end(payload)
  })
}

// 一次性返回的 JSON，但可能等很久（长配音、整首歌）：不用 fetch（300 秒没响应头就断），超时同 VERTEX_TEXT_TIMEOUT_MS
function postJsonLong(url, token, project, body) {
  return new Promise((ok, bad) => {
    const u = new URL(url)
    const mod = u.protocol === 'http:' ? http : https
    const payload = Buffer.from(JSON.stringify(body))
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length }
    if (project) headers['x-goog-user-project'] = project
    let settled = false
    const done = (fn, v) => { if (!settled) { settled = true; clearInterval(watch); fn(v) } }
    const req = mod.request(u, { method: 'POST', headers, timeout: TEXT_TIMEOUT_MS }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const t = Buffer.concat(chunks).toString('utf8')
        let j = null
        try { j = JSON.parse(t) } catch {}
        if (res.statusCode !== 200) {
          const msg = (Array.isArray(j) ? j[0] : j)?.error?.message || t
          return done(bad, fail(`HTTP ${res.statusCode}: ${String(msg).slice(0, 1500)}`, { status: res.statusCode }))
        }
        if (!j) return done(bad, fail(`回复不是 JSON：${t.slice(0, 300)}`, { sent: true }))
        done(ok, { json: j, aborted: false })
      })
      res.on('error', (e) => done(bad, fail(`读回复时断了：${e.message}`, { sent: true })))
    })
    const watch = setInterval(() => { if (cancelled()) { req.destroy(); done(ok, { aborted: true }) } }, 250)
    req.on('timeout', () => { req.destroy(); done(bad, fail(`${Math.round(TEXT_TIMEOUT_MS / 60000)} 分钟没收完，断开了（可调 VERTEX_TEXT_TIMEOUT_MS）`, { sent: true })) })
    req.on('error', (e) => done(bad, fail(`网络错误：${e.code || e.message}`, { network: true })))
    req.end(payload)
  })
}

// ---------- 配音 / 配乐 ----------
function audioBody(a) {
  if (a.kind === 'music') {
    let text = a.prompt
    if (a.instrumental) text += '\n\nInstrumental only, no vocals.'
    if (a.lyrics) text += `\n\nLyrics:\n${a.lyrics}`
    // Lyria 3 必须 AUDIO + TEXT（只写 AUDIO 回 400），文字部分是歌词和曲子说明
    return { contents: [{ role: 'user', parts: [{ text }] }], generationConfig: { responseModalities: ['AUDIO', 'TEXT'] } }
  }
  const vc = (v) => ({ prebuiltVoiceConfig: { voiceName: v } })
  const speechConfig = {}
  let parts
  const names = Object.keys(a.speakers || {})
  if (a.lines.length) {
    parts = a.lines.map((l) => {
      const meta = { ...(l.speaker && names.length > 1 ? { speaker: l.speaker } : {}), ...(l.style ? { style: l.style } : {}) }
      // 说话人只放 speechMetadata，不在文字前加"名字:"（12-09 实测加了会把名字念出来）
      return { text: l.text, ...(Object.keys(meta).length ? { speechMetadata: meta } : {}) }
    })
    if (names.length > 1) speechConfig.multiSpeakerVoiceConfig = { speakerVoiceConfigs: names.map((n) => ({ speaker: n, voiceConfig: vc(a.speakers[n]) })) }
    else speechConfig.voiceConfig = vc(names.length ? a.speakers[names[0]] : a.voice)
  } else {
    parts = [{ text: a.prompt, ...(a.style ? { speechMetadata: { style: a.style } } : {}) }]
    speechConfig.voiceConfig = vc(a.voice)
  }
  if (a.languageCode) speechConfig.languageCode = a.languageCode
  return { contents: [{ role: 'user', parts }], generationConfig: { responseModalities: ['AUDIO'], speechConfig } }
}

function speechCost(model, u) {
  const p = speechRate(model)
  if (!p || !u) return null
  const audio = (u.candidatesTokensDetails || []).filter((d) => d.modality === 'AUDIO').reduce((x, d) => x + (d.tokenCount || 0), 0)
  const other = (u.candidatesTokenCount || 0) - audio
  return Math.round(((u.promptTokenCount || 0) + other) * p[0] + audio * p[1]) / 1e6
}

async function executeAudio(a, t0) {
  let token, project
  try { ({ token, project } = auth(a.acc)) } catch (e) { return { text: String(e.message), isError: true, data: { files: [] } } }
  if (cancelled()) return { text: '已取消：还没提交，没花钱。', isError: true, data: { files: [], cancelled: true, charged: false } }
  const { rec } = makeRec(a, project)
  const sec = () => Math.round((Date.now() - t0) / 1000)
  const tail = () => `[vertex] ${a.model}${a.kind === 'speech' ? `（${a.lines.length && Object.keys(a.speakers).length > 1 ? Object.entries(a.speakers).map(([n, v]) => `${n}=${v}`).join('、') : (Object.values(a.speakers || {})[0] || a.voice)}）` : ''}，${a.acc.label ? `账号 ${a.acc.label}，` : ''}项目 ${project}，${sec()} 秒`
  const url = textUrl(project, a.model, 'generateContent')
  const body = audioBody(a)
  const files = []
  const notes = []
  let cost = 0
  let audioTokens = 0
  for (let i = 0; i < a.n; i++) {
    if (cancelled()) break
    setProgressNote(`${a.kind === 'music' ? '配乐' : '配音'} ${i + 1}/${a.n}：${a.model} 生成中`)
    let r
    try {
      r = await submitWithRetry(a.model, () => postJsonLong(url, token, project, body))
    } catch (e) {
      const charged = !!e.sent
      if (!files.length) {
        ledger({ ...rec, estUsd: charged ? a.estUsd : 0, ok: false, charged, error: String(e.message).slice(0, 500), sec: sec() })
        return { text: `出错：${e.message}\n\n${tail()}`, isError: true, data: { files: [], charged, error: String(e.message).slice(0, 500), account: a.acc.label, project } }
      }
      notes.push(`第 ${i + 1} 次出错，后面的没再发：${String(e.message).slice(0, 300)}`)
      if (charged) cost += round3(a.estUsd / a.n)
      break
    }
    if (r.aborted) { notes.push('已取消：请求已发出，谷歌多半照样收钱（按报价记账）。'); cost += round3(a.estUsd / a.n); break }
    const j = r.json
    const c = j?.candidates?.[0]
    const ps = (c?.content?.parts || []).filter((p) => !p.thought)
    const auds = ps.filter((p) => p.inlineData?.data && String(p.inlineData.mimeType).startsWith('audio/'))
    const texts = ps.filter((p) => typeof p.text === 'string').map((p) => p.text.trim()).filter(Boolean)
    const u = j?.usageMetadata
    audioTokens += (u?.candidatesTokensDetails || []).filter((d) => d.modality === 'AUDIO').reduce((x, d) => x + (d.tokenCount || 0), 0)
    if (a.kind === 'speech') cost += speechCost(a.model, u) ?? round3(a.estUsd / a.n)
    else if (auds.length) cost += MUSIC_PRICE[a.model]
    if (!auds.length) { notes.push(`第 ${i + 1} 次没出音频：finishReason=${c?.finishReason || '?'} ${JSON.stringify(j?.promptFeedback || '')}${texts.length ? ` ${texts.join(' ').slice(0, 300)}` : ''}`); continue }
    for (const p of auds) {
      const mt = String(p.inlineData.mimeType)
      const ext = mt.includes('mpeg') || mt.includes('mp3') ? '.mp3' : mt.includes('wav') ? '.wav' : mt.includes('l16') || mt.includes('pcm') ? '.pcm' : '.bin'
      const f = saveNext(a.outDir, a.name, ext, Buffer.from(p.inlineData.data, 'base64'))
      files.push(f)
      // 配乐顺带回歌词和曲子说明，存成同名 .md
      if (a.kind === 'music' && texts.length) {
        const md = f.slice(0, -ext.length) + '.md'
        try { writeFileSync(md, `# 歌词\n\n${texts[0]}\n\n# 曲子说明\n\n${texts.slice(1).join('\n\n') || '（无）'}\n`, { flag: 'wx' }); files.push(md) } catch {}
      }
    }
  }
  cost = Math.round(cost * 1e6) / 1e6
  const ok = files.length > 0
  ledger({ ...rec, estUsd: cost, ok, charged: ok || cost > 0, files: files.map((f) => basename(f)), audioTokens, sec: sec() })
  const v = ledgerView()
  const audioSec = audioTokens ? Math.round(audioTokens / (a.kind === 'speech' ? 25 : 1)) : 0
  const parts = [ok ? `## 生成了 ${files.length} 个文件\n${files.join('\n')}` : '## 没有生成音频']
  if (notes.length) parts.push(`## 附言\n${notes.join('\n')}`)
  parts.push(`${tail()}；${a.kind === 'speech' ? `音频 ${audioTokens} token（约 ${audioSec} 秒），按 token 算` : `按次估`} $${cost}（报价上限 $${a.estUsd}），账本累计估算 $${v.spent()}${rec.tag ? `（${rec.tag} $${v.spent((x) => x.tag === rec.tag)}）` : ''}，以控制台结算页为准`)
  parts.push('文件只检查了存在，没听内容，用前自己听。')
  return { text: parts.join('\n\n'), isError: !ok, final: files.join('\n'), data: { files, estUsd: cost, audioTokens, account: a.acc.label, project, sec: sec() } }
}

function textCost(model, u) {
  const p = TEXT_PRICE[model]
  if (!p || !u) return null
  const inTok = u.promptTokenCount || 0
  const outTok = (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0)
  return Math.round((inTok * p[0] + outTok * p[1])) / 1e6
}

const textUrl = (project, model, method) =>
  `${API_BASE || 'https://aiplatform.googleapis.com'}/v1/projects/${project}/locations/global/publishers/google/models/${model}:${method}`

// 内容顺序：media（视频/音频/PDF）→ refs 图 → 文本文件 + prompt
function textContents(a) {
  const userText = a.filesText ? `${a.filesText}\n\n${a.prompt}` : a.prompt
  const parts = [
    ...a.media.map((m) => ({ inlineData: { mimeType: m.mime, data: b64(m.path) } })),
    ...a.refs.map((r) => ({ inlineData: { mimeType: mimeOf(r), data: b64(r) } })),
    { text: userText },
  ]
  const body = { contents: [{ role: 'user', parts }] }
  if (a.system) body.systemInstruction = { parts: [{ text: a.system }] }
  return body
}

// 免费：返回准确的输入 token 数
async function countText(a, token, project, body) {
  const r = await callJson(textUrl(project, a.model, 'countTokens'), token, project, { body })
  if (!Number.isInteger(r?.totalTokens)) throw new Error(`countTokens 没返回 totalTokens：${JSON.stringify(r).slice(0, 300)}`)
  return r
}

async function runText(a, token, project, base) {
  const generationConfig = { maxOutputTokens: a.maxOutputTokens }
  if (a.temperature !== undefined) generationConfig.temperature = a.temperature
  if (a.effort) generationConfig.thinkingConfig = { thinkingLevel: a.effort.toUpperCase() }
  const body = { ...base, generationConfig }
  // 429/503 是谷歌没收这次请求（不收钱），按退避重交；断网不重交
  return submitWithRetry(a.model, async () => {
    let text = ''
    let usage = null
    let finish = ''
    let feedback = null
    setProgressNote(`${a.model}${a.effort ? ` ${a.effort}` : ''} 思考中`)
    const r = await postSse(textUrl(project, a.model, 'streamGenerateContent?alt=sse'), token, project, body, (j) => {
      const c = j?.candidates?.[0]
      for (const p of c?.content?.parts || []) if (p.text && !p.thought) text += p.text
      if (c?.finishReason) finish = c.finishReason
      if (j?.usageMetadata) usage = j.usageMetadata
      if (j?.promptFeedback?.blockReason) feedback = j.promptFeedback
      if (text) setProgressNote(`${a.model} 已出 ${text.length} 字`)
    })
    return { text, usage, finish, feedback, aborted: r.aborted }
  })
}

// 文本任务入口：先免费数 token 拿准输入量 → 报价/拦超额 → 真发
async function executeTextTask(a, t0) {
  let token, project
  try { ({ token, project } = auth(a.acc)) } catch (e) { return { text: String(e.message), isError: true, data: { files: [] } } }
  const base = textContents(a)
  try {
    setProgressNote('数 token（免费）')
    const c = await submitWithRetry('countTokens', () => countText(a, token, project, base))
    a.inTokens = c.totalTokens
    a.inDetail = (c.promptTokensDetails || []).map((d) => `${d.modality} ${d.tokenCount}`).join('、')
    a.counted = true
  } catch (e) {
    return { text: `数 token 出错，没发、没花钱：${e.message}`, isError: true, data: { files: [], charged: false, account: a.acc.label, project } }
  }
  a.estUsd = estimate(a)
  a.stops = moneyStops(a)
  if (a.dryRun) return { text: quoteText(a), isError: false, data: { dryRun: true, estUsd: a.estUsd, inTokens: a.inTokens, account: a.acc.label, tagSpent: a.tagSpent, stops: a.stops, files: [] } }
  if (a.stops.length) return { text: `${a.stops.join('；')}，没发。确认要花再调高 maxUsd / budgetUsd，或调低 maxOutputTokens。`, isError: true, data: { files: [], refused: true, charged: false, estUsd: a.estUsd, inTokens: a.inTokens } }
  if (cancelled()) return { text: '已取消：还没提交，没花钱。', isError: true, data: { files: [], cancelled: true, charged: false } }
  const { rec } = makeRec(a, project)
  const tail = () => `[vertex] ${a.model}${a.effort ? ` ${a.effort}` : ''}，${a.acc.label ? `账号 ${a.acc.label}，` : ''}项目 ${project}，${Math.round((Date.now() - t0) / 1000)} 秒`
  return executeText(a, token, project, rec, tail, t0, base)
}

async function executeText(a, token, project, rec, tail, t0, base) {
  const sec = () => Math.round((Date.now() - t0) / 1000)
  let r
  try {
    r = await runText(a, token, project, base)
  } catch (e) {
    // 4xx/5xx 谷歌不收钱；网络中途断的可能已经计费，按估价记
    const charged = !!e.sent
    ledger({ ...rec, estUsd: charged ? a.estUsd : 0, ok: false, charged, error: String(e.message).slice(0, 500), sec: sec() })
    return { text: `出错：${e.message}\n\n${tail()}`, isError: true, data: { files: [], charged, error: String(e.message).slice(0, 500), account: a.acc.label, project } }
  }
  if (r.aborted) {
    ledger({ ...rec, estUsd: a.estUsd, ok: false, charged: true, note: 'cancelled after submit', sec: sec() })
    return { text: '已取消：请求已经发出，谷歌多半照样按实际生成量收钱（账本按估价上限记了）。', isError: true, data: { files: [], cancelled: true, charged: true, account: a.acc.label, project } }
  }
  const cost = textCost(a.model, r.usage) ?? a.estUsd
  const ok = !!r.text.trim()
  const files = ok ? [saveNext(a.outDir, a.name, '.md', Buffer.from(r.text, 'utf8'))] : []
  const u = r.usage || {}
  const tokens = { in: u.promptTokenCount || 0, out: u.candidatesTokenCount || 0, thoughts: u.thoughtsTokenCount || 0, cached: u.cachedContentTokenCount || 0 }
  ledger({ ...rec, estUsd: cost, ok, charged: true, files: files.map((f) => basename(f)), tokens, finish: r.finish, sec: sec() })
  const v = ledgerView()
  const head = ok ? r.text : `（没有回复正文：finishReason=${r.finish || '?'}${r.feedback ? ` ${JSON.stringify(r.feedback)}` : ''}）`
  const notes = []
  if (r.finish && r.finish !== 'STOP') notes.push(`finishReason=${r.finish}${r.finish === 'MAX_TOKENS' ? '（被 maxOutputTokens 截断，要更长就调高）' : ''}`)
  const foot = `${tail()}；token 输入 ${tokens.in}、输出 ${tokens.out}、推理 ${tokens.thoughts}，按单价算 $${cost}（报价上限 $${a.estUsd}），账本累计估算 $${v.spent()}${rec.tag ? `（${rec.tag} $${v.spent((x) => x.tag === rec.tag)}）` : ''}，以控制台结算页为准${files.length ? `\n回复已存：${files[0]}` : ''}`
  return {
    text: [head, ...notes, `---\n${foot}`].join('\n\n'),
    isError: !ok,
    final: r.text,
    data: { files, estUsd: cost, tokens, finish: r.finish, account: a.acc.label, project, sec: sec() },
  }
}

function pendingText() {
  const p = ledgerView().pending
  if (!p.length) return ''
  return `## 提交过但片没落到本机的任务（用 resumeOp 取回，不重复扣费）\n${p.map((r) => `- ${r.at?.slice(0, 16)} ${r.name || ''} $${r.estUsd ?? '?'}：${r.opName}`).join('\n')}`
}

function quoteText(a) {
  const v = ledgerView()
  let what
  if (a.kind === 'video') {
    what = `${a.model} ${a.resolution} ${a.durationSec} 秒 × ${a.n} 条，${a.audio ? '带音频' : '无音频'}`
    if (a.api === 'interactions') what += '（不含约 $0.002/张的输入图 token 费用）'
  } else if (a.kind === 'speech') {
    const p = speechRate(a.model)
    const who = a.lines.length && Object.keys(a.speakers).length ? Object.entries(a.speakers).map(([n, v]) => `${n}=${v}`).join('、') : a.voice
    what = `${a.model}（${who}），${a.chars} 字，输入约 ${a.inTokens} token × $${p[0]}/M + 音频上限 ${a.outTokens} token（约 ${Math.round(a.outTokens / 25)} 秒）× $${p[1]}/M，× ${a.n} 次，最多`
  } else if (a.kind === 'music') {
    what = `${a.model}${a.instrumental ? '（纯音乐）' : a.lyrics ? '（指定歌词）' : ''}，按次估 $${MUSIC_PRICE[a.model]} × ${a.n} 次（Vertex 官方价没查到，按 Gemini API 价估）`
  } else if (a.kind === 'text') {
    const p = TEXT_PRICE[a.model]
    const src = [a.fileCount && `${a.fileCount} 个文本文件`, a.media.length && `${a.media.length} 个媒体文件 ${a.mediaMB} MB`, a.refs.length && `${a.refs.length} 张图`].filter(Boolean).join('、')
    what = `${a.model}${a.effort ? ` effort=${a.effort}` : ''}，输入 ${a.inTokens} token（countTokens 准数，免费${a.inDetail ? `；${a.inDetail}` : ''}${src ? `；${src}` : ''}）× $${p[0]}/M + 输出上限 ${a.maxOutputTokens} token × $${p[1]}/M，最多`
  } else {
    const mode = [a.upscale && '放大', a.svg && 'SVG 分层', a.layers && `${a.layers} 层`, a.background === 'transparent' && '透明背景', a.mask && '蒙版局部重画', a.effort && `effort=${a.effort}`].filter(Boolean).join('、')
    what = `${a.model} ${a.imageSize}${mode ? `（${mode}）` : ''} × ${a.n} 次${IMAGE_TOKEN_PRICE[a.model] ? `，按 token 计费，含思考上限 ${IMAGE_THINK_ALLOW} token，实际按返回用量记账，最多` : ''}`
  }
  const lines = [`## 报价（dryRun，没发生成请求、没花钱${a.kind === 'text' ? '；只调了免费的 countTokens' : ''}）`, `${what}：$${a.estUsd}`]
  if (a.acc.auto) lines.push(accountLine(a.acc))
  lines.push(`账号 ${a.acc.label || 'gcloud 当前账号'}${a.acc.project ? `（项目 ${a.acc.project}，账本里这个号已花 $${v.spent((r) => r.project === a.acc.project)}）` : ''}；账本合计 $${v.spent()}`)
  if (a.tag) lines.push(`${a.tag} 已花 $${a.tagSpent}${a.budgetUsd ? `，预算 $${a.budgetUsd}` : ''}`)
  if (a.stops.length) lines.push(`**真发会被拦：${a.stops.join('；')}**`)
  return [lines.join('\n'), pendingText()].filter(Boolean).join('\n\n')
}

function makeRec(a, project) {
  const p = a.prev
  if (a.resumeOp) {
    const quoteUsd = p?.quoteUsd ?? p?.estUsd ?? null
    const n = p?.n || 1
    return {
      quoteUsd, n,
      rec: {
        kind: 'video', api: a.api, model: a.model, account: a.acc.label, project, cwd: a.cwd, outDir: a.outDir,
        name: a.name, n, quoteUsd, tag: p?.tag || '', durationSec: p?.durationSec, resolution: p?.resolution,
        audio: p?.audio ?? (a.api === 'interactions'), image: p?.image || '', resumed: true,
      },
    }
  }
  return {
    quoteUsd: a.estUsd, n: a.n,
    rec: {
      kind: a.kind, api: a.api, model: a.model, account: a.acc.label, project, cwd: a.cwd, outDir: a.outDir,
      name: a.name, n: a.n, quoteUsd: a.estUsd, tag: a.tag,
      ...(a.kind === 'video'
        ? { durationSec: a.durationSec, resolution: a.resolution, audio: a.audio, image: a.image ? basename(a.image) : '' }
        : a.kind === 'speech'
          ? { voice: a.voice, ...(a.lines.length ? { lines: a.lines.length, speakers: a.speakers } : {}), ...(a.style ? { style: a.style.slice(0, 200) } : {}), chars: a.chars }
          : a.kind === 'music'
            ? { instrumental: a.instrumental, ...(a.lyrics ? { lyrics: true } : {}) }
            : a.kind === 'text'
          ? { effort: a.effort, maxOutputTokens: a.maxOutputTokens, files: a.fileCount, media: a.media.map((m) => basename(m.path)), mediaMB: a.mediaMB, inTokensCounted: a.inTokens }
          : { imageSize: a.imageSize, ...(a.layers ? { layers: a.layers } : {}), ...(a.svg ? { svg: true } : {}), ...(a.upscale ? { upscale: true } : {}), ...(a.background ? { background: a.background } : {}), ...(a.mask ? { mask: basename(a.mask) } : {}), ...(a.image ? { image: basename(a.image) } : {}), ...(a.effort ? { effort: a.effort } : {}) }),
    },
  }
}

async function runOmniBatch(a, token, project, baseRec, tail, t0) {
  const singleQuote = round3(a.estUsd / a.n)
  const files = []
  const opNames = []
  const notes = []
  let estSum = 0

  for (let i = 0; i < a.n; i++) {
    if (cancelled()) {
      const msg = files.length
        ? `已取消等待（前 ${files.length} 条已保存；剩余未提交不扣费）。`
        : '已取消：还没提交，没花钱。'
      return {
        text: `${msg}\n${files.join('\n')}${opNames.length ? `\n任务号：\n${opNames.join('\n')}` : ''}`,
        isError: true,
        data: { files, estUsd: estSum, opNames, opName: opNames.at(-1) || '', cancelled: true, charged: files.length > 0, account: a.acc.label, project },
      }
    }
    if (a.n > 1) setProgressNote(`Omni 第 ${i + 1}/${a.n} 条提交中`)
    let opName = ''
    const singleRec = { ...baseRec, n: 1, quoteUsd: singleQuote }
    try {
      const sub = await submitOmni(a, token, project)
      opName = sub.opName
      opNames.push(opName)
      ledger({ ...singleRec, estUsd: singleQuote, phase: 'submitted', ok: false, charged: true, opName })
      const r = await pollOmni(a, token, project, opName, sub.interactionId, POLL_MS)
      if (r.cancelled) {
        ledger({ ...singleRec, estUsd: singleQuote, ok: false, charged: true, note: 'cancelled after submit', opName })
        const partial = files.length ? `\n已保存前面 ${files.length} 条：\n${files.join('\n')}` : ''
        return {
          text: `已取消等待。当前第 ${i + 1} 条已提交，多半照样扣费；可用 resumeOp 取回：${opName}${partial}`,
          isError: true,
          data: { files, opName, opNames, cancelled: true, charged: true, account: a.acc.label, project },
        }
      }
      const ok = r.files.length > 0
      const est = ok ? singleQuote : 0
      estSum = round3(estSum + est)
      files.push(...r.files)
      if (r.notes?.length) notes.push(...r.notes)
      ledger({ ...singleRec, estUsd: est, ok, charged: ok, files: r.files.map((f) => basename(f)), opName, sec: Math.round((Date.now() - t0) / 1000) })
    } catch (e) {
      const charged = !!(e.opName && e.charged)
      const errOp = e.opName || opName
      ledger({ ...singleRec, estUsd: charged ? singleQuote : 0, ok: false, charged, error: String(e.message).slice(0, 500), ...(errOp ? { opName: errOp } : {}) })
      const partial = files.length ? `\n\n已保存前面 ${files.length} 条：\n${files.join('\n')}` : ''
      return {
        text: `出错：${e.message}${partial}\n\n${tail()}`,
        isError: true,
        data: { files, opName: errOp, opNames, charged, error: String(e.message).slice(0, 500), account: a.acc.label, project },
      }
    }
  }

  const ok = files.length > 0
  const v = ledgerView()
  const parts = [ok ? `## 生成了 ${files.length} 个文件\n${files.join('\n')}` : '## 没有生成文件']
  if (notes.length) parts.push(`## 附言\n${notes.join('\n')}`)
  parts.push(`${tail()}；本次估价 $${estSum}（另约 $${round3(0.002 * ((a.image ? 1 : 0) + (a.lastFrame ? 1 : 0) + a.refs.length))} 输入图费未计入），账本累计估算 $${v.spent()}${baseRec.tag ? `（${baseRec.tag} $${v.spent((x) => x.tag === baseRec.tag)}）` : ''}，以控制台结算页为准`)
  parts.push(`任务号：\n${opNames.join('\n')}`)
  parts.push('文件只检查了存在，没看内容，用前自己看。')
  return {
    text: parts.join('\n\n'),
    isError: !ok,
    final: files.join('\n'),
    data: { files, estUsd: estSum, opName: opNames[0] || '', opNames, account: a.acc.label, project, filtered: 0, sec: Math.round((Date.now() - t0) / 1000) },
  }
}

// 自动选号时：前面的号回 429（谷歌没收这次请求、没扣钱）就换下一个号整单重来
const isQuotaMiss = (r) => r.isError && /HTTP 429/.test(r.text || '') && !r.data?.charged && !r.data?.cancelled && !r.data?.refused && !(r.data?.files || []).length
async function execute(a) {
  const switched = []
  for (;;) {
    retryLimit = a.acc.auto && a.acc.fallbacks?.length ? FAILOVER_RETRIES : SUBMIT_RETRIES
    const r = await executeOnce(a)
    if (!(a.acc.auto && a.acc.fallbacks?.length && isQuotaMiss(r) && !cancelled())) {
      if (switched.length) {
        const msg = `（${switched.join('；')}）`
        r.text = `${r.text}\n\n${msg}`
        r.data = { ...r.data, switchedFrom: switched }
      }
      return r
    }
    const [next, ...rest] = a.acc.fallbacks
    switched.push(`${a.acc.label} 回 429，没扣钱，已换 ${next}`)
    setProgressNote(switched.at(-1))
    const accs = loadAccounts()
    a.acc = { ...a.acc, label: next, account: accs[next]?.account || '', project: accs[next]?.project || '', fallbacks: rest }
  }
}

async function executeOnce(a) {
  const t0 = Date.now()
  if (a.kind === 'text') return executeTextTask(a, t0)
  if (a.dryRun) return { text: quoteText(a), isError: false, data: { dryRun: true, estUsd: a.estUsd, account: a.acc.label, tagSpent: a.tagSpent, stops: a.stops, files: [] } }
  if (AUDIO_KINDS.includes(a.kind)) return executeAudio(a, t0)
  let token, project
  try { ({ token, project } = auth(a.acc)) } catch (e) { return { text: String(e.message), isError: true, data: { files: [] } } }
  if (cancelled() && !a.resumeOp) return { text: '已取消：还没提交，没花钱。', isError: true, data: { files: [], cancelled: true, charged: false } }

  const { quoteUsd, n, rec } = makeRec(a, project)
  const tail = () => `[vertex] ${a.model}，${a.acc.label ? `账号 ${a.acc.label}，` : ''}项目 ${project}，${Math.round((Date.now() - t0) / 1000)} 秒`

  // 新建 Omni（Interactions API）批量（含 n>=1）走逐条独立记账
  if (a.api === 'interactions' && !a.resumeOp) {
    return runOmniBatch(a, token, project, rec, tail, t0)
  }

  let opName = a.resumeOp || ''
  try {
    let r
    if (a.kind === 'video') {
      if (a.api === 'interactions') {
        r = await pollOmni(a, token, project, opName, a.interactionId, 0)
      } else {
        if (!opName) {
          opName = await submitVeo(a, token, project)
          ledger({ ...rec, estUsd: quoteUsd, phase: 'submitted', ok: false, charged: true, opName })
        }
        r = await pollVeo(a, token, project, a.opLocation || LOCATION, opName, a.resumeOp ? 0 : POLL_MS)
      }
    } else {
      r = await runImage(a, token, project)
    }
    if (r.cancelled) {
      ledger({ ...rec, estUsd: quoteUsd, ok: false, charged: true, note: 'cancelled after submit', opName })
      return { text: `已取消等待。任务已经提交，多半照样扣费；片可以用 resumeOp 取回：${opName}`, isError: true, data: { files: [], opName, cancelled: true, charged: true, account: a.acc.label, project } }
    }
    const ok = r.files.length > 0
    const est = r.costUsd != null ? r.costUsd : quoteUsd == null ? null : round3(quoteUsd * (r.files.length / n))
    ledger({ ...rec, estUsd: est, ok, charged: ok || !!r.costUsd, ...(r.costUsd != null ? { billedByTokens: true } : {}), files: r.files.map((f) => basename(f)), filtered: r.filtered, ...(opName ? { opName } : {}), sec: Math.round((Date.now() - t0) / 1000) })
    const parts = []
    parts.push(ok ? `## ${a.resumeOp ? '取回' : '生成'}了 ${r.files.length} 个文件\n${r.files.join('\n')}` : '## 没有生成文件')
    if (r.filtered) parts.push(`被安全过滤 ${r.filtered} 条：${JSON.stringify(r.reasons)}`)
    if (r.notes?.length) parts.push(`## 附言\n${r.notes.join('\n')}`)
    const v = ledgerView()
    parts.push(`${tail()}；${a.resumeOp ? '取回不另扣费，当初估价' : r.costUsd != null ? `本次按返回的 token 用量算（含思考）` : '本次估价'} $${est ?? '?'}${r.costUsd != null ? `（报价上限 $${quoteUsd}）` : ''}，账本累计估算 $${v.spent()}${rec.tag ? `（${rec.tag} $${v.spent((x) => x.tag === rec.tag)}）` : ''}，以控制台结算页为准`)
    if (opName) parts.push(`任务号：${opName}`)
    parts.push('文件只检查了存在，没看内容，用前自己看。')
    return { text: parts.join('\n\n'), isError: !ok, final: r.files.join('\n'), data: { files: r.files, estUsd: est, opName, account: a.acc.label, project, filtered: r.filtered || 0, sec: Math.round((Date.now() - t0) / 1000) } }
  } catch (e) {
    const charged = !!(e.opName && e.charged)
    ledger({ ...rec, estUsd: charged ? quoteUsd : 0, ok: false, charged, error: String(e.message).slice(0, 500), ...(opName ? { opName } : {}) })
    return { text: `出错：${e.message}\n\n${tail()}`, isError: true, data: { files: [], opName, charged, error: String(e.message).slice(0, 500), account: a.acc.label, project } }
  }
}

const accountLabels = Object.keys(loadAccounts())
const config = {
  name: 'vertex-mcp',
  prefix: 'vertex',
  version: '0.10.0',
  jobsRoot,
  maxConcurrent,
  cancelGraceMs: 45_000,
  instructions: `Google Vertex AI (billed to your own Google Cloud project): video defaults to Gemini Omni 1.2 Flash (${OMNI_MODEL}, 3-15s, ~$0.07/s @720p with native audio; pass model="veo-3.1-fast-generate-001" etc. to use Veo 3.1), images default to Nano Banana 3 (gemini-nano-banana-3), voice-over (kind=speech) uses Gemini 3.8 Flash TTS, music (kind=music) uses Lyria 3, text (kind=text, can analyze video/audio/PDF via media) defaults to Gemini 4 Carbon, or Gemini 4 Neon xhigh when media is given. With accounts.json, account=auto uses the first listed account with budget left and switches to the next on a 429 (nothing charged); without it, the current gcloud account and project are used. Costs money: each call is priced first and refused above maxUsd (default $2); dryRun=true only quotes. Video takes 1-3 min and long text can take many minutes: vertex_start then vertex_wait. Submitted jobs record their opName to ledger.jsonl and can be fetched for free via resumeOp.`,
  description: [
    `Generate a video (kind=video) or images (kind=image: default gemini-nano-banana-3, ~$0.034/image at 1K plus thinking tokens, up to 8K; NB3 extras: background=transparent for RGBA cutouts, layers=2-6 for full-canvas PNG layers, svg=true for layered SVG, upscale=true to enlarge \`image\` to 2K/4K/8K, image+mask for masked repaint, effort minimal/medium/high) on Google Vertex AI, billed to your Google Cloud project.`,
    `Default video model is ${OMNI_MODEL} (3-15s, or 3-10s with lastFrame; 360p ~$0.023/s, 720p ~$0.070/s, 1080p ~$0.104/s, 4k ~$0.209/s; up to 10 refs; always generates audio — mute in post if silent needed).`,
    `To switch back to Veo 3.1, pass model="veo-3.1-fast-generate-001" ($0.08/s 720p silent, $0.10/s with audio), "veo-3.1-generate-001" ($0.20/$0.40/s), or "veo-3.1-lite-generate-001" ($0.03/$0.05/s); Veo allows 4/6/8s and up to 3 refs.`,
    `kind=text asks a Gemini text model (${Object.entries(TEXT_PRICE).map(([m, p]) => `${m} $${p[0]}/$${p[1]} per 1M in/out`).join('; ')}; default ${DEFAULT_TEXT_MODEL}; with media default ${DEFAULT_MEDIA_MODEL} effort ${DEFAULT_MEDIA_EFFORT}). Video/audio/PDF go in media (video ~100 tokens/s with sound, audio ~25 tokens/s). Put text files to read in files (inlined in order, 4 MB total), images in refs; the quote is the exact input from the free countTokens + maxOutputTokens (default ${DEFAULT_TEXT_MAX_OUT}), the ledger records the real token usage; the reply is returned and saved as .md.`,
    `kind=speech is voice-over with Gemini TTS (default ${DEFAULT_SPEECH_MODEL}, also gemini-3.8-flash-lite-tts; ~$0.0023 per 10 s of audio until 2026-12-31, doubled from 2027-01-01): put the exact words in prompt (+ voice, style), or a dialogue of up to 2 speakers in lines (+ speakers voice map); saves a 24 kHz mono WAV.`,
    `kind=music is music with Lyria 3 (default ${DEFAULT_MUSIC_MODEL}: always ~30 s, ~$0.04; lyria-3-pro-preview: a full song, length set in the prompt, ~$0.08): describe genre, mood, instruments, bpm in prompt; instrumental=true for no vocals or lyrics to sing given words; saves a 44.1 kHz stereo MP3 plus a .md with the lyrics and the model's description.`,
    `dryRun=true quotes without calling Vertex (use vertex_run). resumeOp accepts both Veo operations and Omni interactions paths to fetch paid results without recharging. Every call is logged to vertex-mcp/ledger.jsonl.`,
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['video', 'image', 'text', 'speech', 'music'] },
      voice: { type: 'string', description: `speech: one of 30 prebuilt voices (default ${DEFAULT_VOICE}): ${VOICES.join(', ')}.` },
      style: { type: 'string', description: 'speech: how to say it, e.g. "low, calm, slightly mysterious narrator". Inline tags like <laugh>, <sigh>, <short pause> can go in the text.' },
      languageCode: { type: 'string', description: 'speech: optional, e.g. zh-CN; auto-detected otherwise.' },
      lines: { type: 'array', items: { type: 'object', properties: { speaker: { type: 'string' }, text: { type: 'string' }, style: { type: 'string' } }, required: ['text'] }, description: 'speech: dialogue instead of prompt, up to 2 distinct speakers; each line can have its own style.' },
      speakers: { type: 'object', additionalProperties: { type: 'string' }, description: 'speech: voice per speaker name used in lines, e.g. {"小林":"Leda","阿青":"Orus"} (defaults Kore, Puck).' },
      instrumental: { type: 'boolean', description: 'music: no vocals.' },
      lyrics: { type: 'string', description: 'music: lyrics to sing (section tags like [Verse] [Chorus] allowed); otherwise the model writes lyrics in the prompt language.' },
      prompt: { type: 'string', description: 'What to generate (not needed with resumeOp). For first-frame video: motion, camera, expression, ambience only.' },
      cwd: { type: 'string', description: 'Base for relative paths. Defaults to the project root.' },
      model: { type: 'string', description: `video: ${Object.keys(VIDEO_MODELS).join(' / ')} (default ${DEFAULT_VIDEO_MODEL}); image: ${Object.keys(IMAGE_PRICE).join(' / ')} (default ${DEFAULT_IMAGE_MODEL}); text: ${Object.keys(TEXT_PRICE).join(' / ')} (default ${DEFAULT_TEXT_MODEL}).` },
      system: { type: 'string', description: 'text: system instruction.' },
      files: { type: 'array', items: { type: 'string' }, description: 'text: text files to include before the prompt (relative to cwd), 4 MB total.' },
      media: { type: 'array', items: { type: 'string' }, description: `text: video / audio / PDF (or images) to analyze, sent inline (${Math.round(MAX_MEDIA_BYTES / 1024 / 1024)} MB total tested). With media, model defaults to ${DEFAULT_MEDIA_MODEL} and effort to ${DEFAULT_MEDIA_EFFORT}.` },
      effort: { type: 'string', enum: [...new Set([...IMAGE_EFFORTS, ...TEXT_EFFORTS])], description: `text: ${TEXT_EFFORTS.join('/')}, thinking level; omit for the model default (with media and no model given: ${DEFAULT_MEDIA_EFFORT}). image (${NB3} only): ${IMAGE_EFFORTS.join('/')}, default medium; high recommended for layers.` },
      background: { type: 'string', enum: ['auto', 'opaque', 'transparent'], description: `image (${NB3}): transparent = RGBA PNG with real alpha (stickers, cutouts).` },
      layers: { type: 'integer', minimum: 2, maximum: 6, description: `image (${NB3}): split the picture into this many full-canvas PNG layers in z-order (layer 0 = opaque background, the rest RGBA). Describe what goes on each layer in prompt. Saved as <name>_L0 … _L<n-1>.` },
      svg: { type: 'boolean', description: `image (${NB3}): layered vector output (SVG_LAYERING): saves <name>.svg plus a <name>_preview PNG. imageSize 1K/2K.` },
      upscale: { type: 'boolean', description: `image (${NB3}): upscale \`image\` to imageSize 2K/4K/8K (default 2K) keeping layout; no prompt allowed.` },
      mask: { type: 'string', description: `image (${NB3}): PNG mask the same size as \`image\`; white = area to repaint as prompt says.` },
      maxOutputTokens: { type: 'integer', minimum: 256, description: `text: cap on answer + thinking tokens, default ${DEFAULT_TEXT_MAX_OUT}; also sets the quote.` },
      temperature: { type: 'number', description: 'text: optional.' },
      image: { type: 'string', description: 'video: first frame (png/jpg/webp). image: base image to edit (with mask) or to upscale.' },
      lastFrame: { type: 'string', description: 'video: last frame; needs image (Omni supports 3-10s with lastFrame).' },
      refs: { type: 'array', items: { type: 'string' }, description: 'Reference images. text: up to 10. video: up to 10 for Omni, up to 3 for Veo; cannot combine with image. image: up to 6.' },
      durationSec: { type: 'integer', minimum: 3, maximum: 15, description: `Video length in seconds (default ${DEFAULT_DURATION}). Omni accepts 3-15 (3-10 with lastFrame); Veo accepts 4, 6, or 8.` },
      resolution: { type: 'string', enum: OMNI_RESOLUTIONS, description: 'video: default 720p. Omni supports 360p/720p/1080p/4k; Veo supports 720p/1080p/4k.' },
      audio: { type: 'boolean', description: 'video: Veo defaults to false; Omni always outputs audio (passing false is rejected — mute in post).' },
      aspectRatio: { type: 'string', description: 'Default 16:9 (Omni: 16:9 or 9:16).' },
      imageSize: { type: 'string', enum: IMAGE_SIZES, description: 'image, default 1K. 8K only on gemini-nano-banana-3 (~$0.34/image; 1K ~$0.034, 2K ~$0.05, 4K ~$0.11).' },
      negativePrompt: { type: 'string', description: 'Veo only; rejected by Omni (put negative instructions directly inside prompt).' },
      seed: { type: 'integer' },
      n: { type: 'integer', minimum: 1, maximum: 4, description: 'How many, default 1 (Omni runs sequentially as n separate interactions).' },
      outDir: { type: 'string', description: 'Where to save (relative to cwd). Default tmp/vertex-videos, tmp/vertex-images or tmp/vertex-text.' },
      name: { type: 'string', description: 'File name prefix.' },
      maxUsd: { type: 'number', description: 'Refuse if the estimate is above this. Default 2.' },
      tag: { type: 'string', description: 'Budget bucket recorded in the ledger, e.g. ep01.' },
      budgetUsd: { type: 'number', description: 'Refuse if what the ledger already shows for `tag` plus this call exceeds it. Needs tag.' },
      dryRun: { type: 'boolean', description: 'Only quote: no request is sent, nothing is charged.' },
      resumeOp: { type: 'string', description: 'video: full operation or interaction resource name from ledger.jsonl (`projects/.../operations/...` or `projects/.../locations/global/interactions/...`).' },
      account: { type: 'string', description: `Which Google account pays, by label in accounts.json (${accountLabels.join(' / ') || 'none configured'}), or "auto" = first account in accounts.json order whose creditUsd still has room by the ledger estimate (accounts marked "auto": false are never picked automatically), switching to the next auto account on 429 (nothing charged). Naming an account pins it. Default ${process.env.VERTEX_DEFAULT_ACCOUNT || 'auto'}.` },
    },
    required: ['kind'],
  },
  title: (a) => (a.resumeOp ? `video 取回 ${String(a.resumeOp).split('/').pop()}` : `${a.kind} ${a.name}: ${a.prompt || (a.lines || []).map((l) => l.text).join(' / ') || (a.upscale ? '放大' : '')}`),
  prepare,
  execute,
}

if (IS_CLI) {
  let out
  try {
    const raw = process.argv[3] && process.argv[3] !== '-' ? process.argv[3] : readFileSync(0, 'utf8')
    const p = prepare(JSON.parse(raw))
    if (p.error) out = { ok: false, text: p.error, refused: true, files: [] }
    else { const r = await execute(p.args); out = { ok: !r.isError, text: r.text, ...r.data } }
  } catch (e) { out = { ok: false, text: `出错：${e?.message || e}`, files: [] } }
  process.stdout.write(`${JSON.stringify(out)}\n`)
  process.exit(out.ok ? 0 : 1)
} else {
  runBridge(config)
}
