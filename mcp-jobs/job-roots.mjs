/**
 * 找所有项目的任务目录、列出里面的任务。菜单栏（swiftbar/）、看板（board/）、watch.mjs 共用。
 *
 * 任务目录来自三处取并集：
 *   - 环境变量 AI_JOBS_DIR；
 *   - 桥启动时登记的 ~/Library/Caches/ai-jobs-bar/roots.json（jobs.mjs runBridge，临时目录不登记）；
 *   - ~/.claude.json 里各项目下存在的 tmp/ai-jobs。
 * 任务按目录名认（<前缀>-YYYYMMDD-HHMMSS-<6 位十六进制>），不再列前缀清单：
 * 以前的清单漏过 vertex，新桥也会漏。
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'

export const ROOTS_REG = join(homedir(), 'Library/Caches/ai-jobs-bar/roots.json')
export const JOB_ID = /^[a-z]+-\d{8}-\d{6}-[0-9a-f]{6}$/

/** extra：额外的任务目录；discover=false 只用 extra（测试用） */
export function findRoots({ extra = [], discover = true } = {}) {
  const roots = new Set()
  const add = (p) => { try { if (p && existsSync(p)) roots.add(resolve(p)) } catch {} }
  for (const p of extra) add(p)
  if (!discover) return [...roots]
  add(process.env.AI_JOBS_DIR)
  try { for (const p of JSON.parse(readFileSync(ROOTS_REG, 'utf8'))) add(p) } catch {}
  try {
    for (const p of Object.keys(JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8')).projects || {})) {
      if (!p.startsWith('/Volumes/')) add(join(p, 'tmp/ai-jobs'))
    }
  } catch {}
  return [...roots]
}

export function listJobIds(root) {
  try { return readdirSync(root).filter((d) => JOB_ID.test(d)) } catch { return [] }
}

export const bridgeOf = (id) => String(id).split('-')[0]

/** <项目>/tmp/ai-jobs、<项目>/work/ai-jobs 显示成"项目"；别的位置显示目录名 */
export const projectOf = (root) => (basename(root) === 'ai-jobs' && /^(tmp|work)$/.test(basename(dirname(root))) ? basename(dirname(dirname(root))) : basename(root))
