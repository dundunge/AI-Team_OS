// 生视频与口型同步：MiniMax-H3（首尾帧/参考图生视频，ComfyUI int8）+ LatentSync 1.6（口型同步）。
// 支持单机（默认会话 video）与多机并行多开（传 machines 或 sessions）。权重优先走 gdrive:models/{minimax_h3,latentsync}。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { abs, asResult, MEDIA_PARAMS, PIPELINES_DIR, PYTHON, runCmd, SESSION_RE } from '../lib.mjs'

const CTL = join(PIPELINES_DIR, 'queue_ctl.py')
const MAKE = join(PIPELINES_DIR, 'make_job.py')

const VIDEO_ENGINE = {
  type: 'string',
  enum: ['h3', 'latentsync', 'both'],
  description: 'video_up / video_make_batch：h3（MiniMax-H3 首尾帧/参考图生视频，默认）、latentsync（LatentSync 1.6 口型同步）、both（up 时两套都装）',
}

const VIDEO_CUSTOM = {
  first: { type: 'string', description: 'video_make_batch（h3 首帧法）：首帧图片路径（相对 cwd）' },
  last: { type: 'string', description: 'video_make_batch（h3 首帧法）：可选尾帧图片路径（相对 cwd）' },
  refs: { type: 'array', items: { type: 'string' }, description: 'video_make_batch（h3 参考图法）：1～3 张参考图片路径（与 first 二选一）' },
  sec: { type: 'number', description: 'video_make_batch（h3）：视频时长秒数，默认 5（24fps，自动凑 17k+5 帧）' },
  video: { type: 'string', description: 'video_make_batch（latentsync）：待对口型的原视频路径（.mp4/.mov）' },
  audio: { type: 'string', description: 'video_make_batch（latentsync）：目标配音音频路径（.wav/.mp3/.m4a）' },
}

function ctlArgs(a) {
  const args = [CTL, '--kind', 'video']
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
  if (!a.batch) return 'batch 必填（如 tmp/视频批次/B1）'
  if (mustExist && !existsSync(abs(a.cwd, a.batch))) return `批次目录不存在：${a.batch}`
  return null
}

const num = (v, d) => String(v ?? d)

