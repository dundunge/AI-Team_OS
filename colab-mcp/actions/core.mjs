// 通用的 Colab 操作：查会话和余额、开关机、在 VM 上跑代码、传文件。
// 每个动作的写法见 ../README.md 的“加一个动作”。
import { existsSync, statSync } from 'node:fs'
import { abs, asResult, colab, GPUS, SESSION_RE, writeTemp } from '../lib.mjs'

const needSession = (a) => (typeof a.session === 'string' && SESSION_RE.test(a.session) ? null : '`session` 必填，只许字母、数字和 _ . -')
const sArgs = (a) => ['-s', a.session]

export default [
  {
    name: 'sessions',
    group: '通用',
    summary: '列出这个账号所有开着的 Colab 会话（开着就在扣计算单元）',
    params: {},
    timeoutMin: 2,
    run: async (a) => asResult('colab sessions', await colab(['sessions'], { cwd: a.cwd, timeoutMs: a.timeoutMs })),
  },
  {
    name: 'usage',
    group: '通用',
    summary: '计算单元余额和当前每小时用量',
    params: {},
    timeoutMin: 2,
    run: async (a) => asResult('colab usage', await colab(['usage'], { cwd: a.cwd, timeoutMs: a.timeoutMs })),
  },
  {
    name: 'status',
    group: '通用',
    summary: '一个会话的状态',
    params: { session: true },
    required: ['session'],
    timeoutMin: 2,
    prepare: (a) => ({ error: needSession(a) }),
    run: async (a) => asResult(`colab status -s ${a.session}`, await colab(['status', ...sArgs(a)], { cwd: a.cwd, timeoutMs: a.timeoutMs })),
  },
  {
    name: 'new',
    group: '通用',
    summary: '开一台机器（开始扣单位！用完一定要 stop）。不给 gpu 就是 CPU 机器；型号写错 Colab 会悄悄给 A100',
    params: { session: true, gpu: true, highMem: true },
    required: ['session'],
    timeoutMin: 15,
    prepare: (a) => {
      const e = needSession(a)
      if (e) return { error: e }
      if (a.gpu && !GPUS.includes(a.gpu)) return { error: `gpu 只能是 ${GPUS.join('/')}` }
      return {}
    },
    run: async (a) => {
      const args = ['new', ...sArgs(a), ...(a.gpu ? ['--gpu', a.gpu] : []), ...(a.highMem ? ['--high-mem'] : [])]
      const r = asResult(`colab new -s ${a.session}`, await colab(args, { cwd: a.cwd, timeoutMs: a.timeoutMs }))
      r.text += '\n\n提醒：这台机器从现在起按小时扣单位，用完调 action=stop。'
      return r
    },
  },
  {
    name: 'stop',
    group: '通用',
    summary: '关掉一台机器（停止扣单位）。VM 硬盘会清空，要的结果先 download。关完会再列一次会话核对',
    params: { session: true },
    required: ['session'],
    timeoutMin: 5,
    prepare: (a) => ({ error: needSession(a) }),
    run: async (a) => {
      const r = asResult(`colab stop -s ${a.session}`, await colab(['stop', ...sArgs(a)], { cwd: a.cwd, timeoutMs: a.timeoutMs }))
      const s = await colab(['sessions'], { cwd: a.cwd, timeoutMs: 60_000 })
      r.text += `\n\n--- 关机后 colab sessions ---\n${asResult('', s).final}`
      return r
    },
  },
  {
    name: 'stop_all',
    group: '通用',
    summary: '批量关掉多台机器（传 sessions 列表，或传 all=true 关掉账号下所有在线会话），并核对 sessions 与余额。注意：关前确保结果已拉回',
    params: {
      sessions: true,
      all: { type: 'boolean', description: 'stop_all：true 关掉当前账号全部开着的 Colab 机器' },
    },
    timeoutMin: 10,
    prepare: (a) => {
      if (a.all) return {}
      if (!Array.isArray(a.sessions) || !a.sessions.length) return { error: '传 sessions 列表，或传 all=true' }
      for (const s of a.sessions) if (typeof s !== 'string' || !SESSION_RE.test(s)) return { error: `会话名不合规：${s}` }
      return {}
    },
    run: async (a) => {
      let targets = Array.isArray(a.sessions) ? [...new Set(a.sessions)] : []
      if (a.all) {
        const ls = await colab(['sessions'], { cwd: a.cwd, timeoutMs: 90_000 })
        if (ls.code !== 0) return asResult('colab sessions', ls)
        const matches = [...ls.stdout.matchAll(/^\[([^\]]+)\]\s+\S+\s*\|\s*Hardware:/gm)].map((m) => m[1])
        targets = [...new Set([...targets, ...matches])]
      }
      if (!targets.length) return { text: '当前没有开着的 Colab 会话，无需关机。', isError: false, final: '无在线会话' }
      const results = await Promise.all(
        targets.map(async (s) => ({ s, r: await colab(['stop', '-s', s], { cwd: a.cwd, timeoutMs: 180_000 }) }))
      )
      const failed = results.filter((x) => x.r.code !== 0 || x.r.timedOut)
      const check = await colab(['sessions'], { cwd: a.cwd, timeoutMs: 60_000 })
      const u = await colab(['usage'], { cwd: a.cwd, timeoutMs: 60_000 })
      const lines = results.map((x) => `[${x.s}] stop 退出码 ${x.r.code}\n${asResult('', x.r).final}`).join('\n\n')
      const text = [
        `批量关机（目标：${targets.join(', ')}）`,
        lines,
        `--- 关机后 colab sessions ---\n${asResult('', check).final}`,
        `--- 当前余额 ---\n${asResult('', u).final}`,
      ].join('\n\n')
      return { text, isError: failed.length > 0, final: text }
    },
  },
  {
    name: 'exec',
    group: '通用',
    summary: '在会话的内核里跑一段 Python（code）或一个本地 .py 文件（file）。长任务别在这里等：用 subprocess.Popen(..., start_new_session=True) 放后台、写日志，再用短的 exec 查日志',
    params: { session: true, code: true, file: true, execTimeoutSec: true, env: true },
    required: ['session'],
    timeoutMin: 65,
    prepare: (a) => {
      const e = needSession(a)
      if (e) return { error: e }
      if (!a.code === !a.file) return { error: 'code 和 file 二选一' }
      if (a.file && !existsSync(abs(a.cwd, a.file))) return { error: `找不到文件：${a.file}` }
      const t = a.execTimeoutSec ?? 30
      if (!(t > 0 && t <= 3600)) return { error: 'execTimeoutSec 要在 1～3600' }
      if (a.env && (typeof a.env !== 'object' || Array.isArray(a.env))) return { error: 'env 要是 {KEY: VALUE} 对象' }
      return { args: { timeoutMs: Math.max(a.timeoutMs || 0, (t + 120) * 1000) } }
    },
    run: async (a) => {
      const file = a.file ? abs(a.cwd, a.file) : writeTemp('exec.py', a.code)
      const args = ['exec', ...sArgs(a), '-f', file, '--timeout', String(a.execTimeoutSec ?? 30)]
      for (const [k, v] of Object.entries(a.env || {})) args.push('--env', `${k}=${v}`)
      return asResult(`colab exec -s ${a.session}`, await colab(args, { cwd: a.cwd, timeoutMs: a.timeoutMs }))
    },
  },
  {
    name: 'upload',
    group: '通用',
    summary: '把本地文件传到 VM（remote 写绝对路径，比如 /content/in/a.png）',
    params: { session: true, local: true, remote: true },
    required: ['session', 'local', 'remote'],
    timeoutMin: 30,
    prepare: (a) => {
      const e = needSession(a)
      if (e) return { error: e }
      if (!a.local || !a.remote) return { error: 'local、remote 都要给' }
      const p = abs(a.cwd, a.local)
      if (!existsSync(p) || !statSync(p).isFile()) return { error: `本地文件不在：${a.local}` }
      return {}
    },
    run: async (a) => asResult('colab upload', await colab(['upload', ...sArgs(a), abs(a.cwd, a.local), a.remote], { cwd: a.cwd, timeoutMs: a.timeoutMs })),
  },
  {
    name: 'download',
    group: '通用',
    summary: '把 VM 上的文件下载到本地',
    params: { session: true, remote: true, local: true },
    required: ['session', 'remote', 'local'],
    timeoutMin: 30,
    prepare: (a) => {
      const e = needSession(a)
      if (e) return { error: e }
      if (!a.local || !a.remote) return { error: 'local、remote 都要给' }
      return {}
    },
    run: async (a) => asResult('colab download', await colab(['download', ...sArgs(a), a.remote, abs(a.cwd, a.local)], { cwd: a.cwd, timeoutMs: a.timeoutMs })),
  },
  {
    name: 'ls',
    group: '通用',
    summary: '列 VM 上的目录（默认 /content）',
    params: { session: true, remote: true },
    required: ['session'],
    timeoutMin: 2,
    prepare: (a) => ({ error: needSession(a) }),
    run: async (a) => asResult('colab ls', await colab(['ls', ...sArgs(a), ...(a.remote ? [a.remote] : [])], { cwd: a.cwd, timeoutMs: a.timeoutMs })),
  },
  {
    name: 'rm',
    group: '通用',
    summary: '删 VM 上的一个文件',
    params: { session: true, remote: true },
    required: ['session', 'remote'],
    timeoutMin: 2,
    prepare: (a) => ({ error: needSession(a) || (a.remote ? null : 'remote 必填') }),
    run: async (a) => asResult('colab rm', await colab(['rm', ...sArgs(a), a.remote], { cwd: a.cwd, timeoutMs: a.timeoutMs })),
  },
  {
    name: 'log',
    group: '通用',
    summary: '看一个会话的历史日志（执行过什么、传过什么）；不给 session 就列出有日志的会话',
    params: { session: true, lines: true },
    timeoutMin: 2,
    run: async (a) => asResult('colab log', await colab(['log', ...(a.session ? sArgs(a) : []), ...(a.lines ? ['-n', String(a.lines)] : [])], { cwd: a.cwd, timeoutMs: a.timeoutMs })),
  },
  {
    name: 'restart_kernel',
    group: '通用',
    summary: '重启内核（exec 一直超时、内核卡死时用；后台用 start_new_session 起的进程不受影响）',
    params: { session: true },
    required: ['session'],
    timeoutMin: 3,
    prepare: (a) => ({ error: needSession(a) }),
    run: async (a) => asResult('colab restart-kernel', await colab(['restart-kernel', ...sArgs(a)], { cwd: a.cwd, timeoutMs: a.timeoutMs })),
  },
  {
    name: 'run',
    group: '通用',
    summary: '一次性任务：开一台新机器跑一个本地 .py，跑完（或脚本报错）自动释放。只适合能一口气跑完的脚本；timeoutMin 写死上限，到点本地停掉后会列出会话，留下的机器要手动 stop',
    params: { file: true, scriptArgs: true, gpu: true, timeoutMin: true },
    required: ['file'],
    timeoutMin: 60,
    prepare: (a) => {
      if (!a.file || !existsSync(abs(a.cwd, a.file))) return { error: `找不到脚本：${a.file}` }
      if (a.gpu && !GPUS.includes(a.gpu)) return { error: `gpu 只能是 ${GPUS.join('/')}` }
      return {}
    },
    run: async (a) => {
      const args = ['run', ...(a.gpu ? ['--gpu', a.gpu] : []), abs(a.cwd, a.file), ...(a.scriptArgs || []).map(String)]
      const r = asResult('colab run', await colab(args, { cwd: a.cwd, timeoutMs: a.timeoutMs }))
      if (r.isError) {
        const s = await colab(['sessions'], { cwd: a.cwd, timeoutMs: 60_000 })
        r.text += `\n\n--- 现在开着的会话（有这次留下的就 stop 掉）---\n${asResult('', s).final}`
      }
      return r
    },
  },
]
