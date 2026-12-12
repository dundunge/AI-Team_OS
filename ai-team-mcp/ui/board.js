/* AI Team 协同看板 — front-end (inlined into board-app.html by build-board.mjs, after mcp-ext-apps-sdk.js). */
(() => {
  'use strict'

  const SDK = window.__MCP_EXT_APPS__ || {}
  // Opened as a page from the local web board (`http://127.0.0.1:7312/`): talk to its same-origin /api/ai-team/*
  // endpoints instead of an MCP host. Inside the Antigravity side pane (and the vm tests) this stays false.
  const isHttpMode = typeof fetch === 'function' && /^https?:$/i.test(window.location?.protocol || '')
  const HTTP_TOOLS = { ai_team_app_poll: '/api/ai-team/poll', ai_team_app_cancel: '/api/ai-team/cancel' }
  const postJson = async (path, body) => {
    const r = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ai-team-board': '1' }, body: JSON.stringify(body || {}) })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    return r.json()
  }
  const httpTransport = {
    async callServerTool({ name, arguments: args }) {
      if (!HTTP_TOOLS[name]) throw new Error(`unknown tool: ${name}`)
      const body = await postJson(HTTP_TOOLS[name], args)
      return { structuredContent: body.structuredContent ?? body, isError: Boolean(body.isError) }
    },
  }
  const app = isHttpMode ? httpTransport : SDK.App ? new SDK.App({ name: 'AI Team', version: '2.0.0' }, {}) : null
  const OPEN_HINT = isHttpMode ? '点击在访达中定位' : '点击在侧边栏打开'
  const POLL_MS = 2500
  const MORE_MS = 80 // server said `hasMore`: fetch the next step batch soon, until caught up
  const MAX_STEPS = 400

  // Fixed account colors: quota card, job-card chip and detail header all use the same one.
  const ACCOUNT_COLORS = {
    'Claude 1': '#f59e0b',
    'Claude 2': '#06b6d4',
    'Claude 3': '#a855f7',
    'Codex 1': '#10b981',
    'Codex 2': '#14b8a6',
    'Grok 4.7': '#f43f5e',
    'DSH V4.1': '#38bdf8',
  }
  const FALLBACK_COLORS = ['#eab308', '#ec4899', '#84cc16', '#6366f1', '#f97316', '#22d3ee']
  const SEAT_LABEL = { claude: 'CLAUDE', codex: 'CODEX', astra: 'ASTRA', grok: 'GROK', dsh: 'DSH' }
  const MODE_LABEL = { 'workspace-write': ['读写', ''], 'read-only': ['只读', 'ro'], worktree: ['分支', 'wt'] }
  const STATE_LABEL = {
    queued: '⏳ 排队', running: '⚡ 运行中', done: '✓ 完成', failed: '✕ 失败', cancelled: '已取消', lost: '✕ 丢失',
  }
  const ACTIVE = new Set(['queued', 'running'])
  const STEP_FILTERS = [['all', '全部'], ['talk', '💬 发言/思考'], ['tool', '🛠️ 工具调用'], ['fail', '❌ 异常']]
  const TOOL_ICONS = { Bash: '⌨️', Shell: '⌨️', Read: '📖', Edit: '✏️', MultiEdit: '✏️', Write: '📝', Grep: '🔍', Glob: '🗂️', WebFetch: '🌐', WebSearch: '🌐', Task: '🤖', Agent: '🤖', TodoWrite: '☑️', NotebookEdit: '📓' }

  const S = {
    connected: false,
    pollError: false,
    inFlight: false,
    pending: false,
    gen: 0,
    filter: 'all',
    project: '',
    account: '',
    accounts: null,
    projects: [],
    totalCount: 0,
    jobs: [],
    selectedJobId: '',
    selectedRoot: '',
    detail: null,
    steps: [],
    stepSeq: 0,
    stepOffset: 0,
    tab: 'overview',
    stepFilter: 'all',
    prompts: {},          // jobId -> prompt text (kept across incremental polls)
    promptExpanded: {},   // jobId -> true
    expandedSteps: {},    // `${jobId}#${step.at}` -> true (`at` = byte position in stdout.log, stable across refetches)
    stepsView: {},        // jobId -> { top, stick }: steps-wrap scroll kept across tab switches
    moreTimer: 0,
    rendered: { head: '', projects: '', quota: '', list: '', detail: '' },
  }

  // ---------- small helpers ----------

  const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  const $ = (sel) => document.querySelector(sel)

  function hashColor(key) {
    let h = 0
    for (const ch of String(key)) h = (h * 31 + ch.charCodeAt(0)) >>> 0
    return FALLBACK_COLORS[h % FALLBACK_COLORS.length]
  }
  const colorOf = (short) => (short ? ACCOUNT_COLORS[short] || hashColor(short) : '#64748b')

  function fmtDur(sec) {
    if (typeof sec !== 'number' || !Number.isFinite(sec)) return ''
    const m = Math.floor(sec / 60)
    if (m < 1) return '<1m'
    if (m < 60) return `${m}m`
    const h = Math.floor(m / 60)
    return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`
  }
  function fmtAgo(iso) {
    const t = Date.parse(iso || '')
    if (!t) return ''
    const m = Math.floor((Date.now() - t) / 60000)
    if (m < 1) return '刚刚'
    if (m < 60) return `${m}m 前`
    const h = Math.floor(m / 60)
    if (h < 24) return `${h}h 前`
    return `${Math.floor(h / 24)}d 前`
  }
  function fmtUntil(iso) {
    const t = Date.parse(iso || '')
    if (!t) return { text: '未开窗' }
    const ms = t - Date.now()
    if (ms <= 0) return { text: '已重置' }
    const m = Math.round(ms / 60000)
    if (m < 60) return { text: `${m}m 后`, mins: m }
    const h = Math.floor(m / 60)
    if (h < 48) return { text: `${h}h 后`, mins: m }
    return { text: `${(h / 24).toFixed(h < 240 ? 1 : 0).replace(/\.0$/, '')}d 后`, mins: m }
  }
  function bar(pct) {
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return '<span class="bar"></span><span class="pct">?</span>'
    const v = Math.max(0, Math.min(100, Math.round(pct)))
    const cls = v >= 90 ? 'danger' : v >= 70 ? 'warn' : ''
    return `<span class="bar"><i class="${cls}" style="width:${v}%"></i></span><span class="pct">${v}%</span>`
  }
  function modeTag(mode) {
    const [txt, cls] = MODE_LABEL[mode] || [mode || '', '']
    return txt ? `<span class="mode-tag ${cls}">${esc(txt)}</span>` : ''
  }
  const seatTag = (seat) => `<span class="seat-tag seat-${esc(seat)}">${esc(SEAT_LABEL[seat] || String(seat || '').toUpperCase())}</span>`
  const stateBadge = (state) => `<span class="state-badge st-${esc(state)}">${esc(STATE_LABEL[state] || state)}</span>`
  function acctChip(short, label, big = false) {
    if (!short) return ''
    return `<span class="acct-chip${big ? ' big' : ''}" style="--c:${colorOf(short)}" title="${esc(label || short)}">${esc(big ? (label || short) : short)}</span>`
  }

  /** Light, safe markdown: headings, lists, quotes, fenced code, inline code and bold. */
  function renderMd(src) {
    const lines = String(src || '').replace(/\r/g, '').split('\n')
    const out = []
    let para = []
    const inline = (s) => esc(s)
      .replace(/`([^`\n]+)`/g, '<code class="i">$1</code>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    const flush = () => { if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = [] } }
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const fence = /^\s*(```|~~~)/.exec(line)
      if (fence) {
        flush()
        const body = []
        for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) body.push(lines[i])
        out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`)
        continue
      }
      let m
      if (!line.trim()) { flush(); continue }
      if ((m = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line))) { flush(); out.push(`<div class="h h${m[1].length}">${inline(m[2])}</div>`); continue }
      if (/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flush(); out.push('<div class="hr"></div>'); continue }
      if ((m = /^(\s*)[-*+]\s+(.*)$/.exec(line))) { flush(); out.push(`<div class="li${m[1].length >= 2 ? ' l2' : ''}">${inline(m[2])}</div>`); continue }
      if ((m = /^(\s*)(\d+[.)])\s+(.*)$/.exec(line))) { flush(); out.push(`<div class="li ol${m[1].length >= 2 ? ' l2' : ''}">${esc(m[2])} ${inline(m[3])}</div>`); continue }
      if ((m = /^\s*>\s?(.*)$/.exec(line))) { flush(); out.push(`<div class="quote">${inline(m[1])}</div>`); continue }
      if (/^\s*\|.*\|\s*$/.test(line)) { flush(); if (!/^\s*\|[\s:|-]+\|\s*$/.test(line)) out.push(`<div class="trow">${esc(line.trim())}</div>`); continue }
      para.push(line)
    }
    flush()
    return `<div class="md">${out.join('')}</div>`
  }

  function fileStatus(st) {
    const s = String(st || '').toLowerCase()
    if (/add|new|untrack|creat/.test(s)) return ['add', '新增']
    if (/del|remov/.test(s)) return ['del', '删除']
    return ['mod', '修改']
  }

  function stepGroup(kind) {
    if (kind === 'say' || kind === 'think') return 'talk'
    if (kind === 'tool' || kind === 'file') return 'tool'
    if (kind === 'fail' || kind === 'warn') return 'fail'
    return 'meta'
  }
  function toolNameOf(text) {
    const first = String(text || '').trim().split(/\s+/)[0] || ''
    if (/^[A-Z][A-Za-z]+$/.test(first) || /^[\w-]+\.[\w-]+$/.test(first)) return first
    return 'Shell'
  }

  // ---------- account lookup ----------

  function numberedName(kind, acctName, idx = 0) {
    const n = /^acc(\d+)$/i.exec(acctName || '')?.[1] || (idx ? String(idx) : '')
    if (!n) return ''
    return `${kind === 'claude' ? 'Claude' : 'Codex'} ${n}`
  }

  function jobAcct(j) {
    const km = /^(claude|codex):(.+)$/i.exec(j.accountKey || '')
    const fam = km ? km[1].toLowerCase() : (j.seat === 'claude' ? 'claude' : (j.seat === 'codex' || j.seat === 'astra' ? 'codex' : ''))
    const raw = km ? km[2] : (j.account || '')
    const num = fam && raw ? numberedName(fam, raw) : ''
    if (num) {
      const extra = fam === 'claude' && j.accountLabel ? ` · ${j.accountLabel}` : ''
      return { chip: num, big: `${num}${extra}`, tip: `${num}${extra}` }
    }
    if (j.seat === 'grok' || j.seat === 'dsh') {
      const s = j.accountShort || (j.seat === 'grok' ? 'Grok 4.7' : 'DSH V4.1')
      return { chip: s, big: s, tip: s }
    }
    return { chip: '', big: '', tip: '' }
  }

  function accountCards() {
    const seats = S.accounts?.seats || {}
    const cards = []
    ;(seats.claude?.accounts || []).forEach((a, i) => {
      const short = numberedName('claude', a.name, i + 1) || a.shortLabel || a.name
      const sub = a.shortLabel && a.shortLabel !== a.name ? a.shortLabel : ''
      cards.push({ key: `claude:${a.name}`, kind: 'claude', short, sub, label: `${short}${a.label ? ` · ${a.label}` : ''}`, a })
    })
    ;(seats.codex?.accounts || []).forEach((a, i) => {
      const short = numberedName('codex', a.name, i + 1) || a.shortLabel || a.name
      cards.push({ key: `codex:${a.name}`, kind: 'codex', short, sub: '', label: `${short} (${a.name})`, a })
    })
    return cards
  }
  function accountKeyLabel(key) {
    if (key === 'grok') return 'Grok 4.7'
    if (key === 'dsh') return 'DSH V4.1'
    const c = accountCards().find((x) => x.key === key)
    return c ? (c.sub ? `${c.short} (${c.sub})` : c.short) : key
  }

  // ---------- region renderers ----------

  function renderHead() {
    const dot = !S.connected ? '' : S.pollError ? 'err' : 'on'
    return `
      <div class="brand"><span class="live-dot ${dot}" title="${S.connected ? (S.pollError ? '上次刷新失败' : '实时连接中') : '未连接'}"></span>AI Team 协同看板</div>
      <div class="state-filters">
        <button class="fbtn ${S.filter === 'all' ? 'on' : ''}" data-filter="all">全部</button>
        <button class="fbtn ${S.filter === 'running' ? 'on' : ''}" data-filter="running">运行中</button>
        <button class="fbtn ${S.filter === 'failed' ? 'on' : ''}" data-filter="failed">失败</button>
        <button class="fbtn" data-action="refresh">刷新</button>
      </div>`
  }

  function renderProjects() {
    const total = S.totalCount || S.projects.reduce((n, p) => n + p.count, 0)
    const chips = [`<button class="pchip ${S.project ? '' : 'on'}" data-project="">全部项目 <span class="n">(${total})</span></button>`]
    for (const p of S.projects) {
      chips.push(`<button class="pchip ${S.project === p.name ? 'on' : ''}" data-project="${esc(p.name)}" title="${esc(p.projectPath || p.name)}">${p.runningCount ? '<span class="run-dot"></span>' : ''}📂 ${esc(p.name)} <span class="n">(${p.count})</span></button>`)
    }
    if (S.project && !S.projects.some((p) => p.name === S.project)) {
      chips.push(`<button class="pchip on" data-project="${esc(S.project)}">📂 ${esc(S.project)} <span class="n">(0)</span></button>`)
    }
    return chips.join('')
  }

  function renderQuota() {
    const seats = S.accounts?.seats || {}
    const html = accountCards().map((c) => {
      const a = c.a
      const u5 = fmtUntil(a.reset5h)
      const u7 = fmtUntil(a.reset7d)
      const hot7 = typeof u7.mins === 'number' && u7.mins <= 48 * 60
      const sub = c.sub || ''
      const statusTip = a.status === 'auth_expired' ? '登录失效' : a.status === 'cooldown' ? '暂停中（额度/冷却）' : '可用'
      const cls = ['acct-card', S.account === c.key ? 'on' : '', S.account && S.account !== c.key ? 'faded' : ''].join(' ')
      return `
        <button class="${cls}" data-account="${esc(c.key)}" style="--c:${colorOf(c.short)}" title="${esc(c.label)} · ${statusTip}（点击只看该账号任务）">
          <div class="acct-top">
            <span class="sdot ${esc(a.status)}"></span>
            <span class="acct-name">${esc(c.short)}</span>
            ${sub && sub !== c.short ? `<span class="acct-sub">· ${esc(sub)}</span>` : ''}
            ${a.pickRank === 1 ? '<span class="first-pick">★ 首选</span>' : ''}
            <span class="slot">${esc(a.running)}/${esc(a.maxConcurrent)}</span>
          </div>
          <div class="meter"><span class="k">5h</span>${bar(a.used5h)}<span class="rst">${esc(u5.text)}</span></div>
          <div class="meter"><span class="k">7d</span>${bar(a.used7d)}<span class="rst ${hot7 ? 'hot' : ''}" title="${hot7 ? '周额度临近重置，优先消耗' : ''}">${esc(u7.text)}${hot7 ? ' · 优先消耗' : ''}</span></div>
        </button>`
    })
    const mini = (key, name, dot, tag, meter = '', tip = '') => {
      const cls = ['acct-card mini', meter ? 'has-meter' : '', S.account === key ? 'on' : '', S.account && S.account !== key ? 'faded' : ''].join(' ')
      return `<button class="${cls}" data-account="${key}" style="--c:${colorOf(name)}" title="${esc(tip ? `${name} · ${tip}（点击只看该座位任务）` : `点击只看 ${name} 任务`)}">
        <div class="acct-top"><span class="sdot ${esc(dot)}"></span><span class="acct-name">${esc(name)}</span><span class="tag">${esc(tag)}</span></div>${meter}</button>`
    }
    const g = seats.grok || {}
    let grokCard
    if (typeof g.usedPercent === 'number') {
      const u = fmtUntil(g.resetsAt)
      const hot = typeof u.mins === 'number' && u.mins <= 48 * 60
      const meter = `<div class="meter"><span class="k">${esc(g.periodLabel || '7d')}</span>${bar(g.usedPercent)}<span class="rst ${hot ? 'hot' : ''}">${esc(u.text)}</span></div>`
      const tip = g.status === 'cooldown' ? '额度已用完' : g.status === 'auth_expired' ? '登录失效' : `剩余 ${g.remainingPercent ?? '?'}%`
      grokCard = mini('grok', 'Grok 4.7', g.status === 'ready' ? '' : (g.status || 'off'), `xhigh · 只读 · ${g.running ?? 0}/${g.maxConcurrent ?? 2}`, meter, tip)
    } else if (g.status === 'auth_expired') {
      grokCard = mini('grok', 'Grok 4.7', 'auth_expired', '登录失效', '', '登录失效，请在终端运行 grok login')
    } else {
      grokCard = mini('grok', 'Grok 4.7', g.installed ? '' : 'off', 'xhigh · 只读')
    }
    html.push(`<div class="mini-col">${grokCard}${mini('dsh', 'DSH V4.1', seats.dsh?.installed ? '' : 'off', '0 主力额度')}</div>`)
    return html.join('')
  }

  function visibleJobs() {
    return S.jobs.filter((j) => (!S.project || j.project === S.project) && (!S.account || j.accountKey === S.account))
  }

  function renderList() {
    const parts = []
    if (S.project || S.account) {
      const bits = []
      if (S.project) bits.push(`项目 <b>📂 ${esc(S.project)}</b>`)
      if (S.account) bits.push(`账号 <b>${esc(accountKeyLabel(S.account))}</b>`)
      parts.push(`<div class="filter-tip">筛选：${bits.join(' · ')}<span class="spacer"></span><button class="linkbtn" data-action="clear-filters">清除筛选</button></div>`)
    }
    const jobs = visibleJobs()
    if (!jobs.length) {
      parts.push(`<div class="empty">${S.connected ? '暂无匹配任务' : '正在连接…'}</div>`)
      return parts.join('')
    }
    const selected = S.detail?.id || S.selectedJobId
    for (const j of jobs) {
      const active = ACTIVE.has(j.state)
      const time = [fmtAgo(j.startedAt), fmtDur(j.durationSec)].filter(Boolean).join(' · ')
      const ac = jobAcct(j)
      const lead = ac.chip
        ? `${j.seat === 'astra' ? seatTag('astra') : ''}${acctChip(ac.chip, ac.tip)}`
        : `${seatTag(j.seat)}<span class="mode-tag">待选号</span>`
      parts.push(`
        <div class="job-card ${j.id === selected ? 'active' : ''}" data-job-id="${esc(j.id)}" data-job-root="${esc(j.root)}" style="--c:${colorOf(ac.chip)}">
          <div class="jc-row">${lead}${modeTag(j.mode)}${stateBadge(j.state)}</div>
          <div class="jc-title" title="${esc(j.title)}">${esc(j.title)}</div>
          <div class="jc-row">
            <span class="proj-chip" title="${esc(j.projectPath || j.cwd || j.project)}">📂 ${esc(j.project)}</span>
            <span class="jc-time">${esc(time)}</span>
            <span class="spacer"></span>
            ${j.changedCount ? `<span class="chg">${j.changedCount} 改动</span>` : ''}
            ${active ? `<button class="btn-cancel" data-cancel-id="${esc(j.id)}" data-cancel-root="${esc(j.root)}">取消</button>` : ''}
          </div>
          ${active && j.note ? `<div class="jc-note">${esc(j.note)}</div>` : ''}
        </div>`)
    }
    return parts.join('')
  }

  function renderDetailHead(d) {
    const active = ACTIVE.has(d.state)
    const dur = fmtDur(d.durationSec)
    const pf = d.parsedFinal || {}
    const ac = jobAcct(d)
    const audits = (d.auditOfJobIds || []).map((id) => `<span class="pill audit" data-job-id="${esc(id)}" data-job-root="" title="跳转到被审计任务">🔗 审计目标: ${esc(id)}</span>`).join('')
    return `
      <div class="detail-head">
        <div class="dh-row">
          ${d.seat === 'astra' || !ac.chip ? seatTag(d.seat) : ''}
          ${ac.chip ? `<span class="acct-chip big" style="--c:${colorOf(ac.chip)}" title="${esc(ac.tip)}">${esc(ac.big)}</span>` : '<span class="mode-tag">待选号</span>'}
          <span class="dh-proj" title="${esc(d.projectPath || d.cwd)}">📂 ${esc(d.project)}</span>
          ${modeTag(d.mode)}
          ${stateBadge(d.state)}
          ${dur ? `<span class="dh-time">${active ? '已运行' : '耗时'} ${esc(dur)}</span>` : ''}
          ${active ? `<button class="btn-cancel big" data-cancel-id="${esc(d.id)}" data-cancel-root="${esc(d.root)}">取消任务</button>` : ''}
        </div>
        <div class="dh-row">
          <span class="dh-id">${esc(d.id)}</span>
          <span class="dim">·</span>
          <span class="dh-model">${esc(d.model)}${d.effort ? ` (${esc(d.effort)})` : ''}</span>
          ${pf.usageDelta ? `<span class="pill usage" title="本次额度变化">${esc(pf.usageDelta)}</span>` : ''}
          ${audits}
        </div>
      </div>`
  }

  function renderTabs(d) {
    const files = (d.changedFiles || []).length
    const tab = (id, label) => `<button class="tab ${S.tab === id ? 'on' : ''}" data-tab="${id}">${label}</button>`
    return `<div class="tabs">${tab('overview', '💬 交互总览')}${tab('steps', `🔧 执行轨迹 (${S.steps.length})`)}${files ? tab('files', `📁 改动文件 (${files})`) : ''}</div>`
  }

  function renderFiles(d) {
    const base = d.worktreePath || d.cwd || ''
    return `<div class="files">${(d.changedFiles || []).map((f) => {
      const full = String(f.path).startsWith('/') ? f.path : base ? `${base}/${f.path}` : f.path
      // The server builds `uri` with pathToFileURL from the right base (repo root / worktree), which also
      // escapes `#`, `?`, spaces and CJK; the local guess is only for snapshots from an older server.
      const uri = f.uri || `file://${encodeURI(full).replace(/#/g, '%23').replace(/\?/g, '%3F')}`
      let title = full
      try { if (f.uri) title = decodeURIComponent(new URL(f.uri).pathname) } catch {}
      const [cls, txt] = fileStatus(f.status)
      return `<button class="file-row" data-open-uri="${esc(uri)}" title="${esc(title)}"><span class="fst ${cls}">${txt}</span><span class="p">${esc(f.path)}</span></button>`
    }).join('')}</div>`
  }

  function renderOverview(d) {
    const out = []
    const prompt = S.prompts[d.id] ?? d.prompt ?? ''
    const expanded = !!S.promptExpanded[d.id]
    out.push(`
      <div class="card prompt">
        <div class="card-head">📥 派单任务书 <span class="muted">${prompt.length ? `${prompt.length} 字` : ''}</span></div>
        <div class="card-body collapsible ${expanded ? '' : 'collapsed'}" data-collapsible="${esc(d.id)}">${prompt ? renderMd(prompt) : '<span class="muted">（无任务书内容）</span>'}</div>
        <div class="expand-bar"><button class="linkbtn" data-action="toggle-prompt">${expanded ? '收起 ▴' : '展开完整任务书 ▾'}</button></div>
      </div>`)

    if (d.loading) {
      out.push('<div class="tool-bar"><span class="spin"></span><span class="txt">加载中…</span></div>')
    } else if (ACTIVE.has(d.state)) {
      let lastTalk = null
      let lastTool = null
      for (let i = S.steps.length - 1; i >= 0 && (!lastTalk || !lastTool); i--) {
        const s = S.steps[i]
        if (!lastTalk && (s.kind === 'say' || s.kind === 'think')) lastTalk = s
        if (!lastTool && s.kind === 'tool') lastTool = s
      }
      if (d.state === 'queued') {
        out.push(`<div class="tool-bar"><span class="spin"></span><span class="txt">排队中${d.note ? ` · ${esc(d.note)}` : '，等待空闲槽位…'}</span></div>`)
      } else {
        if (lastTalk) {
          const say = lastTalk.kind === 'say'
          out.push(`
            <div class="card live ${say ? 'say' : 'think'}">
              <div class="card-head">${say ? '💬 阶段发言 (SAY)' : '🧠 当前思考 (THINK)'}</div>
              <div class="card-body">${say ? renderMd(lastTalk.text) : esc(lastTalk.text).replace(/\n/g, '<br>')}</div>
            </div>`)
        } else {
          out.push('<div class="card live"><div class="card-head">📤 实时汇报</div><div class="card-body muted">模型还没有发言，正在工作…</div></div>')
        }
        const now = lastTool ? lastTool.text : (d.note || '')
        out.push(`<div class="tool-bar"><span class="spin"></span><span class="txt" title="${esc(now)}">${now ? `🛠️ ${esc(now)}` : '正在工作…'}</span><button class="linkbtn" data-tab="steps">查看全部 ${S.steps.length} 步 →</button></div>`)
      }
    } else {
      const pf = d.parsedFinal || {}
      if (pf.errorSummary) {
        out.push(`
          <div class="card error">
            <div class="card-head">${d.state === 'cancelled' ? '⏹ 任务已取消' : '✕ 失败原因'}</div>
            <div class="card-body"><pre>${esc(pf.errorSummary)}</pre></div>
          </div>`)
      }
      if (pf.reply) {
        const foot = [pf.stats, pf.usageDelta ? `额度 ${pf.usageDelta}` : ''].filter(Boolean)
        out.push(`
          <div class="card reply">
            <div class="card-head">📤 模型交付结论</div>
            <div class="card-body">${pf.notes ? `<div class="notes">${esc(pf.notes)}</div>` : ''}${renderMd(pf.reply)}</div>
            ${foot.length ? `<div class="card-foot">${foot.map((f) => `<span>${esc(f)}</span>`).join('<span class="dim">·</span>')}</div>` : ''}
          </div>`)
      } else if (!pf.errorSummary) {
        out.push('<div class="card"><div class="card-head">📤 模型交付结论</div><div class="card-body muted">（模型没有返回正文）</div></div>')
      }
    }

    if ((d.changedFiles || []).length) {
      out.push(`<div class="card"><div class="card-head">📁 改动文件 <span class="muted">${d.changedFiles.length} 个 · ${OPEN_HINT}</span></div><div class="card-body">${renderFiles(d)}</div></div>`)
    }
    return out.join('')
  }

  function renderStep(d, s) {
    const group = stepGroup(s.kind)
    const text = String(s.text || '')
    const key = `${d.id}#${s.at ?? s.seq}`
    if (s.kind === 'say') {
      return `<div class="step say"><div class="step-top"><span class="step-ico">💬</span><span class="step-kind">发言</span></div><div class="say-text">${renderMd(text)}</div></div>`
    }
    const long = text.length > 110 || text.includes('\n')
    const open = long && !!S.expandedSteps[key]
    let ico = '·'
    let kind = s.kind
    let cls = 'meta'
    let shown = text
    if (s.kind === 'think') { ico = '🧠'; kind = '思考'; cls = 'think' } else if (group === 'tool') {
      const name = s.kind === 'file' ? 'Files' : toolNameOf(text)
      ico = s.kind === 'file' ? '📁' : (TOOL_ICONS[name] || '🛠️')
      kind = name
      cls = 'tool'
      if (shown.startsWith(`${name} `)) shown = shown.slice(name.length + 1)
    } else if (group === 'fail') { ico = '❌'; kind = s.kind === 'warn' ? '警告' : '报错'; cls = 'fail' } else {
      kind = { turn: '轮次', end: '结束', log: '日志', misc: '事件' }[s.kind] || s.kind
    }
    const oneLine = shown.replace(/\s+/g, ' ').trim()
    return `
      <div class="step ${cls} ${long ? 'clickable' : ''}" ${long ? `data-step="${esc(key)}"` : ''}>
        <div class="step-top"><span class="step-ico">${ico}</span><span class="step-kind">${esc(kind)}</span>
          <span class="step-line">${open ? '' : esc(oneLine)}</span>
          ${long ? `<span class="step-toggle">${open ? '收起 ▴' : '展开 ▾'}</span>` : ''}
        </div>
        ${open ? `<pre class="step-full">${esc(text)}</pre>` : ''}
      </div>`
  }

  function renderSteps(d) {
    const chips = STEP_FILTERS.map(([id, label]) => `<button class="fbtn ${S.stepFilter === id ? 'on' : ''}" data-step-filter="${id}">${label}</button>`).join('')
    const list = S.steps.filter((s) => S.stepFilter === 'all' || stepGroup(s.kind) === S.stepFilter)
    const body = list.length
      ? list.map((s) => renderStep(d, s)).join('')
      : `<div class="empty">${S.steps.length ? '没有这一类步骤' : ACTIVE.has(d.state) ? '等待第一步…' : '这个任务没有记录到步骤'}</div>`
    const live = ACTIVE.has(d.state) && d.note ? `<div class="tool-bar"><span class="spin"></span><span class="txt">${esc(d.note)}</span></div>` : ''
    return `<div class="step-filters">${chips}</div><div class="steps-wrap">${body}${live}</div>`
  }

  function renderDetail() {
    const d = S.detail
    if (!d) return `<div class="empty">${S.connected ? '点击左侧任务查看派单内容、模型交付和执行轨迹' : '正在连接…'}</div>`
    if (d.pending) return '<div class="empty">加载中…</div>'
    if (d.missing) {
      return `<div class="empty">找不到该任务记录（可能已清理）<br><span class="dim">${esc(d.id)}</span></div>`
    }
    if (S.tab === 'files' && !(d.changedFiles || []).length) S.tab = 'overview'
    let body = ''
    if (S.tab === 'steps') body = `<div class="detail-body steps-mode">${renderSteps(d)}</div>`
    else if (S.tab === 'files') body = `<div class="detail-body">${renderFiles(d)}</div>`
    else body = `<div class="detail-body">${renderOverview(d)}</div>`
    return renderDetailHead(d) + renderTabs(d) + body
  }

  // ---------- DOM update with scroll preservation ----------

  function setRegion(el, key, html, after) {
    if (!el || S.rendered[key] === html) return false
    S.rendered[key] = html
    el.innerHTML = html
    if (after) after()
    return true
  }

  function measureCollapsibles() {
    for (const el of document.querySelectorAll('[data-collapsible]')) {
      const id = el.getAttribute('data-collapsible')
      const tall = el.scrollHeight > 172
      el.classList.toggle('short', !tall)
      const barEl = el.parentElement?.querySelector('.expand-bar')
      if (barEl) barEl.classList.toggle('hidden', !tall)
      if (!tall) el.classList.remove('collapsed')
      else if (!S.promptExpanded[id]) el.classList.add('collapsed')
    }
  }

  function render() {
    const listEl = $('.job-list')
    const detailEl = $('.job-detail')
    const listTop = listEl ? listEl.scrollTop : 0
    const bodyEl = detailEl?.querySelector('.detail-body')
    const bodyTop = bodyEl ? bodyEl.scrollTop : 0
    // Remember where the job's steps list was (and whether it sat at the bottom) before it is redrawn or
    // swapped out for another tab, so coming back restores it.
    const stepsEl = detailEl?.querySelector('.steps-wrap')
    const shownId = String(detailEl?.getAttribute('data-key') || '').split('|')[0]
    if (stepsEl && shownId) {
      S.stepsView[shownId] = { top: stepsEl.scrollTop, stick: stepsEl.scrollHeight - stepsEl.scrollTop - stepsEl.clientHeight < 24 }
    }
    const detailKey = `${S.detail?.id || ''}|${S.tab}`
    const sameDetail = detailEl?.getAttribute('data-key') === detailKey

    setRegion($('.bar-row'), 'head', renderHead())
    setRegion($('.project-row'), 'projects', renderProjects())
    setRegion($('.quota'), 'quota', renderQuota())
    if (setRegion(listEl, 'list', renderList())) listEl.scrollTop = listTop
    setRegion(detailEl, 'detail', renderDetail(), () => {
      detailEl.setAttribute('data-key', detailKey)
      measureCollapsibles()
      const nb = detailEl.querySelector('.detail-body')
      if (nb && sameDetail) nb.scrollTop = bodyTop
      const ns = detailEl.querySelector('.steps-wrap')
      const view = S.stepsView[S.detail?.id || '']
      if (ns) ns.scrollTop = !view || view.stick ? ns.scrollHeight : view.top
    })
  }

  // ---------- data ----------

  function applySnapshot(data, incremental) {
    if (!data || typeof data !== 'object') return
    if (data.accounts) S.accounts = data.accounts
    if (Array.isArray(data.projects)) S.projects = data.projects
    if (typeof data.totalCount === 'number') S.totalCount = data.totalCount
    if (Array.isArray(data.jobs)) S.jobs = data.jobs
    const d = data.detail
    if (d) {
      if (typeof d.prompt === 'string' && d.prompt) S.prompts[d.id] = d.prompt
      const incoming = Array.isArray(d.steps) ? d.steps : []
      if (!incremental || S.detail?.id !== d.id) {
        if (S.detail?.id !== d.id) { S.tab = 'overview'; delete S.stepsView[d.id] }
        S.steps = []
        S.stepSeq = 0
      }
      for (const st of incoming) {
        const last = S.steps[S.steps.length - 1]
        if (st.part && last?.part === st.part) { last.text += st.text; continue }
        S.steps.push({ ...st, seq: S.stepSeq++ })
      }
      if (S.steps.length > MAX_STEPS) S.steps = S.steps.slice(-MAX_STEPS)
      S.stepOffset = d.offset ?? S.stepOffset
      S.selectedJobId = d.id
      S.selectedRoot = d.root || S.selectedRoot
      S.detail = { ...d, prompt: S.prompts[d.id] ?? d.prompt }
      // More steps are waiting past this batch: keep pulling until caught up with the log's end.
      clearTimeout(S.moreTimer)
      if (d.hasMore === true) S.moreTimer = setTimeout(() => poll(true), MORE_MS)
    } else if (S.selectedJobId) {
      // The selected job (e.g. an old audit target) no longer exists: say so, never keep the previous job.
      S.detail = { id: S.selectedJobId, missing: true }
      S.steps = []
    } else {
      S.detail = null
      S.steps = []
    }
    render()
  }

  async function poll(incremental = true) {
    if (!S.connected || !app) return
    if (S.inFlight) { if (!incremental) S.pending = true; return }
    S.inFlight = true
    const gen = S.gen
    const args = {
      filter: S.filter,
      project: S.project,
      account: S.account,
      selectedRoot: S.selectedRoot,
      selectedJobId: S.selectedJobId,
      stepOffset: incremental ? S.stepOffset : 0,
    }
    try {
      const res = await app.callServerTool({ name: 'ai_team_app_poll', arguments: args })
      if (res?.isError) {
        S.pollError = true
        setRegion($('.bar-row'), 'head', renderHead())
        return
      }
      S.pollError = false
      // A newer selection / filter came in while this request was in flight: drop the stale answer.
      if (gen === S.gen && res?.structuredContent) applySnapshot(res.structuredContent, incremental)
    } catch {
      S.pollError = true
      setRegion($('.bar-row'), 'head', renderHead())
    } finally {
      S.inFlight = false
      if (S.pending) { S.pending = false; poll(false) }
    }
  }

  /** Selection or filter changed: invalidate in-flight answers and fetch from scratch. */
  function refetch() {
    S.gen++
    clearTimeout(S.moreTimer)
    S.stepOffset = 0
    render()
    poll(false)
  }

  function selectJob(id, root) {
    if (!id || id === S.selectedJobId) return
    S.selectedJobId = id
    S.selectedRoot = root || ''
    S.steps = []
    S.stepSeq = 0
    S.tab = 'overview'
    delete S.stepsView[id]
    const known = S.jobs.find((j) => j.id === id)
    // Not in the list (e.g. an audit target outside the current filter): a neutral placeholder, never the
    // previous job's detail with its cancel button.
    S.detail = known
      ? { ...known, prompt: S.prompts[id], steps: [], changedFiles: [], parsedFinal: null, loading: true }
      : { id, pending: true }
    refetch()
  }

  // ---------- events ----------

  document.addEventListener('click', async (e) => {
    const t = e.target
    if (!(t instanceof Element)) return
    const hit = (sel) => t.closest(sel)
    let el
    if ((el = hit('[data-filter]'))) { S.filter = el.getAttribute('data-filter') || 'all'; refetch(); return }
    if ((el = hit('[data-project]'))) {
      const p = el.getAttribute('data-project') || ''
      S.project = S.project === p ? '' : p
      refetch()
      return
    }
    if ((el = hit('[data-account]'))) {
      const k = el.getAttribute('data-account') || ''
      S.account = S.account === k ? '' : k
      refetch()
      return
    }
    if ((el = hit('[data-action]'))) {
      const action = el.getAttribute('data-action')
      if (action === 'refresh') { refetch(); return }
      if (action === 'clear-filters') { S.project = ''; S.account = ''; refetch(); return }
      if (action === 'toggle-prompt' && S.detail) {
        S.promptExpanded[S.detail.id] = !S.promptExpanded[S.detail.id]
        render()
        return
      }
    }
    if ((el = hit('[data-cancel-id]'))) {
      e.stopPropagation()
      const id = el.getAttribute('data-cancel-id')
      if (id && S.connected && app) {
        el.setAttribute('disabled', '')
        try { await app.callServerTool({ name: 'ai_team_app_cancel', arguments: { job_id: id, root: el.getAttribute('data-cancel-root') || '' } }) } catch {}
        refetch()
      }
      return
    }
    if ((el = hit('[data-open-uri]'))) {
      const uri = el.getAttribute('data-open-uri')
      if (uri && S.connected && isHttpMode) {
        try { await postJson('/api/ai-team/reveal-file', { job_id: S.detail?.id || '', root: S.detail?.root || '', uri }) } catch {}
      } else if (uri && S.connected && app) {
        try { await app.request({ method: 'com.google.antigravity/toggle-aux-pane', params: { tabType: 'fileView', uri } }, { parse: (x) => x }) } catch {}
      }
      return
    }
    if ((el = hit('[data-tab]'))) { S.tab = el.getAttribute('data-tab') || 'overview'; render(); return }
    if ((el = hit('[data-step-filter]'))) { S.stepFilter = el.getAttribute('data-step-filter') || 'all'; render(); return }
    if ((el = hit('[data-step]'))) {
      if (String(window.getSelection?.() || '').trim()) return
      const key = el.getAttribute('data-step')
      if (S.expandedSteps[key]) delete S.expandedSteps[key]
      else S.expandedSteps[key] = true
      render()
      return
    }
    if ((el = hit('[data-job-id]'))) selectJob(el.getAttribute('data-job-id') || '', el.getAttribute('data-job-root') || '')
  })

  // ---------- boot ----------

  document.getElementById('app').innerHTML = `
    <header class="topbar">
      <div class="bar-row"></div>
      <div class="project-row"></div>
      <div class="quota"></div>
    </header>
    <main class="workspace">
      <aside class="job-list"></aside>
      <section class="job-detail"></section>
    </main>`
  render()

  if (isHttpMode) {
    // Initial filter / job from the page URL (`/?filter=running&job_id=...`).
    try {
      const q = new URLSearchParams(window.location.search || '')
      const f = q.get('filter')
      if (f === 'all' || f === 'running' || f === 'failed') S.filter = f
      if (q.get('job_id')) S.selectedJobId = q.get('job_id')
    } catch {}
    S.connected = true
    poll(false)
    setInterval(() => poll(true), POLL_MS)
    return
  }
  if (!app) return
  app.ontoolinput = ({ arguments: a } = {}) => {
    if (a?.filter) S.filter = a.filter
    if (a?.job_id) S.selectedJobId = a.job_id
    render()
  }
  app.ontoolresult = (r) => { if (r?.structuredContent) applySnapshot(r.structuredContent, false) }
  app.onhostcontextchanged = (c) => {
    if (c?.theme && SDK.applyDocumentTheme) SDK.applyDocumentTheme(c.theme)
    if (c?.styles?.variables && SDK.applyHostStyleVariables) SDK.applyHostStyleVariables(c.styles.variables)
  }
  app.connect().then(() => {
    S.connected = true
    const c = app.getHostContext?.()
    if (c?.theme && SDK.applyDocumentTheme) SDK.applyDocumentTheme(c.theme)
    if (c?.styles?.variables && SDK.applyHostStyleVariables) SDK.applyHostStyleVariables(c.styles.variables)
    poll(false)
    setInterval(() => poll(true), POLL_MS)
  }).catch(() => { render() })
})()
