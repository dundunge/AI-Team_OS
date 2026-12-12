// 生图与指令改图：Z-Image-Turbo（文生图，Apache-2.0）+ Qwen-Image-Edit（单图/多图指令改图，Apache-2.0）。
// 支持单机（默认会话 image）与多机并行多开（传 machines 或 sessions）。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { abs, asResult, MEDIA_PARAMS, PIPELINES_DIR, PYTHON, runCmd, SESSION_RE } from '../lib.mjs'

const CTL = join(PIPELINES_DIR, 'queue_ctl.py')
const MAKE = join(PIPELINES_DIR, 'make_job.py')

const IMAGE_ENGINE = {
  type: 'string',
  enum: ['zimage', 'qwen_edit', 'both'],
  description: 'image_up / image_make_batch：zimage（Z-Image-Turbo 文生图，默认）、qwen_edit（Qwen-Image-Edit 指令改图）、both（up 时两套权重都预热）',
}

const NEG_PROMPT = {
  type: 'string',
  description: 'image_make_batch：可选反向提示词（qwen_edit 常用）',
}

function ctlArgs(a) {
  const args = [CTL, '--kind', 'image']
  if (a.session) args.push('-s', a.session)
  if (Array.isArray(a.sessions) && a.sessions.length) args.push('--sessions', a.sessions.join(','))
  if (a.machines) args.push('--machines', String(a.machines))
  return args
}

function runCtl(a, sub, extra = [], timeoutMs = a.timeoutMs) {
  return runCmd(PYTHON, [...ctlArgs(a), sub, ...extra], { cwd: a.cwd, env: { CQ_ROOT: a.cwd }, timeoutMs })
}

const checkTarget = (a) => {
  if (a.session !== undefined && !SESSION_RE.test(a.session)) return 'session 只许字母、数字和 _ . -'
  if (a.sessions !== undefined) {
    if (!Array.isArray(a.sessions) || !a.sessions.length) return 'sessions 必须是非空数组'
    for (const s of a.sessions) if (typeof s !== 'string' || !SESSION_RE.test(s)) return `会话名不合规：${s}`
  }
  if (a.machines !== undefined && !(Number.isInteger(a.machines) && a.machines >= 1 && a.machines <= 10)) return 'machines 需在 1～10'
  return null
}

const checkBatch = (a, mustExist = true) => {
  if (!a.batch) return 'batch 必填（如 tmp/生图批次/B1）'
  if (mustExist && !existsSync(abs(a.cwd, a.batch))) return `批次目录不存在：${a.batch}`
  return null
}

const num = (v, d) => String(v ?? d)

