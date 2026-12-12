#!/usr/bin/env node
/** 打开任务看板：没在跑就先在后台起 server.mjs，再用默认浏览器打开。菜单栏的"打开任务看板"调这个。 */
import { spawn, execFile } from 'node:child_process'
import { openSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const port = Number(process.env.AI_BOARD_PORT || 7312)
const url = `http://127.0.0.1:${port}/`
// 新版看板才有 /api/ai-team/health；旧版看板进程只答得上 /api/jobs
const up = async () => { try { return (await fetch(`${url}api/ai-team/health`, { signal: AbortSignal.timeout(1500) })).ok } catch { return false } }
const listening = async () => { try { await fetch(`${url}api/jobs`, { signal: AbortSignal.timeout(1500) }); return true } catch { return false } }

// 端口被旧版看板（或别的进程）占着：不杀不认识的进程，直接打开网址
if (!(await up()) && !(await listening())) {
  const logDir = join(homedir(), 'Library/Logs')
  mkdirSync(logDir, { recursive: true })
  const log = openSync(join(logDir, 'ai-jobs-board.log'), 'a')
  spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url)), '--port', String(port)], { detached: true, stdio: ['ignore', log, log] }).unref()
  for (let i = 0; i < 30 && !(await up()); i++) await new Promise((r) => setTimeout(r, 200))
}
if (!process.argv.includes('--no-browser')) execFile('/usr/bin/open', [url])
