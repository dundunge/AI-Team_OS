// 离线测试 setup.mjs 与 register-global.mjs：全部在带空格的临时目录里用假配置、假 claude 跑，不碰真实环境。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..')
const SECRET = 'sk-' + 'fixture'.repeat(4) + '11'
const SCRIPTS = ['ai-team-mcp/server.mjs', 'codex-mcp/server.mjs', 'dsh-mcp/server.mjs', 'gemini-mcp/image-server.mjs',
  'codex-mcp/image-server.mjs', 'grok-mcp/server.mjs', 'gemini-mcp/audit-server.mjs']

function sandbox(t) {
  const root = join(realpathSync(mkdtempSync(join(tmpdir(), 'ai team setup '))), 'open source copy')
  t.after(() => rmSync(dirname(root), { recursive: true, force: true }))
  for (const rel of SCRIPTS) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), '') }
  mkdirSync(join(root, 'meeting-room'), { recursive: true })
  for (const f of ['setup.mjs', 'register-global.mjs']) copyFileSync(join(repo, f), join(root, f))
  return root
}
// 假 claude：把参数记下来；FAIL=1 时把参数回显到 stderr 并失败
function fakeClaude(dir) {
  const bin = join(dir, 'bin dir', 'claude')
  mkdirSync(dirname(bin), { recursive: true })
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" >> "$CLAUDE_LOG"\nif [ "$FAIL" = 1 ]; then echo "boom: $*" >&2; exit 3; fi\n`)
  chmodSync(bin, 0o755)
  return bin
}
const run = (root, script, args = [], env = {}) =>
  spawnSync(process.execPath, [join(root, script), ...args], { cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', ...env } })

test('setup 生成两份文件：绝对路径、0600、内容正确', t => {
  const root = sandbox(t)
  const r = run(root, 'setup.mjs')
  assert.equal(r.status, 0, r.stderr)
  const g = JSON.parse(readFileSync(join(root, 'global-mcp.json'), 'utf8'))
  assert.deepEqual(Object.keys(g.mcpServers), ['ai-team'])
  assert.deepEqual(g.mcpServers['ai-team'], { command: process.execPath, args: [join(root, 'ai-team-mcp/server.mjs')], env: { AI_BRIDGE_ROOTS: '1' } })
  const b = JSON.parse(readFileSync(join(root, 'meeting-room/bridges-mcp.json'), 'utf8'))
  assert.deepEqual(Object.keys(b.mcpServers).sort(), ['codex', 'codex-image', 'dsh', 'gemini-audit', 'gemini-image', 'grok'])
  for (const s of Object.values(b.mcpServers)) {
    assert.equal(s.command, process.execPath)
    assert.ok(existsSync(s.args[0]), s.args[0])
  }
  for (const f of ['global-mcp.json', 'meeting-room/bridges-mcp.json']) assert.equal(statSync(join(root, f)).mode & 0o777, 0o600)
})

test('setup 生成的 bridges-mcp.json 能被会议室识别为六个可用成员', async t => {
  const root = sandbox(t)
  run(root, 'setup.mjs')
  const { loadWorkers } = await import(join(repo, 'meeting-room/src/bridges.mjs'))
  const workers = [...loadWorkers({ configFile: join(root, 'meeting-room/bridges-mcp.json') }).values()]
  assert.equal(workers.filter(w => w.available).length, 6, JSON.stringify(workers.map(w => w.reason)))
})

test('setup 不覆盖已有文件', t => {
  const root = sandbox(t)
  writeFileSync(join(root, 'global-mcp.json'), 'mine')
  writeFileSync(join(root, 'meeting-room/bridges-mcp.json'), 'mine too')
  const r = run(root, 'setup.mjs')
  assert.equal(r.status, 0, r.stderr)
  assert.equal(readFileSync(join(root, 'global-mcp.json'), 'utf8'), 'mine')
  assert.equal(readFileSync(join(root, 'meeting-room/bridges-mcp.json'), 'utf8'), 'mine too')
})

test('register 默认只预览名称，不调用 claude、不泄露 env', t => {
  const root = sandbox(t)
  const log = join(root, 'claude.log')
  writeFileSync(join(root, 'global-mcp.json'), JSON.stringify({ mcpServers: { 'ai-team': { command: 'x', args: [], env: { KEY: SECRET } } } }))
  const r = run(root, 'register-global.mjs', [], { CLAUDE_CLI_PATH: fakeClaude(root), CLAUDE_LOG: log })
  assert.equal(r.status, 0)
  assert.match(r.stdout, /ai-team/)
  assert.ok(!(r.stdout + r.stderr).includes(SECRET))
  assert.ok(!existsSync(log))
})

test('register --apply 通过 CLAUDE_CLI_PATH 只做 add-json --scope user', t => {
  const root = sandbox(t)
  run(root, 'setup.mjs')
  const log = join(root, 'claude.log')
  const r = run(root, 'register-global.mjs', ['--apply'], { CLAUDE_CLI_PATH: fakeClaude(root), CLAUDE_LOG: log })
  assert.equal(r.status, 0, r.stderr)
  const args = readFileSync(log, 'utf8').trim().split('\n')
  assert.deepEqual(args.slice(0, 5), ['mcp', 'add-json', '--scope', 'user', 'ai-team'])
  assert.deepEqual(JSON.parse(args[5]).args, [join(root, 'ai-team-mcp/server.mjs')])
  assert.equal(args.length, 6)
  assert.ok(!args.includes('remove'))
})

test('register --apply 没有 CLAUDE_CLI_PATH 时从 PATH 找 claude', t => {
  const root = sandbox(t)
  run(root, 'setup.mjs')
  const log = join(root, 'claude.log')
  const bin = fakeClaude(root)
  const r = run(root, 'register-global.mjs', ['--apply'], { PATH: `${dirname(bin)}:/usr/bin:/bin`, CLAUDE_LOG: log })
  assert.equal(r.status, 0, r.stderr)
  assert.match(readFileSync(log, 'utf8'), /^mcp\nadd-json\n/)
})

test('register --apply 失败时不泄露密钥，退出码非零', t => {
  const root = sandbox(t)
  const log = join(root, 'claude.log')
  writeFileSync(join(root, 'global-mcp.json'), JSON.stringify({ mcpServers: { svc: { command: 'x', args: [], env: { KEY: SECRET } } } }))
  const r = run(root, 'register-global.mjs', ['--apply'], { CLAUDE_CLI_PATH: fakeClaude(root), CLAUDE_LOG: log, FAIL: '1' })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /svc: 登记失败/)
  assert.ok(!(r.stdout + r.stderr).includes(SECRET), r.stderr)
})

test('register 找不到 claude 时明确报错', t => {
  const root = sandbox(t)
  run(root, 'setup.mjs')
  const r = run(root, 'register-global.mjs', ['--apply'], { PATH: join(root, 'empty') })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /找不到 claude/)
})
