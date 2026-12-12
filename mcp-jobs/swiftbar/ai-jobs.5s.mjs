#!/usr/local/bin/node
// <xbar.title>AI 任务</xbar.title>
// <xbar.desc>菜单栏看各桥后台任务；任务结束弹系统通知。只读。</xbar.desc>
// <swiftbar.hideRunInTerminal>true</swiftbar.hideRunInTerminal>
// <swiftbar.hideLastUpdated>false</swiftbar.hideLastUpdated>
// <swiftbar.hideDisablePlugin>true</swiftbar.hideDisablePlugin>
// <swiftbar.hideSwiftBar>false</swiftbar.hideSwiftBar>
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { readJson, who, ticket, summary, modelOf } from '../job-cards.mjs'
import { findRoots, listJobIds, bridgeOf, projectOf } from '../job-roots.mjs'

const RECENT_DONE = 6
const QUIET_WARN_MS = 10 * 60000
const WATCH = fileURLToPath(new URL('../watch.mjs', import.meta.url))
const BOARD_OPEN = fileURLToPath(new URL('../board/open.mjs', import.meta.url))
const SEEN = join(homedir(), 'Library/Caches/ai-jobs-bar/seen.json')

const ST = { running: '进行中', queued: '排队中', done: '完成', failed: '失败', cancelled: '已取消', timeout: '超时', lost: '失联' }
const isLive = (s) => s === 'running' || s === 'queued'
const mins = (ms) => { const m = Math.max(0, Math.round(ms / 60000)); return m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分` }
const hm = (t) => { const d = new Date(t); return Number.isNaN(d.getTime()) ? '?' : d.toTimeString().slice(0, 5) }
// SwiftBar 用 | 分隔参数，正文里的 | 换掉
const safe = (s) => String(s ?? '').replace(/\|/g, '｜')

// ---- 找所有项目的任务目录（job-roots.mjs：桥的登记 + Claude 用过的项目里有 tmp/ai-jobs 的 + 环境变量）
const roots = findRoots()

const cards = []
for (const root of roots) {
let ids = []
ids = listJobIds(root)
for (const id of ids) {
  const dir = join(root, id)
  const st = readJson(join(dir, 'status.json'))
  if (!st) continue
  const args = readJson(join(dir, 'job.json'))?.args || {}
  const text = args.task || args.prompt || st.title || ''
  const tk = ticket(text, st.idempotencyKey)
  cards.push({
    id, dir, state: st.state, who: who(st.bridge || bridgeOf(id), args), model: modelOf(dir, st.bridge || bridgeOf(id), args, st), ticket: tk || '（无单号）', summary: summary(text, tk),
    startedAt: st.startedAt || st.createdAt, endedAt: st.endedAt, lastActivityAt: st.progress?.lastActivityAt,
    root, project: projectOf(root),
  })
}
}
const multiProject = new Set(cards.map((c) => c.root)).size > 1
cards.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
const live = cards.filter((c) => isLive(c.state))
const done = cards.filter((c) => !isLive(c.state)).slice(0, RECENT_DONE)
const now = Date.now()
const quiet = (c) => (c.lastActivityAt ? now - Date.parse(c.lastActivityAt) : 0)

// ---- 结束通知：和上次看到的状态比，从"在跑"变成别的就弹一条
let seen = null
try { seen = JSON.parse(readFileSync(SEEN, 'utf8')) } catch {}
if (seen) {
  for (const c of cards) {
    if (isLive(seen[c.id]) && !isLive(c.state)) {
      const title = `${c.ticket} ${ST[c.state] || c.state}`
      const body = `${c.who} ${c.model}：${c.summary}`
      try {
        execFileSync('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"', '-e', 'end run', title, body])
      } catch {}
    }
  }
}
try { mkdirSync(join(SEEN, '..'), { recursive: true }); writeFileSync(SEEN, JSON.stringify(Object.fromEntries(cards.map((c) => [c.id, c.state])))) } catch {}

// ---- 菜单栏标题
const stuck = live.some((c) => quiet(c) > QUIET_WARN_MS)
if (live.length) console.log(`${live.length}${stuck ? ' ⚠' : ''} | sfimage=pawprint.fill${stuck ? ' color=#d9822b' : ''}`)
else console.log(' | sfimage=pawprint')
console.log('---')

const row = (c) => {
  const running = isLive(c.state)
  const color = running ? '#d9822b' : c.state === 'done' ? '#3f8f5a' : '#c0473a'
  const when = running
    ? `${hm(c.startedAt)} 开始，已 ${mins(now - Date.parse(c.startedAt))}${quiet(c) > QUIET_WARN_MS ? `，${mins(quiet(c))}没动静` : ''}`
    : `${hm(c.startedAt)} → ${hm(c.endedAt)}，用时 ${mins(Date.parse(c.endedAt || c.startedAt) - Date.parse(c.startedAt))}`
  // 点卡片标题：在跑的开终端看运行过程（watch.mjs），已结束的在访达里打开任务目录
  const click = running
    ? `bash=${process.execPath} param1="${WATCH}" param2=--jobs-dir param3="${c.root}" param4=${c.id} terminal=true`
    : `bash=/usr/bin/open param1="${c.dir}" terminal=false`
  console.log(`${multiProject ? `[${safe(c.project)}] ` : ''}${safe(c.ticket)} · ${c.who} · ${safe(c.model)} · ${ST[c.state] || c.state}${running ? '  （点开看过程）' : ''} | color=${color} ${click}`)
  console.log(`任务内容：${safe(c.summary)} | size=12`)
  console.log(`${when} | size=11 color=#8a8178`)
}

console.log(`打开任务看板（全部任务和每一步） | bash=${process.execPath} param1="${BOARD_OPEN}" terminal=false`)
console.log('---')
console.log('进行中 | size=11 color=#8a8178')
if (!live.length) console.log('现在没有在跑的任务 | color=#8a8178')
live.forEach((c, i) => { if (i) console.log('---'); row(c) })
console.log('---')
console.log('最近结束 | size=11 color=#8a8178')
if (!done.length) console.log('还没有 | color=#8a8178')
done.forEach((c, i) => { if (i) console.log('---'); row(c) })
console.log('---')
console.log('打开任务目录')
for (const r of [...roots].sort()) console.log(`--${safe(projectOf(r))} | bash=/usr/bin/open param1="${r}" terminal=false`)
