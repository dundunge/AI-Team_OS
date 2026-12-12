/** 任务卡片的公共拼法：谁在做、单号、任务内容一句话（dashboard.mjs、swiftbar 菜单栏共用） */
import { readFileSync } from 'node:fs'

export const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
export const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

export function who(bridge, args) {
  if (bridge === 'dsh') return 'DeepSeek Harness'
  if (bridge === 'grok') return 'Grok'
  if (bridge === 'codex') return 'Codex'
  if (bridge === 'codeximg' || bridge === 'codeximgr') return 'Codex 生图'
  if (bridge === 'gemini') return 'Gemini 看图'
  if (bridge === 'gemaudit') return 'Gemini 审计'
  if (bridge === 'gemimg') return 'Gemini 生图'
  if (bridge === 'colab') return `Colab ${args?.action || ''}`.trim()
  if (bridge === 'vertex') return args?.kind === 'image' ? 'Vertex 生图' : 'Vertex 视频'
  if (bridge === 'claude') return args?.sandbox === 'read-only' ? 'Claude 审计' : 'Claude'
  return bridge
}

const tail = (p, n = 4000) => { try { const b = readFileSync(p, 'utf8'); return b.length > n ? b.slice(-n) : b } catch { return '' } }

/** 实际用的模型；查不到返回"默认"，不猜。
 *  dsh：final.md 结尾行 > lineage.json 最后一次 attempt > progress.note（"model X attempt 1/2"，回退换模型会更新）> 派单 args.model
 *  codex：派单 args.model（不带就是各账号 ~/.codex/config.toml 的默认，这里不猜）
 *  grok：final.md 里的 "model: X" 行 > 派单 args.model
 *  claude：result.json meta.wireModel > 派单 args.model > claude-opus-5-5 */
export function modelOf(dir, bridge, args, st) {
  const pick = (m) => (m ? String(m) : '')
  let m = ''
  if (bridge === 'dsh') {
    const end = tail(`${dir}/final.md`).match(/\[dsh-mcp\] model: ([^;\s]+)/)
    m = pick(end?.[1])
    if (!m) { const at = readJson(`${dir}/lineage.json`)?.attempts; if (Array.isArray(at) && at.length) m = pick(at[at.length - 1]?.model) }
    if (!m) m = pick(st?.progress?.note?.match(/model (\S+)/)?.[1])
  } else if (bridge === 'grok') {
    m = pick(tail(`${dir}/final.md`, 3000).match(/\bmodel: ([^\s,(]+)/)?.[1])
  } else if (bridge === 'claude') {
    m = pick(readJson(`${dir}/result.json`)?.meta?.wireModel) || pick(args?.model) || 'claude-opus-5-5'
  }
  return m || pick(args?.model) || '默认'
}

/** 单号：FIX13、工具单1a……认不出就用幂等键 */
export function ticket(text, key) {
  const m = text.match(/FIX\s?\d+[a-z]?/i) || text.match(/工具单\s?\d+[a-z]?/) || text.match(/发件单[_\s]?[^\s`。，]{1,20}/)
  if (m) return m[0].replace(/\s/g, '').replace(/^fix/i, 'FIX')
  return key ? key.replace(/[-_]v?\d+$/, '') : ''
}

/** 任务内容一句话：优先用点名的单子文件名，否则取第一句 */
export function summary(text, tk) {
  const isReview = /^(只读)?(交叉)?(审计|复审)|你是只读|复审|审计员/.test(text.slice(0, 40))
  const f = text.match(/(PLAN_[^\s`'"，。]+?|发件单[^\s`'"，。]*?|[^\s`'"，。/]+要点卡[^\s`'"，。]*?)\.md/)
  let s = ''
  if (f) {
    s = f[1].replace(/^PLAN_/, '').replace(/^原型_/, '').replace(/^Godot_/, '')
    if (tk) s = s.replace(new RegExp(`^${tk}_?`, 'i'), '')
    s = s.replace(/_v?\d+$/, '').replace(/_/g, ' ').trim()
  }
  if (!s) s = one(text).replace(/^全程用中文。?/, '').split(/[。\n]/)[0]
  if (s.length > 60) s = `${s.slice(0, 59)}…`
  return (isReview && !/审/.test(s) ? '审计：' : '') + s
}
