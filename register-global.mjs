#!/usr/bin/env node
// 把 global-mcp.json 里的服务登记成 Claude Code 的用户级（全局）MCP。只添加，不删除、不覆盖任何已有服务。
// 跑法：node register-global.mjs          只预览将登记的服务名称，不调用 claude
//       node register-global.mjs --apply  真的登记（claude 取 CLAUDE_CLI_PATH，否则在 PATH 里找）
import { execFileSync } from 'node:child_process'
import { accessSync, constants, readFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const configFile = fileURLToPath(new URL('./global-mcp.json', import.meta.url))
let conf
try { conf = JSON.parse(readFileSync(configFile, 'utf8')) } catch (e) {
  console.error(`读不出 ${configFile}（${e.code || 'JSON 格式不对'}），先跑 node setup.mjs`)
  process.exit(1)
}
const servers = Object.entries(conf.mcpServers || {})
const apply = process.argv.includes('--apply')

if (!apply) {
  console.log(`预览（加 --apply 才会登记）：${servers.map(([name]) => name).join(', ') || '（无）'}`)
  process.exit(0)
}

const findClaude = () => {
  if (process.env.CLAUDE_CLI_PATH) return process.env.CLAUDE_CLI_PATH
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue
    const bin = join(dir, 'claude')
    try { accessSync(bin, constants.X_OK); return bin } catch {}
  }
  return null
}
const claudeBin = findClaude()
if (!claudeBin) {
  console.error('找不到 claude：设置 CLAUDE_CLI_PATH 或把 claude 放进 PATH')
  process.exit(1)
}

// 出错信息里可能回显登记内容，把 JSON 和其中的 env 值都抹掉再打印
const redact = (text, server, json) => {
  let out = text.split(json).join('***')
  for (const v of Object.values(server.env || {})) if (String(v).length >= 4) out = out.split(String(v)).join('***')
  return out
}

for (const [name, server] of servers) {
  const json = JSON.stringify(server)
  try {
    execFileSync(claudeBin, ['mcp', 'add-json', '--scope', 'user', name, json], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
    console.log(`${name}: 已登记`)
  } catch (e) {
    process.exitCode = 1
    const why = redact(String(e.stderr || e.stdout || '').trim().split('\n')[0] || `退出码 ${e.status ?? e.code}`, server, json)
    console.error(`${name}: 登记失败（已存在的不会被覆盖）：${why}`)
  }
}
