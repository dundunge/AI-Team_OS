// 图转 3D：TRELLIS 第一版（microsoft/TRELLIS-image-large，MIT，公开权重）在 Colab GPU 上排队跑。
// 底层单机脚本 ../trellis/colab_queue.py 保持原样兼容单元测试；本层额外支持多机并行分片（machines / sessions）。
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { abs, asResult, PYTHON, runCmd, SESSION_RE, TRELLIS_DIR } from '../lib.mjs'

const QUEUE = join(TRELLIS_DIR, 'colab_queue.py')
const TRELLIS_GPUS = ['L4', 'A100', 'H100']

function queue(a, sessionName, sub, extra = [], timeoutMs = a.timeoutMs) {
  const args = [QUEUE, '-s', sessionName, sub, ...extra]
  return runCmd(PYTHON, args, { cwd: a.cwd, env: { CQ_ROOT: a.cwd }, timeoutMs })
}

const sessionOk = (a) => {
  if (a.session !== undefined && !SESSION_RE.test(a.session)) return 'session 只许字母、数字和 _ . -'
  if (a.sessions !== undefined) {
    if (!Array.isArray(a.sessions) || !a.sessions.length) return 'sessions 必须是非空字符串数组'
    for (const s of a.sessions) if (typeof s !== 'string' || !SESSION_RE.test(s)) return `sessions 里有不合规名字：${s}`
  }
  if (a.machines !== undefined && !(Number.isInteger(a.machines) && a.machines >= 1 && a.machines <= 10)) {
    return 'machines 需为 1～10 的整数'
  }
  return null
}

const batchOk = (a, mustExist = true) => {
  if (!a.batch) return 'batch 必填（批次目录，比如 tmp/建模批次/B3_吹风机）'
  if (mustExist && !existsSync(abs(a.cwd, a.batch))) return `批次目录不在：${a.batch}`
  return null
}

function readBatchSessions(batchDir) {
  try {
    const p = join(batchDir, '.sessions.json')
    if (!existsSync(p)) return []
    const obj = JSON.parse(readFileSync(p, 'utf8'))
    const arr = Array.isArray(obj) ? obj : obj?.sessions
    return Array.isArray(arr) ? arr.filter((s) => typeof s === 'string' && SESSION_RE.test(s)) : []
  } catch {
    return []
  }
}

function resolveSessions(a, { forUp = false } = {}) {
  if (Array.isArray(a.sessions) && a.sessions.length) return [...new Set(a.sessions)]
  const base = a.session || 'trellis'
  if (a.machines && a.machines > 1) {
    return Array.from({ length: a.machines }, (_, i) => `${base}-${i + 1}`)
  }
  if (!forUp && !a.session && a.batch) {
    const saved = readBatchSessions(abs(a.cwd, a.batch))
    if (saved.length) return saved
  }
  return [base]
}

function shardBatchDir(batchDir, sess) {
  return join(batchDir, '.shards', sess, basename(batchDir))
}

function syncDirChildren(srcDir, dstDir) {
  if (!existsSync(srcDir)) return 0
  mkdirSync(dstDir, { recursive: true })
  let n = 0
  for (const name of readdirSync(srcDir)) {
    if (name.startsWith('.') || name.endsWith('.partial')) continue
    const sp = join(srcDir, name)
    if (!statSync(sp).isDirectory()) continue
    const dp = join(dstDir, name)
    rmSync(dp, { recursive: true, force: true })
    cpSync(sp, dp, { recursive: true })
    n++
  }
  return n
}

const num = (v, d) => String(v ?? d)