export default [
  {
    name: 'video_make_batch',
    group: '生视频',
    summary: '在本地 <batch>/jobs/<id>/ 建一条视频或对口型任务（不开机不花钱）。h3 传 prompt + first（可带 last）或 refs；latentsync 传 video + audio',
    params: {
      batch: true,
      id: true,
      videoEngine: VIDEO_ENGINE,
      prompt: MEDIA_PARAMS.prompt,
      first: VIDEO_CUSTOM.first,
      last: VIDEO_CUSTOM.last,
      refs: VIDEO_CUSTOM.refs,
      sec: VIDEO_CUSTOM.sec,
      width: MEDIA_PARAMS.width,
      height: MEDIA_PARAMS.height,
      video: VIDEO_CUSTOM.video,
      audio: VIDEO_CUSTOM.audio,
      steps: MEDIA_PARAMS.steps,
      cfg: MEDIA_PARAMS.cfg,
      seeds: true,
      params: true,
    },
    required: ['batch', 'id'],
    timeoutMin: 2,
    prepare: (a) => {
      if (a.videoEngine === 'both') return { error: 'video_make_batch 的 videoEngine 只能选 h3 或 latentsync' }
      return {}
    },
    run: async (a) => {
      const args = [MAKE, 'video', abs(a.cwd, a.batch), String(a.id)]
      if (a.videoEngine) args.push('--engine', a.videoEngine)
      if (a.prompt !== undefined) args.push('--prompt', String(a.prompt))
      if (a.first) args.push('--first', abs(a.cwd, a.first))
      if (a.last) args.push('--last', abs(a.cwd, a.last))
      if (Array.isArray(a.refs) && a.refs.length) args.push('--refs', ...a.refs.map((p) => abs(a.cwd, p)))
      if (a.sec !== undefined) args.push('--sec', String(a.sec))
      if (a.width !== undefined) args.push('--width', String(a.width))
      if (a.height !== undefined) args.push('--height', String(a.height))
      if (a.video) args.push('--video', abs(a.cwd, a.video))
      if (a.audio) args.push('--audio', abs(a.cwd, a.audio))
      if (a.steps !== undefined) args.push('--steps', String(a.steps))
      if (a.cfg !== undefined) args.push('--cfg', String(a.cfg))
      if (Array.isArray(a.seeds) && a.seeds.length) args.push('--seeds', ...a.seeds.map(String))
      for (const [k, v] of Object.entries(a.params || {})) args.push('--param', `${k}=${v}`)
      return asResult('video make_batch', await runCmd(PYTHON, args, { cwd: a.cwd, timeoutMs: a.timeoutMs }))
    },
  },
  {
    name: 'video_up',
    group: '生视频',
    summary: '开 1 台或多台（machines / sessions）Colab GPU（h3 默认 G4，latentsync 默认 L4；按小时扣单位！）、从 Drive/HF 拉权重装环境并拉起常驻工人。用完务必调 video_down',
    params: {
      session: true,
      sessions: true,
      machines: true,
      gpu: true,
      videoEngine: VIDEO_ENGINE,
      maxMachines: true,
    },
    timeoutMin: 80,
    prepare: (a) => ({ error: checkTarget(a) }),
    run: async (a) => {
      const extra = []
      if (a.gpu) extra.push('--gpu', a.gpu)
      if (a.videoEngine) extra.push('--engine', a.videoEngine)
      if (a.maxMachines) extra.push('--max-machines', String(a.maxMachines))
      const r = asResult('video up', await runCtl(a, 'up', extra))
      if (!r.isError) r.text += '\n\n提醒：机器正在按小时扣计算单元！推完队列请调 video_guard_start，拉完结果请调 video_down。'
      return r
    },
  },
  {
    name: 'video_push',
    group: '生视频',
    summary: '把 <batch>/jobs/ 推入单机或多机队列（多机自动分片并发上传，记录 <batch>/.sessions.json）',
    params: { session: true, sessions: true, machines: true, batch: true },
    required: ['batch'],
    timeoutMin: 30,
    prepare: (a) => ({ error: checkTarget(a) || checkBatch(a) }),
    run: async (a) => asResult('video push', await runCtl(a, 'push', [abs(a.cwd, a.batch)])),
  },
  {
    name: 'video_status',
    group: '生视频',
    summary: '查看单机或多机视频队列、当前引擎（h3 / latentsync）、显存、心跳与账户余额（末行“排队 0｜在跑 0”即完成）',
    params: { session: true, sessions: true, machines: true, batch: true },
    timeoutMin: 5,
    prepare: (a) => ({ error: checkTarget(a) || (a.batch ? checkBatch(a) : null) }),
    run: async (a) => asResult('video status', await runCtl(a, 'status', a.batch ? ['--batch', abs(a.cwd, a.batch)] : []), { tail: 6000 }),
  },
  {
    name: 'video_pull',
    group: '生视频',
    summary: '从单机或多机拉回生成的视频到 <batch>/out/<id>/（seed<k>.mp4 + 三帧预览图 + done.json），并生成总表 <batch>/sheet.png 与 manifest.json',
    params: { session: true, sessions: true, machines: true, batch: true },
    required: ['batch'],
    timeoutMin: 60,
    prepare: (a) => ({ error: checkTarget(a) || checkBatch(a) }),
    run: async (a) => asResult('video pull', await runCtl(a, 'pull', [abs(a.cwd, a.batch)])),
  },
  {
    name: 'video_sheet',
    group: '生视频',
    summary: '离线重拼视频三帧预览总表 <batch>/sheet.png 与 manifest.json（不连机器）',
    params: { batch: true },
    required: ['batch'],
    timeoutMin: 5,
    prepare: (a) => ({ error: checkBatch(a) }),
    run: async (a) => asResult('video sheet', await runCtl(a, 'sheet', [abs(a.cwd, a.batch)])),
  },
  {
    name: 'video_down',
    group: '生视频',
    summary: '关掉视频机器（支持单机或多机）并核对 colab sessions。给 batch 时先 pull，pull 出错不关机防丢片（force=true 可跳过）',
    params: { session: true, sessions: true, machines: true, batch: true, force: true },
    timeoutMin: 70,
    prepare: (a) => ({ error: checkTarget(a) || (a.batch ? checkBatch(a) : null) }),
    run: async (a) => {
      let pre = ''
      if (a.batch && !a.force) {
        const raw = await runCtl(a, 'pull', [abs(a.cwd, a.batch)], 55 * 60_000)
        const p = asResult('关机前先 pull', raw)
        if (raw.code === 2) return { ...p, text: `${p.text}\n\n目标机器已不在 colab sessions 中，无需再关。`, isError: false }
        if (p.isError) return { ...p, text: `${p.text}\n\n未关机：pull 出错，请先取回视频或传 force=true。` }
        pre = `${p.text}\n\n`
      }
      const r = asResult('video down', await runCtl(a, 'down', a.batch ? ['--batch', abs(a.cwd, a.batch)] : [], 10 * 60_000))
      return { ...r, text: pre + r.text }
    },
  },
  {
    name: 'video_guard_start',
    group: '生视频',
    summary: '启动 macOS launchd 看门狗（单机或多机各自独立）：空闲满 idleMin（默认 15）分钟或开机满 maxHours（默认 4）小时自动关机',
    params: { session: true, sessions: true, machines: true, batch: true, idleMin: true, maxHours: true, jobTimeoutMin: true },
    timeoutMin: 3,
    prepare: (a) => ({ error: checkTarget(a) || (a.batch ? checkBatch(a) : null) }),
    run: async (a) => {
      const extra = ['--idle-min', num(a.idleMin, 15), '--max-hours', num(a.maxHours, 4), '--job-timeout-min', num(a.jobTimeoutMin, 60)]
      if (a.batch) extra.push('--batch', abs(a.cwd, a.batch))
      return asResult('video guard-start', await runCtl(a, 'guard-start', extra))
    },
  },
  {
    name: 'video_guard_stop',
    group: '生视频',
    summary: '停止视频会话的看门狗（不关机）',
    params: { session: true, sessions: true, machines: true, batch: true },
    timeoutMin: 3,
    prepare: (a) => ({ error: checkTarget(a) || (a.batch ? checkBatch(a) : null) }),
    run: async (a) => asResult('video guard-stop', await runCtl(a, 'guard-stop', a.batch ? ['--batch', abs(a.cwd, a.batch)] : [])),
  },
  {
    name: 'video_restart_worker',
    group: '生视频',
    summary: '更新视频工人脚本后：等当前件做完优雅退出并重新拉起（不 pkill）',
    params: { session: true, sessions: true, waitMin: true },
    timeoutMin: 45,
    prepare: (a) => ({ error: checkTarget(a) }),
    run: async (a) => asResult('video restart-worker', await runCtl(a, 'restart-worker', a.waitMin ? ['--wait-min', String(a.waitMin)] : [])),
  },
]
