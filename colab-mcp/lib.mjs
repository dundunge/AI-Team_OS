// colab-mcp 的公用小工具：找命令、跑子进程（带超时、进任务日志）、解析路径。
// 动作模块（actions/*.mjs）只从这里拿东西，不直接碰 ../mcp-jobs/jobs.mjs。
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnLogged, stopChild, setProgressNote, jobCancelled, currentJobDir } from '../mcp-jobs/jobs.mjs'

export { setProgressNote, jobCancelled, currentJobDir }

export const HERE = dirname(fileURLToPath(import.meta.url))
export const TRELLIS_DIR = join(HERE, 'trellis')
export const PIPELINES_DIR = join(HERE, 'pipelines')

// 跨模态生图/生视频/生音频共用的自定义参数定义（保持同一引用，避免 server.mjs 合并属性时冲突）
export const MEDIA_PARAMS = {
  prompt: { type: 'string', description: 'image_make_batch / video_make_batch：正向提示词（中英文皆可）' },
  width: { type: 'integer', description: 'image_make_batch / video_make_batch：输出宽度（像素，16 的倍数；生图默认 1024，H3 视频默认 1376）' },
  height: { type: 'integer', description: 'image_make_batch / video_make_batch：输出高度（像素，16 的倍数；生图默认 1024，H3 视频默认 768）' },
  steps: { type: 'integer', description: 'image / video / audio make_batch：采样推理步数（不填按各模型最优默认）' },
  cfg: { type: 'number', description: 'image / video / audio make_batch：引导强度 CFG（不填按各模型默认）' },
}

const firstExisting = (...ps) => ps.find((p) => p && existsSync(p))
/** colab 命令行：$COLAB_BIN，否则 ~/.local/bin/colab，否则交给 PATH */
export const COLAB = firstExisting(process.env.COLAB_BIN, join(homedir(), '.local/bin/colab')) || 'colab'
/** 本地 python：$COLAB_PYTHON，否则 macOS 自带的 /usr/bin/python3（带 Pillow），否则 PATH 里的 python3 */
export const PYTHON = firstExisting(process.env.COLAB_PYTHON, '/usr/bin/python3') || 'python3'

const OUTPUT_LIMIT = 400_000
// colab 每条命令开头都会打这几行版本提示，结果里去掉
const NOISE = /^\[colab\] (A new version of Colab CLI|Run 'colab update'|To silence this check)/

export function cleanOutput(s) {
  return String(s || '').split('\n').filter((l) => !NOISE.test(l)).join('\n').trim()
}

/** 相对路径按 cwd 解析 */
export function abs(cwd, p) {
  return isAbsolute(p) ? p : resolve(cwd, p)
}

/** 把一段代码写进任务目录（或临时目录）里的文件，返回路径 */
export function writeTemp(name, content) {
  const dir = currentJobDir() || mkdtempSync(join(tmpdir(), 'colab-mcp-'))
  const p = join(dir, name)
  writeFileSync(p, content)
  return p
}

/**
 * 跑一个本地命令，等它结束。输出同时写进任务的 stdout.log（spawnLogged 做的），所以菜单栏、watch.mjs 能看到进度。
 * 返回 { code, stdout, stderr, timedOut }。超时：TERM 整个进程组，5 秒后 KILL。
 */
export function runCmd(cmd, args, { cwd, env = {}, timeoutMs = 10 * 60_000 } = {}) {
  return new Promise((done0) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let child
    const done = (r) => { if (settled) return; settled = true; clearTimeout(timer); done0(r) }
    try {
      child = spawnLogged(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONUNBUFFERED: '1', ...env } })
    } catch (e) {
      return done0({ code: -1, stdout: '', stderr: String(e?.message || e), timedOut: false })
    }
    child.stdout.on('data', (c) => { stdout += c; if (stdout.length > OUTPUT_LIMIT) stdout = stdout.slice(-OUTPUT_LIMIT) })
    child.stderr.on('data', (c) => { stderr += c; if (stderr.length > OUTPUT_LIMIT) stderr = stderr.slice(-OUTPUT_LIMIT) })
    const timer = setTimeout(() => {
      timedOut = true
      stopChild(child, () => done({ code: null, stdout, stderr: `${stderr}\n(子进程 KILL 后仍未退出，不再等)`, timedOut }))
    }, timeoutMs)
    child.on('close', (code) => done({ code, stdout, stderr, timedOut }))
    child.on('error', (e) => done({ code: -1, stdout, stderr: `${stderr}\n${e}`, timedOut }))
  })
}

/** 跑 colab 子命令 */
export function colab(args, opts) {
  return runCmd(COLAB, args, opts)
}

/** 常用的结果包装：退出码非 0 或超时就是 isError */
export function asResult(title, r, { tail = 12_000 } = {}) {
  const out = cleanOutput(r.stdout)
  const err = cleanOutput(r.stderr)
  const body = [out, err && `--- stderr ---\n${err}`].filter(Boolean).join('\n\n')
  const cut = body.length > tail ? `…（前面省略 ${body.length - tail} 字，完整输出见任务目录 stdout.log）\n${body.slice(-tail)}` : body
  const head = r.timedOut ? `${title}：超时被停掉` : `${title}：退出码 ${r.code}`
  return { text: `${head}\n\n${cut || '(没有输出)'}`, isError: r.timedOut || r.code !== 0, final: cut }
}

/** 会话名的规矩和 colab_queue.py 一致 */
export const SESSION_RE = /^[A-Za-z0-9_.-]+$/
export const GPUS = ['T4', 'L4', 'G4', 'A100', 'H100']