export default [
  {
    name: 'image_make_batch',
    group: '生图',
    summary: '在本地 <batch>/jobs/<id>/ 建一条生图或改图任务（不开机不花钱）。不传 images 默认走 zimage 文生图；传 1～3 张 images 自动走 qwen_edit 改图',
    params: {
      batch: true,
      id: true,
      imageEngine: IMAGE_ENGINE,
      prompt: MEDIA_PARAMS.prompt,
      negativePrompt: NEG_PROMPT,
      images: true,
      width: MEDIA_PARAMS.width,
      height: MEDIA_PARAMS.height,
      steps: MEDIA_PARAMS.steps,
      cfg: MEDIA_PARAMS.cfg,
      seeds: true,
      params: true,
    },
    required: ['batch', 'id', 'prompt'],
    timeoutMin: 2,
    prepare: (a) => {
      if (!a.prompt || !String(a.prompt).trim()) return { error: 'prompt 不能为空' }
      if (a.imageEngine === 'both') return { error: 'image_make_batch 的 imageEngine 只能选 zimage 或 qwen_edit' }
      return {}
    },
    run: async (a) => {
      const args = [MAKE, 'image', abs(a.cwd, a.batch), String(a.id), '--prompt', String(a.prompt)]
      if (a.imageEngine) args.push('--engine', a.imageEngine)
      if (a.negativePrompt !== undefined) args.push('--negative-prompt', String(a.negativePrompt))
      if (Array.isArray(a.images) && a.images.length) args.push('--images', ...a.images.map((p) => abs(a.cwd, p)))
      if (a.width !== undefined) args.push('--width', String(a.width))
      if (a.height !== undefined) args.push('--height', String(a.height))
      if (a.steps !== undefined) args.push('--steps', String(a.steps))
      if (a.cfg !== undefined) args.push('--cfg', String(a.cfg))
      if (Array.isArray(a.seeds) && a.seeds.length) args.push('--seeds', ...a.seeds.map(String))
      for (const [k, v] of Object.entries(a.params || {})) args.push('--param', `${k}=${v}`)
      return asResult('image make_batch', await runCmd(PYTHON, args, { cwd: a.cwd, timeoutMs: a.timeoutMs }))
    },
  },
  {
    name: 'image_up',
    group: '生图',
    summary: '开 1 台或多台（machines / sessions）Colab GPU（默认 L4，按小时扣单位！）、装生图环境并预热权重（Drive 优先，HF 兜底）、拉起常驻工人。用完务必调 image_down',
    params: {
      session: true,
      sessions: true,
      machines: true,
      gpu: true,
      imageEngine: IMAGE_ENGINE,
      maxMachines: true,
    },
    timeoutMin: 75,
    prepare: (a) => ({ error: checkTarget(a) }),
    run: async (a) => {
      const extra = []
      if (a.gpu) extra.push('--gpu', a.gpu)
      if (a.imageEngine) extra.push('--engine', a.imageEngine)
      if (a.maxMachines) extra.push('--max-machines', String(a.maxMachines))
      const r = asResult('image up', await runCtl(a, 'up', extra))
      if (!r.isError) r.text += '\n\n提醒：机器正在按小时扣计算单元！推完队列请调 image_guard_start，拉完结果请调 image_down。'
      return r
    },
  },
  {
    name: 'image_push',
    group: '生图',
    summary: '校验并把 <batch>/jobs/ 推入单机或多机队列（多机自动按引擎与队列长度分片并行跑，记录 <batch>/.sessions.json）',
    params: { session: true, sessions: true, machines: true, batch: true },
    required: ['batch'],
    timeoutMin: 25,
    prepare: (a) => ({ error: checkTarget(a) || checkBatch(a) }),
    run: async (a) => asResult('image push', await runCtl(a, 'push', [abs(a.cwd, a.batch)])),
  },
  {
    name: 'image_status',
    group: '生图',
    summary: '查看单机或多机生图队列、当前引擎、显存、心跳与账户余额（末行“排队 0｜在跑 0”即完成）',
    params: { session: true, sessions: true, machines: true, batch: true },
    timeoutMin: 5,
    prepare: (a) => ({ error: checkTarget(a) || (a.batch ? checkBatch(a) : null) }),
    run: async (a) => asResult('image status', await runCtl(a, 'status', a.batch ? ['--batch', abs(a.cwd, a.batch)] : []), { tail: 6000 }),
  },
  {
    name: 'image_pull',
    group: '生图',
    summary: '从单机或多机拉回生成的图片到 <batch>/out/<id>/（seed<k>.png + done.json），并生成总表 <batch>/sheet.png 与 manifest.json',
    params: { session: true, sessions: true, machines: true, batch: true },
    required: ['batch'],
    timeoutMin: 45,
    prepare: (a) => ({ error: checkTarget(a) || checkBatch(a) }),
    run: async (a) => asResult('image pull', await runCtl(a, 'pull', [abs(a.cwd, a.batch)])),
  },
  {
    name: 'image_sheet',
    group: '生图',
    summary: '离线重拼 <batch>/sheet.png 与 manifest.json（不连机器）',
    params: { batch: true },
    required: ['batch'],
    timeoutMin: 5,
    prepare: (a) => ({ error: checkBatch(a) }),
    run: async (a) => asResult('image sheet', await runCtl(a, 'sheet', [abs(a.cwd, a.batch)])),
  },
  {
    name: 'image_down',
    group: '生图',
    summary: '关掉生图机器（支持单机或多机）并核对 colab sessions。给 batch 时先 pull，pull 出错不关机防丢图（force=true 可跳过）',
    params: { session: true, sessions: true, machines: true, batch: true, force: true },
    timeoutMin: 50,
    prepare: (a) => ({ error: checkTarget(a) || (a.batch ? checkBatch(a) : null) }),
    run: async (a) => {
      let pre = ''
      if (a.batch && !a.force) {
        const raw = await runCtl(a, 'pull', [abs(a.cwd, a.batch)], 40 * 60_000)
        const p = asResult('关机前先 pull', raw)
        if (raw.code === 2) return { ...p, text: `${p.text}\n\n目标机器已不在 colab sessions 中，无需再关。`, isError: false }
        if (p.isError) return { ...p, text: `${p.text}\n\n未关机：pull 出错，请先取回产物或传 force=true。` }
        pre = `${p.text}\n\n`
      }
      const r = asResult('image down', await runCtl(a, 'down', a.batch ? ['--batch', abs(a.cwd, a.batch)] : [], 10 * 60_000))
      return { ...r, text: pre + r.text }
    },
  },
  {
    name: 'image_guard_start',
    group: '生图',
    summary: '启动 macOS launchd 看门狗（单机或多机各自独立）：空闲满 idleMin（默认 15）分钟或开机满 maxHours（默认 4）小时自动关机',
    params: { session: true, sessions: true, machines: true, batch: true, idleMin: true, maxHours: true, jobTimeoutMin: true },
    timeoutMin: 3,
    prepare: (a) => ({ error: checkTarget(a) || (a.batch ? checkBatch(a) : null) }),
    run: async (a) => {
      const extra = ['--idle-min', num(a.idleMin, 15), '--max-hours', num(a.maxHours, 4), '--job-timeout-min', num(a.jobTimeoutMin, 45)]
      if (a.batch) extra.push('--batch', abs(a.cwd, a.batch))
      return asResult('image guard-start', await runCtl(a, 'guard-start', extra))
    },
  },
  {
    name: 'image_guard_stop',
    group: '生图',
    summary: '停止生图会话的看门狗（不关机）',
    params: { session: true, sessions: true, machines: true, batch: true },
    timeoutMin: 3,
    prepare: (a) => ({ error: checkTarget(a) || (a.batch ? checkBatch(a) : null) }),
    run: async (a) => asResult('image guard-stop', await runCtl(a, 'guard-stop', a.batch ? ['--batch', abs(a.cwd, a.batch)] : [])),
  },
  {
    name: 'image_restart_worker',
    group: '生图',
    summary: '更新生图工人脚本后：等当前件做完优雅退出并重新拉起（不 pkill）',
    params: { session: true, sessions: true, waitMin: true },
    timeoutMin: 40,
    prepare: (a) => ({ error: checkTarget(a) }),
    run: async (a) => asResult('image restart-worker', await runCtl(a, 'restart-worker', a.waitMin ? ['--wait-min', String(a.waitMin)] : [])),
  },
]
