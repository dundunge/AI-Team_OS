#!/usr/bin/env node
/**
 * 看板演示：在临时目录造一个"在跑"的假 codex 任务和一个 colab 任务，一步一步往日志里写，
 * 再起看板（只看这个临时目录）。不碰真实任务。
 *
 *   node board/demo.mjs [--port 7313]
 */
import { mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { handler, configure } from './server.mjs'

const port = Number(process.argv[process.argv.indexOf('--port') + 1] || 7313) || 7313
const root = join(tmpdir(), 'ai-jobs-board-demo', 'demo项目', 'tmp', 'ai-jobs')
rmSync(join(tmpdir(), 'ai-jobs-board-demo'), { recursive: true, force: true })
const stamp = (d = new Date()) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${d.toTimeString().slice(0, 8).replace(/:/g, '')}`

function job(id, args, title) {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  const now = new Date().toISOString()
  const st = { id, bridge: id.split('-')[0], state: 'running', title, createdAt: now, startedAt: now, progress: { lastActivityAt: now, note: '' } }
  writeFileSync(join(dir, 'job.json'), JSON.stringify({ id, args }))
  writeFileSync(join(dir, 'status.json'), JSON.stringify(st))
  writeFileSync(join(dir, 'stdout.log'), '')
  return {
    dir,
    line: (o) => { appendFileSync(join(dir, 'stdout.log'), `${typeof o === 'string' ? o : JSON.stringify(o)}\n`); st.progress.lastActivityAt = new Date().toISOString(); writeFileSync(join(dir, 'status.json'), JSON.stringify(st)) },
    finish: (state, text) => { st.state = state; st.endedAt = new Date().toISOString(); writeFileSync(join(dir, 'status.json'), JSON.stringify(st)); writeFileSync(join(dir, 'result.json'), JSON.stringify({ text, isError: state !== 'done' })) },
  }
}

const codex = job(`codex-${stamp()}-a1b2c3`, { task: 'FIX7 把 worker 的超时处理改成先发 SIGTERM，10 秒后再 SIGKILL，并补测试。', cwd: '/demo', sandbox: 'workspace-write', model: 'gpt-6.2-sol' }, 'FIX7 超时处理')
const colab = job(`colab-${stamp()}-d4e5f6`, { action: 'trellis_status', cwd: '/demo', batch: 'props_v3' }, '')
const script = [
  () => codex.line({ type: 'item.completed', item: { type: 'agent_message', text: '先看 worker 现在怎么处理超时。' } }),
  () => codex.line({ type: 'item.started', item: { type: 'command_execution', command: '/bin/zsh -lc "rg -n \'SIGKILL|timeout\' mcp-jobs/jobs.mjs"' } }),
  () => colab.line('[2026-11-20 07:00:01] 排队 3｜在跑 1｜完成 2'),
  () => codex.line({ type: 'item.completed', item: { type: 'reasoning', text: '超时直接 SIGKILL，子进程来不及清理临时文件。改成两段式。' } }),
  () => codex.line({ type: 'item.started', item: { type: 'command_execution', command: '/bin/zsh -lc "sed -n \'300,360p\' mcp-jobs/jobs.mjs"' } }),
  () => codex.line({ type: 'item.completed', item: { type: 'file_change', changes: [{ kind: 'update', path: '/demo/mcp-jobs/jobs.mjs' }] } }),
  () => colab.line('[2026-11-20 07:00:09] 排队 2｜在跑 1｜完成 3'),
  () => codex.line({ type: 'item.started', item: { type: 'command_execution', command: '/bin/zsh -lc "node --test mcp-jobs/test/"' } }),
  () => codex.line({ type: 'item.completed', item: { type: 'command_execution', exit_code: 1 } }),
  () => codex.line({ type: 'item.completed', item: { type: 'agent_message', text: '有一条测试没过：等待时间写死了 5 秒。改成读配置再跑一次。' } }),
  () => codex.line({ type: 'item.completed', item: { type: 'file_change', changes: [{ kind: 'update', path: '/demo/mcp-jobs/test/jobs.test.mjs' }] } }),
  () => codex.line({ type: 'item.started', item: { type: 'command_execution', command: '/bin/zsh -lc "node --test mcp-jobs/test/"' } }),
  () => colab.line('[2026-11-20 07:00:20] 排队 0｜在跑 0｜完成 6'),
  () => colab.finish('done', '[colab trellis_status]\n排队 0｜在跑 0｜完成 6'),
  () => codex.line({ type: 'turn.completed', usage: { output_tokens: 4210 } }),
  () => codex.finish('done', '## Codex final message\n改好了：\n\n- `mcp-jobs/jobs.mjs`：超时先 **SIGTERM**，10 秒后还在才 SIGKILL。\n- `mcp-jobs/test/jobs.test.mjs`：补了两段式超时的用例。\n\n| 测试 | 结果 |\n|---|---|\n| jobs.test | 5/5 |'),
]
let i = 0
const timer = setInterval(() => { if (i < script.length) script[i++](); else clearInterval(timer) }, Number(process.env.DEMO_STEP_MS || 3000))

// 只看演示目录：把 roots 换成它
configure({ roots: [root], discover: false })
createServer(handler).listen(port, '127.0.0.1', () => console.log(`看板演示：http://127.0.0.1:${port}（任务目录 ${root}）`))
