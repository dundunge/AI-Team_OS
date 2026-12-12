#!/usr/bin/env node

/**
 * colab MCP：用命令行管 Google Colab 的 GPU 机器（google-colab-cli，~/.local/bin/colab）。
 * 工具：colab_start / _wait / _result / _cancel / _run（后台任务层是 ../mcp-jobs/jobs.mjs，和 codex、grok 桥一样）。
 * 一次调用做一个动作（参数 action）。动作放在 actions/*.mjs，启动时按文件名顺序全部加载；加动作见 README.md。
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runBridge } from '../mcp-jobs/jobs.mjs'
import { applyProxyDefaults } from '../mcp-jobs/proxy.mjs'
import { HERE } from './lib.mjs'

applyProxyDefaults() // 默认走本机代理（AI_BRIDGE_PROXY 可改地址或 off 直连）
const defaultCwd = process.env.COLAB_DEFAULT_CWD || process.cwd()
const jobsRoot = resolve(process.env.AI_JOBS_DIR || join(defaultCwd, 'tmp/ai-jobs'))

// 几个动作共用的参数：动作里写 `name: true` 就用这里的定义；动作自己的参数写成完整的 JSON Schema 对象。
const SHARED = {
  session: { type: 'string', description: 'Colab 会话名（字母、数字、_ . -）。通用动作必填；各模态队列默认 trellis / image / video / audio' },
  sessions: { type: 'array', items: { type: 'string' }, description: '多机并行会话名列表（如 ["video-1","video-2"]），用于多开机器分片跑同一批次或批量关机' },
  machines: { type: 'integer', minimum: 1, maximum: 10, description: '*_up / *_push：一次多开几台机器（>1 时自动命名为 <session>-1..<N> 并发装环境与分片跑）' },
  gpu: { type: 'string', enum: ['T4', 'L4', 'G4', 'A100', 'H100'], description: '显卡型号' },
  highMem: { type: 'boolean', description: 'new：要高内存机型' },
  code: { type: 'string', description: 'exec：要跑的 Python 代码' },
  file: { type: 'string', description: 'exec/run：本地 .py 路径（相对 cwd）' },
  execTimeoutSec: { type: 'number', description: 'exec：VM 上执行的超时秒数，默认 30，最多 3600' },
  env: { type: 'object', additionalProperties: { type: 'string' }, description: 'exec：内核里的环境变量 {KEY: VALUE}' },
  local: { type: 'string', description: 'upload/download：本地路径（相对 cwd）' },
  remote: { type: 'string', description: 'upload/download/ls/rm：VM 上的路径（写绝对路径，如 /content/out/a.glb）' },
  lines: { type: 'integer', description: 'log：显示最后几行' },
  scriptArgs: { type: 'array', items: { type: 'string' }, description: 'run：传给脚本的参数' },
  timeoutMin: { type: 'number', description: '本地等这个动作最多多少分钟，到点停掉（每个动作有自己的默认值）' },
  batch: { type: 'string', description: '队列批次目录（相对 cwd），如 tmp/批次_01，里面 jobs/<id>/ 一件一个目录，结果落 out/<id>/' },
  maxMachines: { type: 'integer', minimum: 1, maximum: 10, description: '*_up：账号同时开着的总机器数上限，默认 5（多开时超上限自动拒绝防误烧钱）' },
  force: { type: 'boolean', description: '*_down：给了 batch 也不先 pull，直接关机' },
  idleMin: { type: 'number', description: '*_guard_start：队列空多少分钟就自动关机，默认 15' },
  maxHours: { type: 'number', description: '*_guard_start：开机满多少小时就自动关机，默认 4' },
  jobTimeoutMin: { type: 'number', description: '*_guard_start：单件运行超多少分钟判卡死并自动重启工人，默认 60' },
  waitMin: { type: 'number', description: '*_restart_worker：等旧工人做完当前件退出最多几分钟，默认 30' },
  id: { type: 'string', description: '*_make_batch：任务件 id，只许小写字母、数字、下划线' },
  images: { type: 'array', items: { type: 'string' }, description: 'trellis_make_batch（1～4 张视角图）/ image_make_batch（qwen_edit 1～3 张参考原图）' },
  seeds: { type: 'array', items: { type: 'integer' }, description: '*_make_batch：随机种子列表，每个种子产出一份候选' },
  params: { type: 'object', description: '*_make_batch：可选模型细分参数对象' },
  image: { type: 'string', description: 'trellis_split_grid：2×2 四视角图路径' },
  outDir: { type: 'string', description: 'trellis_split_grid：裁好的四张存到哪' },
  names: { type: 'array', items: { type: 'string' }, description: 'trellis_split_grid：四格的文件名，默认 front side back 34' },
  pad: { type: 'number', description: 'trellis_split_grid：四周留白占边长比例，默认 0.06' },
}

// ---------- 加载动作 ----------
const ACTIONS = new Map()
const PROPS = { ...SHARED }
const actionsDir = join(HERE, 'actions')
for (const f of readdirSync(actionsDir).filter((n) => n.endsWith('.mjs')).sort()) {
  const mod = await import(pathToFileURL(join(actionsDir, f)).href)
  for (const act of mod.default || []) {
    if (!act?.name || typeof act.run !== 'function') throw new Error(`actions/${f}：动作缺 name 或 run`)
    if (!/^[a-z][a-z0-9_]*$/.test(act.name)) throw new Error(`actions/${f}：动作名 ${act.name} 只许小写字母、数字、下划线`)
    if (ACTIONS.has(act.name)) throw new Error(`actions/${f}：动作 ${act.name} 重名（已在 ${ACTIONS.get(act.name).file}）`)
    for (const [k, v] of Object.entries(act.params || {})) {
      if (k === 'action' || k === 'cwd' || k === 'idempotencyKey') throw new Error(`actions/${f}：参数名 ${k} 是保留字`)
      if (v === true) {
        if (!SHARED[k]) throw new Error(`actions/${f}：${act.name} 用了共用参数 ${k}，但 server.mjs 的 SHARED 里没有`)
      } else if (v && typeof v === 'object') {
        if (PROPS[k] && PROPS[k] !== v && PROPS[k].type !== v.type) throw new Error(`actions/${f}：参数 ${k} 和别的动作类型冲突`)
        if (!PROPS[k] || !SHARED[k]) PROPS[k] = v
      }
    }
    ACTIONS.set(act.name, { ...act, file: f })
  }
}

const groups = new Map()
for (const a of ACTIONS.values()) {
  const g = a.group || '其他'
  if (!groups.has(g)) groups.set(g, [])
  const req = (a.required || []).length ? `（必填 ${a.required.join('、')}）` : ''
  groups.get(g).push(`- ${a.name}${req}：${a.summary || ''}`)
}
const catalog = [...groups].map(([g, lines]) => `【${g}】\n${lines.join('\n')}`).join('\n')

// ---------- 任务 ----------
function prepare(raw) {
  const act = ACTIONS.get(raw.action)
  if (!act) return { error: `action 要是这些之一：${[...ACTIONS.keys()].join(', ')}` }
  const cwd = resolve(raw.cwd || defaultCwd)
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return { error: `cwd 不存在：${cwd}` }
  const allowed = new Set(Object.keys(act.params || {}).concat(['timeoutMin']))
  const args = { action: act.name, cwd }
  const unknown = []
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'action' || k === 'cwd' || k === 'idempotencyKey' || v === undefined) continue
    if (!allowed.has(k)) unknown.push(k)
    else args[k] = v
  }
  if (unknown.length) return { error: `${act.name} 不认这些参数：${unknown.join(', ')}（它认：${[...allowed].join(', ')}）` }
  for (const k of act.required || []) if (args[k] === undefined || args[k] === '') return { error: `${act.name} 要 ${k}` }
  const tmin = Number(args.timeoutMin ?? act.timeoutMin ?? 30)
  if (!(tmin > 0 && tmin <= 24 * 60)) return { error: 'timeoutMin 要在 0～1440' }
  args.timeoutMs = Math.round(tmin * 60_000)
  if (act.prepare) {
    const r = act.prepare(args) || {}
    if (r.error) return { error: r.error }
    Object.assign(args, r.args || {})
  }
  return { args }
}

async function execute(args) {
  const act = ACTIONS.get(args.action)
  const r = await act.run(args)
  return { text: `[colab ${args.action}]\n${r.text}`, isError: !!r.isError, final: r.final ?? r.text }
}

runBridge({
  name: 'colab',
  prefix: 'colab',
  version: '0.2.0',
  jobsRoot,
  maxConcurrent: Math.max(1, Number(process.env.COLAB_MAX_CONCURRENT) || 8),
  instructions: [
    '管 Google Colab 的 GPU 机器（开关机、跑代码、传文件），内置四大生成排队流水线：图转 3D（TRELLIS）、生图/改图（Z-Image-Turbo + Qwen-Image-Edit）、生视频/对口型（MiniMax-H3 + LatentSync 1.6）、生音频/克隆（CosyVoice3 + VoxCPM2 + Qwen3-TTS）。',
    '支持多机多开：各模态默认会话名独立（trellis / image / video / audio）可同时在线；同一批次也可传 machines: N 或 sessions: [...] 一键并发开多台机器、自动分片入队、汇总拉回。',
    '一次调用一个动作：colab_start {action, ...}，再 colab_wait {job_id}；快的动作（sessions、usage、*_status、*_make_batch）可直接 colab_run。',
    '机器开着就按小时扣计算单元：开机前看 usage，推完队列立即起 *_guard_start（空闲自动关机），用完调 *_down / stop / stop_all，关前一定先把结果 pull 或 download 回来（VM 一关硬盘清空）。',
    '不要做要人在终端前的事（colab auth、drivemount、repl、console）；报 401/403 是授权过期，请用户本人在终端跑 colab --auth=oauth2 sessions。',
    '所有排队流水线统一顺序：*_make_batch → *_up → *_push → *_guard_start → *_status（等“排队 0｜在跑 0”）→ *_pull → *_down{batch} → *_guard_stop → sessions 核对。',
  ].join('\n'),
  description: `Google Colab GPU 机器操作，一次一个动作（参数 action）。可用动作：\n${catalog}\n\n相对路径都按 cwd（默认当前项目根）解析。`,
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: [...ACTIONS.keys()], description: '要做的动作，见工具说明' },
      cwd: { type: 'string', description: '项目根目录，相对路径按它解析；图转 3D 的批次和轮子缓存也放它的 tmp/ 下。默认当前项目' },
      ...PROPS,
    },
    required: ['action'],
  },
  prepare,
  execute,
  describe: (line) => {
    const t = line.trim()
    return t.startsWith('[colab] ') ? '' : t
  },
})
