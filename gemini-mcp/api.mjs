// agy 的第二个号：key 号。gemini 三件套照 codex 多账号的思路，agy 分两个号：
//   sub  走 Antigravity 订阅（agy 已登录的账号），不额外花钱
//   key  同一个 agy，带 --settings '{"modelProvider":"gemini"}' 和 GEMINI_API_KEY 跑，
//        请求直接发到 Gemini API，花 key 所在结算账号的钱
// 这个文件管 key 号要的东西：读 key、判断 sub 号是不是"用不了"、按 agy 报的用量记账、月预算。
// 防误花钱：auto 默认不会自动切到 key 号，要设 AGY_KEY_AUTO=1 才开；显式传 account=key 照常可用。
//
// key 从哪来（不写进代码、不进 git、不打日志）：
//   1. 环境变量 GEMINI_BRIDGE_API_KEY，或 GEMINI_API_KEY
//   2. 文件 GEMINI_API_KEY_FILE（默认 ~/.config/ai-team/gemini-api-key，chmod 600）
//
// 自查：node gemini-mcp/api.mjs --check   （列 key 能调的模型、本月已花多少；不花钱）

import { readFileSync, appendFileSync, statSync } from 'node:fs'
import { dirname, join, basename } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import http from 'node:http'
import https from 'node:https'

const HERE = dirname(fileURLToPath(import.meta.url))
export const KEY_FILE = process.env.GEMINI_API_KEY_FILE || join(homedir(), '.config/ai-team/gemini-api-key')
export const LEDGER = process.env.AGY_KEY_LEDGER || join(HERE, 'key-ledger.jsonl')
const num = (v, d) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d)
// 本月（本机时区）key 号合计上限（账本估算）；到了就不再派给 key 号。按自己的预算用 AGY_KEY_MONTH_BUDGET_USD 调
export const MONTH_BUDGET_USD = num(process.env.AGY_KEY_MONTH_BUDGET_USD, 5)
// auto 在 sub 号用不了时是否自动换 key 号重跑（会花钱），默认关
export const KEY_AUTO = /^(1|true|yes|on)$/i.test(String(process.env.AGY_KEY_AUTO || '').trim())
// agy 用 key 跑时的设置（只这一次，settings.json 不变）。agy 1.5.28 实测认 "gemini"。
export const KEY_SETTINGS = { modelProvider: 'gemini' }
const API_BASE = (process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '')

// 美元 / 100 万 token，[输入, 输出(含思考)]。抄自 vertex-mcp（Vertex global 标准价，2026-12-09）；
// Gemini API 按同价估，没单独核实。
export const TEXT_PRICE = {
  'gemini-4-carbon': [4.0, 20.0],
  'gemini-4-argon': [4.0, 20.0],
  'gemini-4-neon': [3.0, 15.0],
  'gemini-4-hydrogen': [1.5, 7.5],
  'gemini-3.8-flash': [1.5, 7.5],
}

/** key 和来源；没有 key 时 key 是 ''。 */
export function keyStatus(env = process.env) {
  for (const name of ['GEMINI_BRIDGE_API_KEY', 'GEMINI_API_KEY']) {
    const v = (env[name] || '').trim()
    if (v) return { key: v, source: `环境变量 ${name}` }
  }
  try {
    const v = readFileSync(KEY_FILE, 'utf8').trim()
    if (v) return { key: v, source: `文件 ${KEY_FILE}` }
  } catch {}
  return { key: '', source: '' }
}

/** 给 key 号用的环境：带上 GEMINI_API_KEY；去掉 GOOGLE_API_KEY（两个都有时 agy 用后者）。 */
export function keyEnv(env = process.env) {
  const { key } = keyStatus(env)
  const out = { ...env, GEMINI_API_KEY: key }
  delete out.GOOGLE_API_KEY
  delete out.GEMINI_BRIDGE_API_KEY
  return out
}

/** agy 的模型 id（gemini-4-carbon-high）去掉档位后缀，得到计价用的模型名。 */
export function baseModelOf(model) {
  const m = /^(gemini-.+?)(?:-(?:minimal|low|medium|high|xhigh|max))?$/.exec(String(model || ''))
  return m ? m[1] : String(model || '')
}

/**
 * agy 这次是不是"这个号用不了"（额度用完、限流、没登录、key 无效），是就返回原因，否则 ''。
 * 只看出错的运行；正常答完的回复里出现"429"之类不算。
 */
const DOWN_RE = /exhausted your quota|out of quota|quota (?:exhausted|exceeded)|quota limit reached|usage limit reached|resource.?exhausted|rate.?limit|\b429\b|too many requests|limit of concurrent requests|authentication (?:required|failed)|not signed in|unauthenticated|sign in once|credits? (?:exhausted|depleted|insufficient)|out of ai credits|api key not valid|api_key_invalid/i
export function agyDownReason(r, { failed = true, extra = [] } = {}) {
  if (!failed || !r) return ''
  const texts = [r.result?.error, r.stderr, ...(r.toolErrors || []).map((t) => t.message), ...extra]
  if (r.result && r.result.status !== 'SUCCESS') texts.push(r.result.response)
  for (const t of texts) {
    const s = String(t || '')
    if (!DOWN_RE.test(s)) continue
    const line = s.split('\n').find((l) => DOWN_RE.test(l)) || s
    return line.trim().slice(0, 200)
  }
  return ''
}

