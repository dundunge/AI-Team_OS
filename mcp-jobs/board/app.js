/* AI 任务看板前端。数据来自 server.mjs：/api/jobs（全部任务）、/api/job（单个任务的步骤，按字节偏移增量取）。 */
'use strict'

const $ = (id) => document.getElementById(id)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const LIVE = new Set(['running', 'queued'])
const ST = { running: '进行中', queued: '排队中', done: '完成', failed: '失败', cancelled: '已取消', timeout: '超时', lost: '失联' }
const QUIET_WARN_MS = 10 * 60000
const GROUP_PAGE = 30
const STEP_CLAMP = 8

// ---- 图标（线条风格，同 t3code 用的 lucide 一类）
const svg = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`
const ICON = {
  spin: svg('<path d="M21 12a9 9 0 1 1-6.219-8.56"/>'),
  ok: svg('<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>'),
  bad: svg('<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6M9 9l6 6"/>'),
  stop: svg('<circle cx="12" cy="12" r="10"/><path d="M9 9h6v6H9z"/>'),
  clock: svg('<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>'),
  chev: svg('<path d="m6 9 6 6 6-6"/>'),
  tool: svg('<path d="m4 17 6-6-6-6M12 19h8"/>'),
  think: svg('<path d="M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z"/><path d="M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z"/>'),
  file: svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>'),
  fail: svg('<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6M9 9l6 6"/>'),
  warn: svg('<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4M12 17h.01"/>'),
  turn: svg('<path d="M5 12h14M12 5l7 7-7 7"/>'),
  end: svg('<path d="M20 6 9 17l-5-5"/>'),
  misc: svg('<circle cx="12" cy="12" r="1"/>'),
  say: svg('<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>'),
  log: svg('<path d="M4 6h16M4 12h16M4 18h10"/>'),
}
const statusIcon = (state) => {
  if (LIVE.has(state)) return `<span class="si run">${state === 'queued' ? ICON.clock : ICON.spin}</span>`
  if (state === 'done') return `<span class="si ok">${ICON.ok}</span>`
  if (state === 'cancelled') return `<span class="si mute">${ICON.stop}</span>`
  return `<span class="si bad">${ICON.bad}</span>`
}
const stateClass = (s) => (LIVE.has(s) ? 'run' : s === 'done' ? 'ok' : s === 'cancelled' ? '' : 'bad')

// ---- 时间
const dur = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} 秒`
  const m = Math.round(s / 60)
  return m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`
}
const ago = (t) => {
  const d = Date.parse(t)
  if (!d) return ''
  const s = (Date.now() - d) / 1000
  if (s < 60) return '刚才'
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`
  const day = new Date(d)
  const today = new Date()
  if (day.toDateString() === today.toDateString()) return day.toTimeString().slice(0, 5)
  if (s < 86400 * 300) return `${day.getMonth() + 1}-${String(day.getDate()).padStart(2, '0')}`
  return day.toISOString().slice(0, 10)
}
const hm = (t) => { const d = new Date(t); return Number.isNaN(d.getTime()) ? '?' : d.toTimeString().slice(0, 5) }

