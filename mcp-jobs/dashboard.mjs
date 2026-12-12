#!/usr/bin/env node
/**
 * AI 任务看板：本地网页，给应用右侧的浏览器面板看（只读）。
 *
 *   node dashboard.mjs [--jobs-dir tmp/ai-jobs] [--port 7311]
 *
 * 每个任务一张卡：单号、谁在做、任务内容一句话、状态和用时。页面每 3 秒自己刷新。
 */
import { createServer } from 'node:http'
import { readdirSync, readFileSync, statSync, openSync, readSync, closeSync } from 'node:fs'
import { join, resolve, basename } from 'node:path'

const argv = process.argv.slice(2)
const opt = (f, d) => { const i = argv.indexOf(f); return i < 0 ? d : argv[i + 1] }
const jobsDir = resolve(opt('--jobs-dir', 'tmp/ai-jobs'))
const port = Number(opt('--port', process.env.PORT || 7311))
const RECENT_DONE = 8

import { readJson, one, who, ticket, summary, modelOf } from './job-cards.mjs'
import { listJobIds } from './job-roots.mjs'

/** 正在跑的任务：最近一步的一句话（只取 DSH 自带的中文说明、或模型刚说的话） */
function lastStep(dir) {
  const log = join(dir, 'stdout.log')
  let size = 0
  try { size = statSync(log).size } catch { return '' }
  const n = Math.min(size, 96 * 1024)
  const fd = openSync(log, 'r'); const b = Buffer.alloc(n); readSync(fd, b, 0, n, size - n); closeSync(fd)
  const lines = b.toString('utf8').split('\n').reverse()
  for (const l of lines) {
    let o; try { o = JSON.parse(l) } catch { continue }
    if (o.type === 'tool_call' && o.input?.description) return o.input.description
    if (o.type === 'text' && o.text) return one(o.text)
    if (o.type === 'item.completed' && o.item?.type === 'agent_message') return one(o.item.text)
    if (o.type === 'item.completed' && o.item?.type === 'file_change') return `改文件 ${(o.item.changes || []).map((c) => basename(c.path)).join('、')}`
    if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
      for (const b of [...o.message.content].reverse()) {
        if (b?.type === 'tool_use') {
          const inp = b.input || {}
          const what = inp.command || inp.file_path || inp.pattern || inp.path || ''
          return one(`${b.name}${what ? ` ${what}` : ''}`)
        }
        if (b?.type === 'text' && b.text) return one(b.text)
      }
    }
  }
  return ''
}

function jobs() {
  let ids = []
  ids = listJobIds(jobsDir)
  const out = []
  for (const id of ids) {
    const dir = join(jobsDir, id)
    const st = readJson(join(dir, 'status.json'))
    if (!st) continue
    const args = readJson(join(dir, 'job.json'))?.args || {}
    const text = args.task || st.title || ''
    const tk = ticket(text, st.idempotencyKey)
    const running = st.state === 'running' || st.state === 'queued'
    out.push({
      id, state: st.state, who: who(st.bridge || id.split('-')[0], args), model: modelOf(dir, st.bridge || id.split('-')[0], args, st),
      ticket: tk, summary: summary(text, tk),
      startedAt: st.startedAt || st.createdAt, endedAt: st.endedAt || null,
      lastActivityAt: st.progress?.lastActivityAt || null,
      step: running ? (lastStep(dir).slice(0, 80)) : '',
      error: st.error ? one(st.error).slice(0, 120) : '',
    })
  }
  out.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
  const live = out.filter((j) => j.state === 'running' || j.state === 'queued')
  const done = out.filter((j) => !(j.state === 'running' || j.state === 'queued')).slice(0, RECENT_DONE)
  return { live, done, now: new Date().toISOString() }
}