// ---------- 账本 ----------
const monthOf = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
export function ledgerRows() {
  try { return readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) } catch { return [] }
}
export function monthSpent(month = monthOf()) {
  return Math.round(ledgerRows().filter((r) => monthOf(new Date(r.at)) === month).reduce((s, r) => s + (Number(r.usd) || 0), 0) * 1000) / 1000
}
/** 本月还能不能派给 key 号：'' 表示能，否则是原因。 */
export function keyBlocked() {
  if (!keyStatus().key) return `没有 Gemini API key（设 GEMINI_API_KEY，或存进 ${KEY_FILE}）`
  const spent = monthSpent()
  if (spent >= MONTH_BUDGET_USD) return `本月 key 号已花约 $${spent}，到了月预算 $${MONTH_BUDGET_USD}（AGY_KEY_MONTH_BUDGET_USD 可调）`
  return ''
}

/**
 * key 号跑完一次记一行账。agy 报的 usage：input / output / thinking / cache_read tokens。
 * 12-10 真调：total = input + output，output 85 里含了 thinking 83，所以思考不另加。
 * 缓存读按全价算（略偏高）。出图的图片 token 不在 agy 的 usage 里，没算进去。
 */
export function recordKeyRun({ bridge, model, usage, ok, sec, job = '', note = '' }) {
  const base = baseModelOf(model)
  const p = TEXT_PRICE[base]
  const inTok = (usage?.input_tokens || 0) + (usage?.cache_read_tokens || 0)
  const outTok = Math.max(usage?.output_tokens || 0, usage?.thinking_tokens || 0)
  const usd = p ? Math.round((inTok * p[0] + outTok * p[1]) / 1e6 * 1e6) / 1e6 : null
  try {
    appendFileSync(LEDGER, `${JSON.stringify({ at: new Date().toISOString(), bridge, model, ok, usd, tokensIn: inTok, tokensOut: outTok, sec, ...(usage ? {} : { usageMissing: true }), ...(p ? {} : { unpriced: true }), ...(job ? { job } : {}), ...(note ? { note } : {}) })}\n`)
  } catch {}
  return usd
}

// ---------- 自查：node api.mjs --check ----------
function get(path, key) {
  return new Promise((ok, bad) => {
    const u = new URL(`${API_BASE}/${path}`)
    const mod = u.protocol === 'http:' ? http : https
    const req = mod.request(u, { method: 'GET', headers: { 'x-goog-api-key': key }, timeout: 60_000 }, (res) => {
      let buf = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { buf += c })
      res.on('end', () => {
        let j = null
        try { j = JSON.parse(buf) } catch {}
        if (res.statusCode !== 200) return bad(new Error(`HTTP ${res.statusCode}: ${(j?.error?.message || buf).slice(0, 500)}`))
        ok(j)
      })
    })
    req.on('timeout', () => req.destroy(new Error('超时')))
    req.on('error', (e) => bad(new Error(`网络错误：${e.code || e.message}`)))
    req.end()
  })
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes('--check')) {
  // Node 只在启动时读 NODE_USE_ENV_PROXY：没设就带上代理变量重启自己一次（GEMINI_API_CHECK_CHILD 防循环）
  if (!process.env.NODE_USE_ENV_PROXY && !process.env.GEMINI_API_CHECK_CHILD) {
    const { applyProxyDefaults } = await import('../mcp-jobs/proxy.mjs')
    applyProxyDefaults()
    process.env.GEMINI_API_CHECK_CHILD = '1'
    const r = spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit', env: process.env })
    process.exit(r.status ?? 1)
  }
  const { key, source } = keyStatus()
  if (!key) { console.log(`没有 key。设环境变量 GEMINI_API_KEY，或存进 ${KEY_FILE}`); process.exit(1) }
  try { if (source.startsWith('文件') && (statSync(KEY_FILE).mode & 0o077)) console.log(`提醒：${KEY_FILE} 别人也能读，建议 chmod 600`) } catch {}
  console.log(`key：${source}，尾号 …${key.slice(-4)}`)
  console.log(`key 号本月已花约 $${monthSpent()}（月预算 $${MONTH_BUDGET_USD}）；账本 ${LEDGER}`)
  try {
    const names = []
    let page = ''
    do {
      const j = await get(`models?pageSize=1000${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`, key)
      for (const m of j.models || []) names.push(m.name.replace(/^models\//, ''))
      page = j.nextPageToken || ''
    } while (page)
    console.log('gemini 三件套会用到的模型：')
    for (const w of Object.keys(TEXT_PRICE)) console.log(`  ${names.includes(w) ? '有  ' : '没有'} ${w}`)
  } catch (e) {
    console.log(`列模型失败：${e.message}`)
    process.exit(1)
  }
}