// ---- 极简 markdown（先转义再排版，不放行任何 HTML）
function md(src) {
  const lines = String(src ?? '').replace(/\r/g, '').split('\n')
  const out = []
  let i = 0
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
  while (i < lines.length) {
    const l = lines[i]
    const fence = l.match(/^\s*```/)
    if (fence) {
      const buf = []
      i++
      while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++])
      i++
      out.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`)
      continue
    }
    const h = l.match(/^(#{1,4})\s+(.*)$/)
    if (h) { out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); i++; continue }
    if (/^\s*\|.*\|\s*$/.test(l) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const cells = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()))
      const head = cells(l)
      i += 2
      const rows = []
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]))
      out.push(`<table><thead><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table>`)
      continue
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(l)) {
      const ordered = /^\s*\d+[.)]/.test(l)
      const items = []
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) {
        let item = lines[i++].replace(/^\s*([-*+]|\d+[.)])\s+/, '')
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) item += ` ${lines[i++].trim()}`
        items.push(`<li>${inline(item)}</li>`)
      }
      out.push(ordered ? `<ol>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`)
      continue
    }
    if (/^>\s?/.test(l)) {
      const buf = []
      while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ''))
      out.push(`<blockquote>${inline(buf.join(' '))}</blockquote>`)
      continue
    }
    if (!l.trim()) { i++; continue }
    const buf = [l]
    i++
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|\s*```|\s*([-*+]|\d+[.)])\s|>)/.test(lines[i])) buf.push(lines[i++])
    out.push(`<p>${buf.map(inline).join('<br>')}</p>`)
  }
  return `<div class="md">${out.join('')}</div>`
}

// ---- 状态
const S = {
  jobs: [], listText: '', filter: 'all', query: '',
  closed: new Set(JSON.parse(safeGet('board.closed') || '[]')), shown: {},
  sel: null, // { root, id }
  detail: null, // { job, offset, ended, lastBlock }
  detailBusy: false,
}
function safeGet(k) { try { return localStorage.getItem(k) } catch { return null } }
function safeSet(k, v) { try { localStorage.setItem(k, v) } catch {} }
const keyOf = (j) => `${j.root}\n${j.id}`

// ---- 路由：#root=…&id=…
function readHash() {
  const h = new URLSearchParams(location.hash.slice(1))
  const root = h.get('root'), id = h.get('id')
  return root && id ? { root, id } : null
}
function select(j, push = true) {
  S.sel = j ? { root: j.root, id: j.id } : null
  if (push) {
    const h = j ? `#${new URLSearchParams({ root: j.root, id: j.id })}` : '#'
    if (location.hash !== h) history.pushState(null, '', h || '#')
  }
  $('app').classList.toggle('detail', !!j)
  renderList()
  openDetail()
}
window.addEventListener('popstate', () => { S.sel = readHash(); $('app').classList.toggle('detail', !!S.sel); renderList(); openDetail() })
$('back').onclick = () => select(null)

// ---- 侧栏
function matches(j) {
  if (S.filter === 'live' && !LIVE.has(j.state)) return false
  if (S.filter === 'bad' && (LIVE.has(j.state) || j.state === 'done' || j.state === 'cancelled')) return false
  if (!S.query) return true
  const hay = `${j.title} ${j.ticket} ${j.who} ${j.model} ${j.project} ${j.id} ${j.bridge}`.toLowerCase()
  return S.query.toLowerCase().split(/\s+/).every((w) => hay.includes(w))
}

