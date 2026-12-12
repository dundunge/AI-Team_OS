// 生音频与声音克隆：CosyVoice 3 + VoxCPM 2 + Qwen3-TTS（均 Apache-2.0，优先从 gdrive:models/ 秒拉权重）。
// 支持单机（默认会话 audio）与多机并行多开（传 machines 或 sessions）。
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { abs, asResult, MEDIA_PARAMS, PIPELINES_DIR, PYTHON, runCmd, SESSION_RE } from '../lib.mjs'

const CTL = join(PIPELINES_DIR, 'queue_ctl.py')
const MAKE = join(PIPELINES_DIR, 'make_job.py')

const TTS_ENGINE = {
  type: 'string',
  enum: ['cosyvoice3', 'voxcpm2', 'qwen3_tts', 'all'],
  description: 'audio_up / audio_make_batch：cosyvoice3（零样本克隆/指令，有参考音时默认）、voxcpm2（续写克隆/情绪括号引导）、qwen3_tts（自然语言捏嗓音 VoiceDesign 或参考音克隆）、all（up 时三套全装）',
}

const AUDIO_CUSTOM = {
  text: { type: 'string', description: 'audio_make_batch：要合成的台词文本' },
  refAudio: { type: 'string', description: 'audio_make_batch：参考干声路径（3～15s .wav/.mp3/.m4a；cosyvoice3、voxcpm2 必填，qwen3_tts 克隆必填）' },
  refText: { type: 'string', description: 'audio_make_batch：参考音频说的原话文本（cosyvoice3 零样本、voxcpm2 续写克隆、qwen3_tts 克隆必填）' },
  instruct: { type: 'string', description: 'audio_make_batch：音色或表演情绪描述（qwen3_tts 捏嗓音必填；voxcpm2 可选作情绪括号；cosyvoice3 可选走 instruct2）' },
  language: { type: 'string', description: 'audio_make_batch：语种，默认 Chinese（可选 English / Japanese / Korean / Cantonese）' },
  speed: { type: 'number', description: 'audio_make_batch：语速倍率，默认 1.0' },
}

function ctlArgs(a) {
  const args = [CTL, '--kind', 'audio']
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
  if (!a.batch) return 'batch 必填（如 tmp/配音批次/B1）'
  if (mustExist && !existsSync(abs(a.cwd, a.batch))) return `批次目录不存在：${a.batch}`
  return null
}

const num = (v, d) => String(v ?? d)