const PAGE = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>AI 任务看板</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
:root{--bg:#faf7f2;--card:#fff;--ink:#2b2622;--mute:#8a8178;--line:#ece5dc;--run:#d9822b;--ok:#3f8f5a;--bad:#c0473a}
@media (prefers-color-scheme:dark){:root{--bg:#1d1b19;--card:#272421;--ink:#eee7de;--mute:#9a9087;--line:#3a3530}}
*{box-sizing:border-box}body{margin:0;padding:16px;background:var(--bg);color:var(--ink);font:14px/1.5 -apple-system,"PingFang SC",sans-serif}
h2{font-size:13px;color:var(--mute);font-weight:600;margin:18px 0 8px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:8px}
.top{display:flex;align-items:baseline;gap:8px}
.tk{font-weight:700;font-size:16px}.who{font-size:12px;color:var(--mute);border:1px solid var(--line);border-radius:6px;padding:0 6px}
.st{margin-left:auto;font-size:12px;font-weight:600}.running .st,.queued .st{color:var(--run)}.done .st{color:var(--ok)}.bad .st{color:var(--bad)}
.sum{margin-top:2px}.meta{font-size:12px;color:var(--mute);margin-top:4px}
.step{font-size:12px;color:var(--mute);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--run);margin-right:4px;animation:p 1.4s infinite}
@keyframes p{50%{opacity:.25}}.stale{color:var(--bad)}.empty{color:var(--mute);padding:8px 2px}
.done .card,.card.done{opacity:.85}
</style></head><body>
<h2>进行中</h2><div id="live"></div><h2>最近结束</h2><div id="done"></div>
<script>
const ST={running:'进行中',queued:'排队中',done:'完成',failed:'失败',cancelled:'已取消',timeout:'超时',lost:'失联'}
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))
const dur=ms=>{const m=Math.max(0,Math.round(ms/60000));return m<60?m+' 分钟':Math.floor(m/60)+' 小时 '+(m%60)+' 分'}
const hm=t=>new Date(t).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})
function card(j,now){
  const live=j.state==='running'||j.state==='queued'
  const cls=live?j.state:(j.state==='done'?'done':'bad')
  const quiet=live&&j.lastActivityAt?now-Date.parse(j.lastActivityAt):0
  let meta=live?hm(j.startedAt)+' 开始，已 '+dur(now-Date.parse(j.startedAt))
    +(quiet>5*60000?' · <span class="stale">'+dur(quiet)+'没动静</span>':'')
    :hm(j.startedAt)+' → '+(j.endedAt?hm(j.endedAt):'?')+'，用时 '+dur(Date.parse(j.endedAt||j.startedAt)-Date.parse(j.startedAt))
  return '<div class="card '+cls+'"><div class="top"><span class="tk">'+esc(j.ticket||'（无单号）')+'</span><span class="who">'+esc(j.who)+' · '+esc(j.model)+'</span>'
    +'<span class="st">'+(live?'<span class="dot"></span>':'')+(ST[j.state]||j.state)+'</span></div>'
    +'<div class="sum">任务内容：'+esc(j.summary)+'</div>'
    +(j.step?'<div class="step">刚才：'+esc(j.step)+'</div>':'')
    +(j.error?'<div class="step stale">'+esc(j.error)+'</div>':'')
    +'<div class="meta">'+meta+'</div></div>'
}
async function tick(){
  try{const d=await (await fetch('/api/jobs')).json();const now=Date.parse(d.now)
    document.getElementById('live').innerHTML=d.live.map(j=>card(j,now)).join('')||'<div class="empty">现在没有在跑的任务</div>'
    document.getElementById('done').innerHTML=d.done.map(j=>card(j,now)).join('')||'<div class="empty">还没有</div>'
  }catch(e){document.getElementById('live').innerHTML='<div class="empty">看板服务没连上</div>'}
}
tick();setInterval(tick,3000)
</script></body></html>`

createServer((req, res) => {
  if (req.url.startsWith('/api/jobs')) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(JSON.stringify(jobs()))
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  res.end(PAGE)
}).listen(port, '127.0.0.1', () => console.log(`AI 任务看板：http://localhost:${port}（读 ${jobsDir}）`))