function renderList() {
  const live = S.jobs.filter((j) => LIVE.has(j.state)).length
  $('liveCount').hidden = !live
  $('liveCount').textContent = `${live} 个在跑`
  document.title = live ? `(${live}) AI 任务看板` : 'AI 任务看板'
  const groups = new Map()
  for (const j of S.jobs) {
    if (!matches(j)) continue
    const g = groups.get(j.root) || { root: j.root, project: j.project, jobs: [], live: 0 }
    g.jobs.push(j)
    if (LIVE.has(j.state)) g.live++
    groups.set(j.root, g)
  }
  // 同名项目（不同目录）加上目录提示
  const names = {}
  for (const g of groups.values()) names[g.project] = (names[g.project] || 0) + 1
  const selKey = S.sel ? `${S.sel.root}\n${S.sel.id}` : ''
  const html = []
  for (const g of groups.values()) { // S.jobs 已按开始时间倒序，组的顺序就是最近活动的顺序
    const closed = S.closed.has(g.root) && !S.query && S.filter === 'all'
    const limit = S.shown[g.root] || GROUP_PAGE
    const label = names[g.project] > 1 ? `${g.project} · ${g.root.split('/').slice(-2, -1)[0] || ''}` : g.project
    html.push(`<div class="group${closed ? ' closed' : ''}" data-root="${esc(g.root)}">`
      + `<button class="group-head" title="${esc(g.root)}"><span class="chev">${ICON.chev}</span><span class="gname">${esc(label)}</span>`
      + `<span class="gcount">${g.live ? `${g.live} 在跑 · ` : ''}${g.jobs.length}</span></button><div class="rows">`)
    for (const j of g.jobs.slice(0, limit)) {
      const sel = keyOf(j) === selKey
      const sub = [j.ticket, j.who, j.model !== '默认' ? j.model : ''].filter(Boolean).join(' · ')
      html.push(`<button class="row${sel ? ' sel' : ''}" data-k="${esc(keyOf(j))}" title="${esc(j.title)}">${statusIcon(j.state)}`
        + `<span class="t">${esc(j.title)}</span><span class="ago">${esc(LIVE.has(j.state) ? dur(Date.now() - Date.parse(j.startedAt)) : ago(j.endedAt || j.startedAt))}</span>`
        + `<span class="w">${esc(sub)}</span></button>`)
    }
    if (g.jobs.length > limit) html.push(`<button class="more" data-more="${esc(g.root)}">再显示 ${Math.min(GROUP_PAGE, g.jobs.length - limit)} 个（还有 ${g.jobs.length - limit} 个）</button>`)
    html.push('</div></div>')
  }
  const list = $('list')
  const scroll = list.scrollTop
  list.innerHTML = html.join('') || `<div class="side-empty">${S.jobs.length ? '没有符合条件的任务' : '还没有任务'}</div>`
  list.scrollTop = scroll
  $('foot').textContent = `${new Set(S.jobs.map((j) => j.root)).size} 个任务目录 · 共 ${S.jobs.length} 个任务`
}

$('list').addEventListener('click', (e) => {
  const row = e.target.closest('.row')
  if (row) { const j = S.jobs.find((x) => keyOf(x) === row.dataset.k); if (j) select(j); return }
  const more = e.target.closest('.more')
  if (more) { S.shown[more.dataset.more] = (S.shown[more.dataset.more] || GROUP_PAGE) + GROUP_PAGE; renderList(); return }
  const head = e.target.closest('.group-head')
  if (head) {
    const root = head.parentElement.dataset.root
    S.closed.has(root) ? S.closed.delete(root) : S.closed.add(root)
    safeSet('board.closed', JSON.stringify([...S.closed]))
    renderList()
  }
})
$('filter').addEventListener('click', (e) => {
  const b = e.target.closest('button')
  if (!b) return
  S.filter = b.dataset.f
  for (const x of $('filter').children) x.classList.toggle('on', x === b)
  renderList()
})
$('search').addEventListener('input', (e) => { S.query = e.target.value.trim(); renderList() })

async function pollList() {
  try {
    const r = await fetch('/api/jobs', { cache: 'no-cache' })
    const text = await r.text()
    if (text !== S.listText) {
      S.listText = text
      S.jobs = JSON.parse(text).jobs
      renderList()
      if (S.detail) renderHeader(S.jobs.find((j) => j.root === S.detail.job.root && j.id === S.detail.job.id) || S.detail.job)
    } else renderList() // 刷新"x 分钟前"
  } catch {
    $('foot').textContent = '看板服务没连上，正在重试…'
  }
}

// ---- 详情
const tl = () => $('timeline')
const nearBottom = () => { const s = $('scroller'); return s.scrollHeight - s.scrollTop - s.clientHeight < 80 }
const toBottom = () => { const s = $('scroller'); s.scrollTop = s.scrollHeight }

