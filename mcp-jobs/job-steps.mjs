/**
 * stdout.log 一行 → 0..n 个步骤 { kind, text }。watch.mjs（终端）和 board/（看板网页）共用。
 *
 * kind：tool 调工具/跑命令；fail 工具或命令失败；think 思考；say 模型说的话；
 *       turn 新一轮开始；file 改文件；warn 出错提示；misc 其他条目；end 一轮或整个任务结束；
 *       log 纯文本日志行（colab）。
 * agy（gemini 三件套）的话是一小段一小段流出来的：这类步骤带 part（同一个 part 的要拼起来看）。
 * 认不出的行返回空数组。
 */
const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
const cut = (s, n) => { s = one(s); return s.length > n ? `${s.slice(0, n - 1)}…` : s }
// codex 的命令都包在 /bin/zsh -lc "…" 里，剥掉外壳
export const unwrap = (cmd) => one(cmd).replace(/^\/bin\/(?:ba|z)?sh -lc\s+/, '').replace(/^(['"])([\s\S]*)\1$/, '$2')

export function steps(bridge, line) {
  let o
  try { o = JSON.parse(line) } catch {
    // colab 的 stdout 是给人看的中文进度，一行一步
    return bridge === 'colab' && line.trim() ? [{ kind: 'log', text: line.trimEnd() }] : []
  }
  if (!o || typeof o !== 'object') return []
  if (o.event && !o.type) return agy(o)
  const t = o.type
  // ---- dsh（DeepSeek Harness）
  if (t === 'tool_call') {
    const i = o.input || {}
    const what = i.description ? `${i.description}：${i.command || i.path || i.pattern || ''}` : (i.command || i.path || i.file_path || i.pattern || JSON.stringify(i))
    return [{ kind: 'tool', text: `${o.tool} ${what}` }]
  }
  if (t === 'tool_result' && o.status && o.status !== 'completed') return [{ kind: 'fail', text: `${o.status} ${cut(o.result, 120)}` }]
  if (t === 'thinking') return [{ kind: 'think', text: o.text }]
  if (t === 'text') return [{ kind: 'say', text: o.text }]
  if (t === 'status' && o.phase === 'turn_start') return [{ kind: 'turn', text: `第 ${o.turn} 轮开始` }]
  // ---- codex exec --json
  if (t === 'item.started' && o.item?.type === 'command_execution') return [{ kind: 'tool', text: unwrap(o.item.command) }]
  if (t === 'item.completed') {
    const it = o.item || {}
    if (it.type === 'agent_message') return [{ kind: 'say', text: it.text }]
    if (it.type === 'reasoning') return [{ kind: 'think', text: it.text }]
    if (it.type === 'file_change') return [{ kind: 'file', text: (it.changes || []).map((c) => `${c.kind} ${String(c.path).split('/').slice(-2).join('/')}`).join('，') }]
    if (it.type === 'mcp_tool_call') return [{ kind: 'tool', text: `${it.server}.${it.tool}` }]
    if (it.type === 'command_execution' && it.exit_code) return [{ kind: 'fail', text: `退出码 ${it.exit_code}` }]
    if (it.type === 'error') return [{ kind: 'warn', text: it.message }]
    if (it.type && it.type !== 'command_execution') return [{ kind: 'misc', text: `${it.type} ${it.text || ''}` }]
  }
  if (t === 'turn.completed') return [{ kind: 'end', text: `本轮结束，输出 ${o.usage?.output_tokens ?? '?'} token` }]
  // ---- claude (`claude -p --output-format stream-json --verbose`)
  if (Array.isArray(o.message?.content)) {
    const out = []
    for (const b of o.message.content) {
      if (!b || typeof b !== 'object') continue
      if (b.type === 'thinking' && (b.thinking || b.text)) out.push({ kind: 'think', text: b.thinking || b.text })
      else if (b.type === 'text' && b.text) out.push({ kind: 'say', text: b.text })
      else if (b.type === 'tool_use') {
        const inp = b.input || {}
        const what = inp.command || inp.file_path || inp.pattern || inp.path || JSON.stringify(inp)
        out.push({ kind: 'tool', text: `${b.name} ${cut(what, 160)}` })
      } else if (b.type === 'tool_result' && b.is_error) {
        const msg = typeof b.content === 'string' ? b.content : JSON.stringify(b.content)
        out.push({ kind: 'fail', text: cut(msg, 120) })
      }
    }
    return out
  }
  // ---- grok（streaming-json；旧的 json 模式只有结尾一大块）
  if (t === 'tool_use' || t === 'tool_call' || o.tool_name) return [{ kind: 'tool', text: `${o.name || o.tool_name || o.tool} ${cut(JSON.stringify(o.input || o.arguments || ''), 160)}` }]
  if (t === 'assistant' || t === 'message') return [{ kind: 'say', text: o.text || o.content || o.message?.content || '' }]
  if (t === 'result' || (o.num_turns !== undefined && o.usage)) return [{ kind: 'end', text: `结束：${o.num_turns ?? '?'} 轮${o.total_cost_usd ? `，$${o.total_cost_usd.toFixed(2)}` : ''}` }]
  return []
}

// ---- agy（antigravity CLI 的 --output-format stream-json）：gemini、gemaudit、gemimg
const AGY_ARG = ['CommandLine', 'command', 'Path', 'path', 'AbsolutePath', 'TargetFile', 'Query', 'query', 'SearchPath', 'Url', 'url', 'Pattern']
function agy(o) {
  if (o.event === 'init') return [{ kind: 'turn', text: `开始${o.init?.model ? `（${o.init.model}）` : ''}` }]
  if (o.event === 'result') {
    const r = o.result || {}
    return [{ kind: 'end', text: `结束：${r.status || '?'}${r.duration_seconds ? `，${Math.round(r.duration_seconds)} 秒` : ''}${r.num_turns ? `，${r.num_turns} 轮` : ''}` }]
  }
  const u = o.step_update
  if (o.event !== 'step_update' || !u) return []
  const part = `agy-${u.step_index}`
  if (u.state && !['ACTIVE', 'DONE'].includes(u.state)) return [{ kind: 'fail', text: `${u.tool_name || u.step_type} ${u.state}${u.error ? ` ${cut(u.error, 120)}` : ''}` }]
  if (u.thinking_delta) return [{ kind: 'think', text: u.thinking_delta, part }]
  if (u.text_delta) return u.step_type === 'agent_response' ? [{ kind: 'say', text: u.text_delta, part }] : []
  if (u.state !== 'ACTIVE') return []
  if (u.step_type === 'subagent') {
    const subs = (u.subagent_info?.subagents || []).map((x) => x.type_name || x.role).filter(Boolean)
    return [{ kind: 'tool', text: `子代理 ${subs.join('、') || u.tool_name || ''}` }]
  }
  if (u.step_type === 'tool' || u.tool_name) {
    const p = u.tool_info?.parameters || {}
    const k = AGY_ARG.find((x) => p[x])
    return [{ kind: 'tool', text: `${u.tool_name || u.tool_info?.name} ${k ? p[k] : cut(JSON.stringify(p), 160)}` }]
  }
  return []
}

/** progress.note 里值得当一步显示的（换模型、重试、排队等） */
export const noteWorthShowing = (note) => /fell back|attempt|model|running on|waiting for|retried on/i.test(note || '')