export default [
  {
    name: 'audio_make_batch',
    group: '生音频',
    summary: '在本地 <batch>/jobs/<id>/ 建一条配音或声音克隆任务（不开机不花钱）。给 refAudio 默认走 cosyvoice3，只给 instruct 默认走 qwen3_tts VoiceDesign',
    params: {
      batch: true,
      id: true,
      ttsEngine: TTS_ENGINE,
      text: AUDIO_CUSTOM.text,
      refAudio: AUDIO_CUSTOM.refAudio,
      refText: AUDIO_CUSTOM.refText,
      instruct: AUDIO_CUSTOM.instruct,
      language: AUDIO_CUSTOM.language,
      speed: AUDIO_CUSTOM.speed,
      steps: MEDIA_PARAMS.steps,
      cfg: MEDIA_PARAMS.cfg,
      seeds: true,
      params: true,
    },
    required: ['batch', 'id', 'text'],
    timeoutMin: 2,
    prepare: (a) => {
      if (!a.text || !String(a.text).trim()) return { error: 'text 不能为空' }
      if (a.ttsEngine === 'all') return { error: 'audio_make_batch 的 ttsEngine 只能选 cosyvoice3 / voxcpm2 / qwen3_tts' }
      return {}
    },
    run: async (a) => {
      const args = [MAKE, 'audio', abs(a.cwd, a.batch), String(a.id), '--text', String(a.text)]
      if (a.ttsEngine) args.push('--engine', a.ttsEngine)
      if (a.refAudio) args.push('--ref-audio', abs(a.cwd, a.refAudio))
      if (a.refText !== undefined) args.push('--ref-text', String(a.refText))
      if (a.instruct !== undefined) args.push('--instruct', String(a.instruct))
      if (a.language) args.push('--language', String(a.language))
      if (a.speed !== undefined) args.push('--speed', String(a.speed))
      if (a.steps !== undefined) args.push('--steps', String(a.steps))
      if (a.cfg !== undefined) args.push('--cfg', String(a.cfg))
      if (Array.isArray(a.seeds) && a.seeds.length) args.push('--seeds', ...a.seeds.map(String))
      for (const [k, v] of Object.entries(a.params || {})) args.push('--param', `${k}=${v}`)
      return asResult('audio make_batch', await runCmd(PYTHON, args, { cwd: a.cwd, timeoutMs: a.timeoutMs }))
    },
  },
  {
    name: 'audio_up',
    group: '生音频',
    summary: '开 1 台或多台（machines / sessions）Colab GPU（默认 L4，按小时扣单位！）、装语音环境并从 Drive/HF 拉权重、拉起常驻工人。用完务必调 audio_down',
    params: {
      session: true,
      sessions: true,
      machines: true,
      gpu: true,
      ttsEngine: TTS_ENGINE,
      maxMachines: true,
    },
    timeoutMin: 75,
    prepare: (a) => ({ error: checkTarget(a) }),
    run: async (a) => {
      const extra = []
      if (a.gpu) extra.push('--gpu', a.gpu)
      if (a.ttsEngine) extra.push('--engine', a.ttsEngine)
      if (a.maxMachines) extra.push('--max-machines', String(a.maxMachines))
      const r = asResult('audio up', await runCtl(a, 'up', extra))
      if (!r.isError) r.text += '\n\n提醒：机器正在按小时扣计算单元！推完队列请调 audio_guard_start，拉完结果请调 audio_down。'
      return r
    },
  },
  {
    name: 'audio_push',
    group: '生音频',
    summary: '把 <batch>/jobs/ 推入单机或多机队列（自动按 ttsEngine 聚合排序，避免反复切换显存模型，记录 <batch>/.sessions.json）',
    params: { session: true, sessions: true, machines: true, batch: true },
    required: ['batch'],
    timeoutMin: 25,
    prepare: (a) => ({ error: checkTarget(a) || checkBatch(a) }),
    run: async (a) => asResult('audio push', await runCtl(a, 'push', [abs(a.cwd, a.batch)])),
  },
  {
    name: 'audio_status',
    group: '生音频',
    summary: '查看单机或多机语音队列、当前常驻引擎、显存、心跳与账户余额（末行“排队 0｜在跑 0”即完成）',
    params: { session: true, sessions: true, machines: true, batch: true },
    timeoutMin: 5,
    prepare: (a) => ({ error: checkTarget(a) || (a.batch ? checkBatch(a) : null) }),
    run: async (a) => asResult('audio status', await runCtl(a, 'status', a.batch ? ['--batch', abs(a.cwd, a.batch)] : []), { tail: 6000 }),
  },
  {
    name: 'audio_pull',
    group: '生音频',
    summary: '从单机或多机拉回生成的音频到 <batch>/out/<id>/（seed<k>.wav + 含时长/响度/静音诊断的 done.json），并生成汇总清单 <batch>/manifest.json',
    params: { session: true, sessions: true, machines: true, batch: true },
    required: ['batch'],
    timeoutMin: 45,
    prepare: (a) => ({ error: checkTarget(a) || checkBatch(a) }),
    run: async (a) => asResult('audio pull', await runCtl(a, 'pull', [abs(a.cwd, a.batch)])),
  },
  {
    name: 'audio_down',
    group: '生音频',
    summary: '关掉语音机器（支持单机或多机）并核对 colab sessions。给 batch 时先 pull，pull 出错不关机防丢音频（force=true 可跳过）',
    params: { session: true, sessions: true, machines: true, batch: true, force: true },
    timeoutMin: 50,
    prepare: (a) => ({ error: checkTarget(a) || (a.batch ? checkBatch(a) : null) }),
    run: async (a) => {
      let pre = ''
      if (a.batch && !a.force) {
        const raw = await runCtl(a, 'pull', [abs(a.cwd, a.batch)], 40 * 60_000)
        const p = asResult('关机前先 pull', raw)
        if (raw.code === 2) return { ...p, text: `${p.text}\n\n目标机器已不在 colab sessions 中，无需再关。`, isError: false }
        if (p.isError) return { ...p, text: `${p.text}\n\n未关机：pull 出错，请先取回音频或传 force=true。` }
        pre = `${p.text}\n\n`
      }
      const r = asResult('audio down', await runCtl(a, 'down', a.batch ? ['--batch', abs(a.cwd, a.batch)] : [], 10 * 60_000))
      return { ...r, text: pre + r.text }
    },
  },
  {
    name: 'audio_guard_start',
    group: '生音频',
    summary: '启动 macOS launchd 看门狗（单机或多机各自独立）：空闲满 idleMin（默认 15）分钟或开机满 maxHours（默认 4）小时自动关机',
    params: { session: true, sessions: true, machines: true, batch: true, idleMin: true, maxHours: true, jobTimeoutMin: true },
    timeoutMin: 3,
    prepare: (a) => ({ error: checkTarget(a) || (a.batch ? checkBatch(a) : null) }),
    run: async (a) => {
      const extra = ['--idle-min', num(a.idleMin, 15), '--max-hours', num(a.maxHours, 4), '--job-timeout-min', num(a.jobTimeoutMin, 30)]
      if (a.batch) extra.push('--batch', abs(a.cwd, a.batch))
      return asResult('audio guard-start', await runCtl(a, 'guard-start', extra))
    },
  },
  {
    name: 'audio_guard_stop',
    group: '生音频',
    summary: '停止语音会话的看门狗（不关机）',
    params: { session: true, sessions: true, machines: true, batch: true },
    timeoutMin: 3,
    prepare: (a) => ({ error: checkTarget(a) || (a.batch ? checkBatch(a) : null) }),
    run: async (a) => asResult('audio guard-stop', await runCtl(a, 'guard-stop', a.batch ? ['--batch', abs(a.cwd, a.batch)] : [])),
  },
  {
    name: 'audio_restart_worker',
    group: '生音频',
    summary: '更新语音工人脚本后：等当前件做完优雅退出并重新拉起（不 pkill）',
    params: { session: true, sessions: true, waitMin: true },
    timeoutMin: 35,
    prepare: (a) => ({ error: checkTarget(a) }),
    run: async (a) => asResult('audio restart-worker', await runCtl(a, 'restart-worker', a.waitMin ? ['--wait-min', String(a.waitMin)] : [])),
  },
  {
    name: 'pipelines_selftest',
    group: '生音频',
    summary: '跑生图/生视频/生音频及多机并行队列的离线单元测试（不开机、不花钱）',
    params: {},
    timeoutMin: 5,
    run: async (a) =>
      asResult(
        'pipelines selftest',
        await runCmd(PYTHON, ['-m', 'unittest', 'discover', '-s', join(PIPELINES_DIR, 'tests'), '-v'], {
          cwd: PIPELINES_DIR,
          timeoutMs: a.timeoutMs,
        })
      ),
  },
]