function renderHeader(j) {
  $('topTitle').textContent = j.title
  $('topTitle').title = `${j.title}\n${j.id}`
  const live = LIVE.has(j.state)
  const time = live ? `已 ${dur(Date.now() - Date.parse(j.startedAt))}` : `${hm(j.startedAt)} → ${hm(j.endedAt)} · ${dur(Date.parse(j.endedAt || j.startedAt) - Date.parse(j.startedAt))}`
  $('topMeta').innerHTML = [
    j.ticket ? `<span class="pill">${esc(j.ticket)}</span>` : '',
    `<span class="pill">${esc(j.who)}${j.model && j.model !== '默认' ? ` · ${esc(j.model)}` : ''}</span>`,
    `<span class="pill">${esc(time)}</span>`,
    `<span class="pill state ${stateClass(j.state)}">${esc(ST[j.state] || j.state)}</span>`,
  ].join('')
  $('reveal').hidden = false
}

$('reveal').onclick = () => {
  if (!S.sel) return
  fetch(`/api/reveal?${new URLSearchParams(S.sel)}`, { method: 'POST', headers: { 'x-board': '1' } })
}

const WORK = new Set(['tool', 'think', 'fail', 'warn', 'file', 'misc', 'turn', 'end', 'log'])

function stepEl(s) {
  const d = document.createElement('div')
  d.className = `step ${s.kind}`
  d.innerHTML = `<span class="ic">${ICON[s.kind] || ICON.misc}</span><span class="tx"></span>`
  d.lastChild.textContent = s.text
  d.title = '点一下展开/收起'
  return d
}

function newWorkGroup() {
  const g = document.createElement('div')
  g.className = 'work solo'
  g.innerHTML = '<div class="work-head"><span class="n"></span><button class="link"></button></div><div class="steps"></div>'
  g._n = 0
  g._expanded = false
  return g
}
function updateWorkHead(g) {
  const n = g._n
  g.classList.toggle('solo', n < 2)
  g.classList.toggle('clamped', n > STEP_CLAMP && !g._expanded)
  g.querySelector('.n').textContent = `${n} 步`
  const b = g.querySelector('.link')
  b.hidden = n <= STEP_CLAMP
  b.textContent = g._expanded ? '收起' : `展开前面 ${n - STEP_CLAMP} 步`
}

function appendSteps(list) {
  const D = S.detail
  for (const s of list) {
    // agy 一小段一小段流出来的话：和上一块同一个 part 就接在后面
    if (s.part && D.lastBlock?._part === s.part) {
      D.lastBlock._text += s.text
      if (D.lastBlock.classList.contains('say')) D.lastBlock.innerHTML = md(D.lastBlock._text)
      else D.lastBlock.querySelector('.step:last-child .tx').textContent = D.lastBlock._text
      continue
    }
    if (WORK.has(s.kind)) {
      if (!D.lastBlock || !D.lastBlock.classList.contains('work')) { D.lastBlock = newWorkGroup(); D.stepsAnchor.before(D.lastBlock) }
      D.lastBlock.querySelector('.steps').append(stepEl(s))
      D.lastBlock._n++
      D.lastBlock._part = s.part
      D.lastBlock._text = s.text
      updateWorkHead(D.lastBlock)
    } else {
      const d = document.createElement('div')
      d.className = 'say'
      d.innerHTML = md(s.text)
      d._part = s.part
      d._text = s.text
      D.stepsAnchor.before(d)
      D.lastBlock = d
    }
  }
}

tl().addEventListener('click', (e) => {
  const step = e.target.closest('.step')
  if (step && !window.getSelection()?.toString()) { step.classList.toggle('open'); return }
  const lk = e.target.closest('.work-head .link')
  if (lk) { const g = lk.closest('.work'); g._expanded = !g._expanded; updateWorkHead(g); return }
  const more = e.target.closest('[data-unclamp]')
  if (more) { const u = tl().querySelector('.user'); const on = u.classList.toggle('clamp'); more.textContent = on ? '展开全部' : '收起' }
})

