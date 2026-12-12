#!/usr/bin/env node
// 首次安装：按本副本的实际位置生成两份 MCP 登记文件，只写本地文件，不注册任何服务。
//   global-mcp.json               只含 ai-team（给 register-global.mjs 登记到 Claude Code 用）
//   meeting-room/bridges-mcp.json 会议室动手成员要用的六个桥（meeting-room/src/bridges.mjs）
// 跑法：node setup.mjs   已存在的文件一律不覆盖，要重新生成请先自己删掉
import { existsSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const node = process.execPath
const server = (rel, env) => ({ command: node, args: [join(root, rel)], ...(env ? { env } : {}) })

const files = [
  {
    path: join(root, 'global-mcp.json'),
    servers: { 'ai-team': server('ai-team-mcp/server.mjs', { AI_BRIDGE_ROOTS: '1' }) },
  },
  {
    path: join(root, 'meeting-room', 'bridges-mcp.json'),
    servers: {
      codex: server('codex-mcp/server.mjs'),
      dsh: server('dsh-mcp/server.mjs'),
      'gemini-image': server('gemini-mcp/image-server.mjs'),
      'codex-image': server('codex-mcp/image-server.mjs'),
      grok: server('grok-mcp/server.mjs'),
      'gemini-audit': server('gemini-mcp/audit-server.mjs'),
    },
  },
]

let failed = false
for (const { path, servers } of files) {
  for (const [name, s] of Object.entries(servers)) {
    if (!existsSync(s.args[0])) console.warn(`提醒：${name} 的脚本不存在：${s.args[0]}`)
  }
  try {
    writeFileSync(path, JSON.stringify({ mcpServers: servers }, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    console.log(`已生成 ${path}`)
  } catch (e) {
    if (e.code === 'EEXIST') console.log(`已存在，跳过（不覆盖）：${path}`)
    else { failed = true; console.error(`生成失败 ${path}：${e.code || e.message}`) }
  }
}
if (failed) process.exitCode = 1