export default [
  {
    name: 'trellis_up',
    group: '图转3D',
    summary: '开 1 台或多台（machines / sessions）GPU 机器（默认 L4）、装 TRELLIS 环境并拉起排队工人。默认允许最多 5 台并存（maxMachines 可调）。用完务必调 trellis_down',
    params: {
      session: true,
      sessions: true,
      machines: true,
      gpu: { type: 'string', enum: TRELLIS_GPUS, description: 'trellis_up：L4（默认）/A100/H100' },
      maxMachines: true,
    },
    timeoutMin: 90,
    prepare: (a) => ({ error: sessionOk(a) }),
    run: async (a) => {
      const targets = resolveSessions(a, { forUp: true })
      const maxM = Math.max(a.maxMachines ?? 5, targets.length)
      const extra = [...(a.gpu ? ['--gpu', a.gpu] : []), '--max-machines', String(maxM)]
      if (targets.length === 1) {
        return asResult('trellis up', await queue(a, targets[0], 'up', extra))
      }
      const rs = await Promise.all(targets.map(async (s) => ({ s, r: asResult(`trellis up [${s}]`, await queue(a, s, 'up', extra)) })))
      const text = rs.map((x) => x.r.text).join('\n\n')
      return { text, isError: rs.some((x) => x.r.isError), final: text }
    },
  },
  {
    name: 'trellis_push',
    group: '图转3D',
    summary: '把 <batch>/jobs/ 下每件推进队列；多机（sessions 或 machines>1）时自动均匀分片并发推入各台机器并记入 <batch>/.sessions.json',
    params: { session: true, sessions: true, machines: true, batch: true },
    required: ['batch'],
    timeoutMin: 30,
    prepare: (a) => ({ error: sessionOk(a) || batchOk(a) }),
    run: async (a) => {
      const batchDir = abs(a.cwd, a.batch)
      const targets = resolveSessions(a)
      if (targets.length === 1) {
        writeFileSync(join(batchDir, '.sessions.json'), JSON.stringify({ kind: 'trellis', sessions: targets }, null, 2))
        return asResult('trellis push', await queue(a, targets[0], 'push', [batchDir]))
      }
      const jobsDir = join(batchDir, 'jobs')
      if (!existsSync(jobsDir)) return { text: `${jobsDir} 不存在`, isError: true, final: `${jobsDir} 不存在` }
      const jobIds = readdirSync(jobsDir).filter((n) => !n.startsWith('.') && statSync(join(jobsDir, n)).isDirectory()).sort()
      for (const s of targets) {
        const sb = shardBatchDir(batchDir, s)
        rmSync(join(sb, 'jobs'), { recursive: true, force: true })
        mkdirSync(join(sb, 'jobs'), { recursive: true })
      }
      jobIds.forEach((jid, idx) => {
        const s = targets[idx % targets.length]
        const sb = shardBatchDir(batchDir, s)
        cpSync(join(jobsDir, jid), join(sb, 'jobs', jid), { recursive: true })
      })
      writeFileSync(join(batchDir, '.sessions.json'), JSON.stringify({ kind: 'trellis', sessions: targets }, null, 2))
      const rs = await Promise.all(
        targets.map(async (s) => ({ s, r: asResult(`trellis push [${s}]`, await queue(a, s, 'push', [shardBatchDir(batchDir, s)])) }))
      )
      const text = rs.map((x) => x.r.text).join('\n\n')
      return { text, isError: rs.some((x) => x.r.isError), final: text }
    },
  },
  {
    name: 'trellis_status',
    group: '图转3D',
    summary: '查看单机或多机集群的会话、环境、工人、排队/在跑/做完/失败件数、心跳与余额；最后一行“排队 0｜在跑 0”即全部完成',
    params: { session: true, sessions: true, machines: true, batch: true },
    timeoutMin: 5,
    prepare: (a) => ({ error: sessionOk(a) || (a.batch ? batchOk(a) : null) }),
    run: async (a) => {
      const targets = resolveSessions(a)
      if (targets.length === 1) {
        return asResult('trellis status', await queue(a, targets[0], 'status'), { tail: 6000 })
      }
      const rs = await Promise.all(targets.map(async (s) => ({ s, raw: await queue(a, s, 'status') })))
      let q = 0, r = 0, d = 0, f = 0
      const blocks = rs.map(({ s, raw }) => {
        const wrapped = asResult(`trellis status [${s}]`, raw, { tail: 3000 })
        const m = wrapped.final.match(/排队\s*(\d+)｜在跑\s*(\d+)｜做完\s*(\d+)｜失败\s*(\d+)/)
        if (m) { q += Number(m[1]); r += Number(m[2]); d += Number(m[3]); f += Number(m[4]) }
        return wrapped.text
      })
      const summary = `集群 ${targets.length} 台｜排队 ${q}｜在跑 ${r}｜做完 ${d}｜失败 ${f}`
      const text = [...blocks, summary].join('\n\n')
      return { text, isError: rs.every((x) => x.raw.code !== 0), final: text }
    },
  },
  {
    name: 'trellis_pull',
    group: '图转3D',
    summary: '从单机或多机集群拉回做完的件到 <batch>/out/<id>/、失败日志到 <batch>/failed/<id>/，并统一重拼 <batch>/sheet.png',
    params: { session: true, sessions: true, machines: true, batch: true },
    required: ['batch'],
    timeoutMin: 60,
    prepare: (a) => ({ error: sessionOk(a) || batchOk(a) }),
    run: async (a) => {
      const batchDir = abs(a.cwd, a.batch)
      const targets = resolveSessions(a)
      if (targets.length === 1 && !existsSync(shardBatchDir(batchDir, targets[0]))) {
        return asResult('trellis pull', await queue(a, targets[0], 'pull', [batchDir]))
      }
      const rs = await Promise.all(
        targets.map(async (s) => {
          const sb = existsSync(shardBatchDir(batchDir, s)) ? shardBatchDir(batchDir, s) : batchDir
          const raw = await queue(a, s, 'pull', [sb])
          if (sb !== batchDir) {
            syncDirChildren(join(sb, 'out'), join(batchDir, 'out'))
            syncDirChildren(join(sb, 'failed'), join(batchDir, 'failed'))
          }
          return { s, raw, res: asResult(`trellis pull [${s}]`, raw) }
        })
      )
      const sh = await queue(a, targets[0], 'sheet', [batchDir], 5 * 60_000)
      const text = [...rs.map((x) => x.res.text), asResult('合并总表 sheet', sh).text].join('\n\n')
      const hardErr = rs.some((x) => x.raw.code !== 0 && x.raw.code !== 2)
      return { text, isError: hardErr, final: text }
    },
  },
  {
    name: 'trellis_sheet',
    group: '图转3D',
    summary: '只重拼 <batch>/sheet.png（不连机器）',
    params: { batch: true },
    required: ['batch'],
    timeoutMin: 5,
    prepare: (a) => ({ error: batchOk(a) }),
    run: async (a) => asResult('trellis sheet', await queue(a, 'trellis', 'sheet', [abs(a.cwd, a.batch)])),
  },
  {
    name: 'trellis_down',
    group: '图转3D',
    summary: '关掉单台或多台机器并核对 colab sessions，报开机时长与耗费单位。给 batch 时先 pull，pull 出错则拒绝关机防丢结果（force=true 可跳过）',
    params: { session: true, sessions: true, machines: true, batch: true, force: true },
    timeoutMin: 70,
    prepare: (a) => ({ error: sessionOk(a) || (a.batch ? batchOk(a) : null) }),
    run: async (a) => {
      const targets = resolveSessions(a)
      let pre = ''
      if (a.batch && !a.force) {
        const batchDir = abs(a.cwd, a.batch)
        const pulls = await Promise.all(
          targets.map(async (s) => {
            const sb = existsSync(shardBatchDir(batchDir, s)) ? shardBatchDir(batchDir, s) : batchDir
            const raw = await queue(a, s, 'pull', [sb], 60 * 60_000)
            if (sb !== batchDir) {
              syncDirChildren(join(sb, 'out'), join(batchDir, 'out'))
              syncDirChildren(join(sb, 'failed'), join(batchDir, 'failed'))
            }
            return { s, raw, p: asResult(`关机前 pull [${s}]`, raw) }
          })
        )
        if (pulls.every((x) => x.raw.code === 2)) {
          return { text: `会话 ${targets.join(', ')} 均已下线，无需关机。`, isError: false, final: '已下线' }
        }
        const failedPull = pulls.find((x) => x.raw.code !== 0 && x.raw.code !== 2)
        if (failedPull) {
          return { ...failedPull.p, text: `${failedPull.p.text}\n\n未关机：${failedPull.s} 的 pull 出错，请先排查或传 force=true。` }
        }
        if (targets.length > 1) await queue(a, targets[0], 'sheet', [batchDir], 5 * 60_000)
        pre = pulls.map((x) => x.p.text).join('\n\n') + '\n\n'
      }
      const downs = await Promise.all(
        targets.map(async (s) => ({ s, raw: await queue(a, s, 'down', [], 10 * 60_000) }))
      )
      const text = pre + downs.map((x) => asResult(`trellis down [${x.s}]`, x.raw).text).join('\n\n')
      const err = downs.some((x) => x.raw.code !== 0 && x.raw.code !== 2)
      return { text, isError: err, final: text }
    },
  },
  {
    name: 'trellis_guard_start',
    group: '图转3D',
    summary: '为单机或多机每台起独立 macOS launchd 看门进程：空闲满 idleMin（默认 15）分钟或开机满 maxHours（默认 4）小时自动关机',
    params: { session: true, sessions: true, machines: true, batch: true, idleMin: true, maxHours: true, jobTimeoutMin: true },
    timeoutMin: 3,
    prepare: (a) => ({ error: sessionOk(a) || (a.batch ? batchOk(a) : null) }),
    run: async (a) => {
      const targets = resolveSessions(a)
      const gArgs = ['--idle-min', num(a.idleMin, 15), '--max-hours', num(a.maxHours, 4), '--job-timeout-min', num(a.jobTimeoutMin, 60)]
      const rs = await Promise.all(targets.map(async (s) => asResult(`guard-start [${s}]`, await queue(a, s, 'guard-start', gArgs))))
      const text = rs.map((r) => r.text).join('\n\n')
      return { text, isError: rs.some((r) => r.isError), final: text }
    },
  },
  {
    name: 'trellis_guard_stop',
    group: '图转3D',
    summary: '停掉单机或多机的看门进程（不关机）',
    params: { session: true, sessions: true, machines: true, batch: true },
    timeoutMin: 3,
    prepare: (a) => ({ error: sessionOk(a) || (a.batch ? batchOk(a) : null) }),
    run: async (a) => {
      const targets = resolveSessions(a)
      const rs = await Promise.all(targets.map(async (s) => asResult(`guard-stop [${s}]`, await queue(a, s, 'guard-stop'))))
      const text = rs.map((r) => r.text).join('\n\n')
      return { text, isError: rs.some((r) => r.isError), final: text }
    },
  },
  {
    name: 'trellis_restart_worker',
    group: '图转3D',
    summary: '改了 trellis/colab/queue_worker.py 后用：旧工人做完手上这件退出，再按新脚本拉起（不要 pkill）',
    params: { session: true, waitMin: true },
    timeoutMin: 45,
    prepare: (a) => ({ error: sessionOk(a) }),
    run: async (a) => asResult('trellis restart-worker', await queue(a, a.session || 'trellis', 'restart-worker', a.waitMin ? ['--wait-min', String(a.waitMin)] : [])),
  },
  {
    name: 'trellis_make_batch',
    group: '图转3D',
    summary: '建一件：把 1～4 张视角图拷进 <batch>/jobs/<id>/ 并写 job.json。id 只许小写字母、数字、下划线。2～4 张走多图模式。同 id 已存在就拒绝',
    params: { batch: true, id: true, images: true, seeds: true, params: true },
    required: ['batch', 'id', 'images'],
    timeoutMin: 2,
    prepare: (a) => {
      if (!a.batch) return { error: 'batch 必填' }
      if (!Array.isArray(a.images) || !a.images.length) return { error: 'images 要 1～4 张图的路径' }
      return {}
    },
    run: async (a) => {
      const args = [join(TRELLIS_DIR, 'make_batch.py'), abs(a.cwd, a.batch), String(a.id), ...a.images.map((p) => abs(a.cwd, p))]
      if (Array.isArray(a.seeds) && a.seeds.length) args.push('--seeds', ...a.seeds.map(String))
      for (const [k, v] of Object.entries(a.params || {})) args.push('--param', `${k}=${v}`)
      return asResult('trellis make_batch', await runCmd(PYTHON, args, { cwd: a.cwd, timeoutMs: a.timeoutMs }))
    },
  },
  {
    name: 'trellis_split_grid',
    group: '图转3D',
    summary: '把一张 2×2 四视角图（左上正、右上右侧、左下背、右下斜前上）裁成四张，按物体框裁、补成正方形白底，存进 outDir（front/side/back/34.png）',
    params: { image: true, outDir: true, names: true, pad: true },
    required: ['image', 'outDir'],
    timeoutMin: 2,
    prepare: (a) => {
      const p = a.image && abs(a.cwd, a.image)
      if (!p || !existsSync(p) || !statSync(p).isFile()) return { error: `找不到图：${a.image}` }
      if (!a.outDir) return { error: 'outDir 必填' }
      if (a.names && (!Array.isArray(a.names) || a.names.length !== 4)) return { error: 'names 要 4 个' }
      return {}
    },
    run: async (a) => {
      const args = [join(TRELLIS_DIR, 'split_grid.py'), abs(a.cwd, a.image), abs(a.cwd, a.outDir)]
      if (a.names) args.push('--names', ...a.names.map(String))
      if (a.pad !== undefined) args.push('--pad', String(a.pad))
      return asResult('trellis split_grid', await runCmd(PYTHON, args, { cwd: a.cwd, timeoutMs: a.timeoutMs }))
    },
  },
  {
    name: 'trellis_selftest',
    group: '图转3D',
    summary: '跑本地单元测试（不开机，十几秒）。改了 trellis/ 里的脚本后跑',
    params: {},
    timeoutMin: 5,
    run: async (a) => asResult('trellis selftest', await runCmd(PYTHON, ['-m', 'unittest', 'test_cq1c', 'test_cq2'], { cwd: join(TRELLIS_DIR, 'tests'), timeoutMs: a.timeoutMs })),
  },
]