function renderWorking(j) {
  const D = S.detail
  if (!D) return
  const live = LIVE.has(j.state)
  D.working.hidden = !live
  if (!live) return
  const quiet = j.lastActivityAt ? Date.now() - Date.parse(j.lastActivityAt) : 0
  if (j.bridge === 'grok' && !D.lastBlock && D.offset > 0 && !D.grokNote) {
    D.grokNote = document.createElement('div')
    D.grokNote.className = 'notice'
    D.grokNote.textContent = 'grok 这次用的是一次性 json 输出，跑完前看不到中间步骤。'
    D.stepsAnchor.before(D.grokNote)
  }
  D.working.classList.toggle('stale', quiet > QUIET_WARN_MS)
  D.working.innerHTML = `<span class="dot"></span><span>${j.state === 'queued' ? '排队中' : '正在工作'} · 已 ${esc(dur(Date.now() - Date.parse(j.startedAt)))}`
    + `${quiet > 30000 ? ` · ${esc(dur(quiet))}没动静` : ''}${j.note ? ` · ${esc(j.note)}` : ''}</span>`
}

function renderFinal(d) {
  const D = S.detail
  const j = d.job
  // 模型最后说的话一般就是结果正文，结果框里已经有了，就不再单独显示
  const last = D.lastBlock
  const norm = (s) => String(s || '').replace(/\s+/g, '')
  if (last?.classList.contains('say') && d.final?.text && norm(d.final.text).includes(norm(last._text).slice(0, 300))) last.remove()
  if (!D.lastBlock && d.hasLog) {
    const n = document.createElement('div')
    n.className = 'notice'
    n.textContent = '日志里没有认得出的逐步过程（比如 grok 用一次性 json 输出时只有结尾一大块），结果见下面。'
    D.stepsAnchor.before(n)
  }
  const box = document.createElement('div')
  const bad = j.state !== 'done' || d.final?.isError
  box.className = `result${bad ? ' bad' : ''}`
  const head = `<div class="result-head">${statusIcon(j.state)}${esc(ST[j.state] || j.state)}${j.endedAt ? ` · ${esc(hm(j.endedAt))} 结束` : ''}</div>`
  let body = ''
  if (j.error) body += `<div class="result-body"><strong>${esc(j.error)}</strong></div>`
  if (d.final?.text) body += `<div class="result-body">${md(d.final.text)}</div>`
  if (!d.final?.text && !j.error) body += '<div class="result-body" style="color:var(--muted-foreground)">没有结果文本</div>'
  const q = (p) => `/file?${new URLSearchParams({ root: j.root, id: j.id, path: p })}`
  const media = (d.media || []).map((m) => {
    const name = esc(m.path.split('/').pop())
    if (m.kind === 'image') return `<a href="${q(m.path)}" target="_blank" title="${esc(m.path)}"><img loading="lazy" src="${q(m.path)}" alt="${name}"><figcaption>${name}</figcaption></a>`
    if (m.kind === 'video') return `<figure title="${esc(m.path)}"><video controls preload="metadata" src="${q(m.path)}"></video><figcaption>${name}</figcaption></figure>`
    if (m.kind === 'audio') return `<figure title="${esc(m.path)}"><audio controls preload="none" src="${q(m.path)}"></audio><figcaption>${name}</figcaption></figure>`
    return `<a href="${q(m.path)}" download title="${esc(m.path)}"><figcaption>⬇ ${name}</figcaption></a>`
  }).join('')
  box.innerHTML = head + body + (media ? `<div class="media">${media}</div>` : '')
  if (d.logTail) {
    const det = document.createElement('details')
    det.innerHTML = '<summary class="result-head" style="cursor:pointer;border-bottom:0">错误输出（stderr / worker.log 末尾）</summary><pre class="log"></pre>'
    det.querySelector('pre').textContent = d.logTail
    box.append(det)
  }
  D.stepsAnchor.after(box)
}

async function openDetail() {
  const sel = S.sel
  S.detail = null
  if (!sel) {
    $('topTitle').textContent = '选一个任务'
    $('topMeta').innerHTML = ''
    $('reveal').hidden = true
    tl().innerHTML = '<div class="placeholder">左边选一个任务，这里显示它的每一步。在跑的任务会自动跟到最新一步。</div>'
    return
  }
  tl().innerHTML = '<div class="placeholder">读取中…</div>'
  let d
  try {
    const r = await fetch(`/api/job?${new URLSearchParams({ ...sel, from: 0 })}`)
    if (!r.ok) throw new Error(r.status === 404 ? '找不到这个任务（可能被删了）' : `HTTP ${r.status}`)
    d = await r.json()
  } catch (e) {
    if (S.sel === sel) tl().innerHTML = `<div class="placeholder">${esc(e.message)}</div>`
    return
  }
  if (S.sel !== sel) return
  tl().innerHTML = ''
  const D = S.detail = { job: d.job, offset: d.offset, ended: false, lastBlock: null }
  renderHeader(d.job)
  if (d.prompt) {
    const u = document.createElement('div')
    u.className = 'user'
    u.textContent = d.prompt
    tl().append(u)
    if (d.prompt.split('\n').length > 10 || d.prompt.length > 700) {
      u.classList.add('clamp')
      const t = document.createElement('div')
      t.className = 'user-tools'
      t.innerHTML = '<button class="link" data-unclamp>展开全部</button>'
      tl().append(t)
    }
  }
  if (d.params?.length) {
    const p = document.createElement('div')
    p.className = 'params'
    for (const [k, v] of d.params) {
      const s = document.createElement('span')
      s.className = 'param'
      s.title = `${k}: ${v}`
      s.innerHTML = `<b>${esc(k)}</b>`
      s.append(v.split('\n').join('，'))
      p.append(s)
    }
    tl().append(p)
  }
  if (d.skippedBytes) {
    const n = document.createElement('div')
    n.className = 'notice'
    n.textContent = `日志太长，前面 ${Math.round(d.skippedBytes / 1048576)} MB 没显示，从中间开始。`
    tl().append(n)
  }
  D.stepsAnchor = document.createElement('div')
  tl().append(D.stepsAnchor)
  D.working = document.createElement('div')
  D.working.className = 'working'
  tl().append(D.working)
  appendSteps(d.steps)
  if (!d.hasLog && !d.steps.length) {
    const n = document.createElement('div')
    n.className = 'notice'
    n.textContent = `${d.job.who} 这个桥不输出逐步过程，只有状态说明${d.job.note ? `：${d.job.note}` : ''}。跑完后结果显示在下面。`
    D.stepsAnchor.before(n)
  }
  renderWorking(d.job)
  if (d.final !== undefined) { D.ended = true; renderFinal(d) }
  toBottom()
}

async function pollDetail() {
  const D = S.detail
  if (!D || D.ended || S.detailBusy) return
  S.detailBusy = true
  try {
    const sel = S.sel
    const r = await fetch(`/api/job?${new URLSearchParams({ ...sel, from: D.offset })}`)
    if (!r.ok || S.detail !== D) return
    const d = await r.json()
    if (S.detail !== D) return
    const stick = nearBottom()
    D.offset = d.offset
    D.job = d.job
    appendSteps(d.steps)
    renderWorking(d.job)
    renderHeader(d.job)
    if (d.final !== undefined) { D.ended = true; renderFinal(d) }
    if (stick) toBottom()
  } catch {} finally { S.detailBusy = false }
}

// ---- 启动
S.sel = readHash()
$('app').classList.toggle('detail', !!S.sel)
pollList().then(() => { if (S.sel) openDetail() })
setInterval(() => { if (!document.hidden) pollList() }, 2500)
setInterval(() => { if (!document.hidden) pollDetail() }, 1000)
