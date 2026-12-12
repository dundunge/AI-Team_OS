// v0.10 修复 1：server.mjs 能被 node 解析并真的起得来；effort 补丁只认 agent-default-model 下的 provider/model。
// Run: node --test "AI Team/dsh-mcp/test/"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDefaultModel, REASONING_EFFORTS, writeEffortPatch } from '../dsh-core.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const BRIDGE = join(HERE, '..')
const SERVER = join(BRIDGE, 'server.mjs')
const MODELS_DIR = join(BRIDGE, 'models')
const BRIDGE_TOOLS = ['dsh_cancel', 'dsh_result', 'dsh_run', 'dsh_start', 'dsh_wait']

// ---------- server.mjs starts ----------

test('修复1：node --check server.mjs 通过', () => {
  const r = spawnSync(process.execPath, ['--check', SERVER], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
})

test('修复1：子进程起 server.mjs，tools/list 列出全部桥工具', { timeout: 30_000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-fix1-boot-'))
  const env = { ...process.env, AI_JOBS_DIR: join(tmp, 'jobs'), DSH_CODEX_MCP_CONFIG: join(tmp, 'no-such-mcp.json') }
  const child = spawn(process.execPath, [SERVER], { stdio: ['pipe', 'pipe', 'pipe'], env })
  let stderr = ''
  child.stderr.on('data', (c) => { stderr += c })
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)))
  try {
    const reply = new Promise((resolve, reject) => {
      let buf = ''
      child.stdout.on('data', (c) => {
        buf += c
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          const m = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1)
          if (m.id === 2) resolve(m)
        }
      })
      // A server that dies on start (e.g. a syntax error) fails the test at once instead of timing out.
      exited.then((code) => reject(new Error(`server.mjs 退出了（${code}）：${stderr}`)))
    })
    for (const [id, method, params] of [
      [1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } }],
      [2, 'tools/list', {}],
    ]) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    const m = await reply
    assert.deepEqual(m.result.tools.map(t => t.name).sort(), BRIDGE_TOOLS)
  } finally {
    child.stdin.end()
    child.kill()
  }
})

// ---------- writeEffortPatch reads only agent-default-model ----------

const row = (provider, model) => `- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n    provider: ${provider}\n    model: ${model}\n`

function effortFrom(text, effort = 'high') {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-fix1-'))
  const patch = join(dir, 'm.yml')
  writeFileSync(patch, text)
  const r = writeEffortPatch(patch, effort, dir)
  return r.error ? r : { ...r, text: readFileSync(r.path, 'utf8') }
}

test('修复1：单引号的 provider/model 不会带着引号发出去', () => {
  const r = effortFrom(row(`'workbuddy'`, `'cn:deepseek-v4-pro'`))
  assert.match(r.text, /^ {4}provider: "workbuddy"$/m)
  assert.match(r.text, /^ {4}model: "cn:deepseek-v4-pro"$/m)
  assert.deepEqual(parseDefaultModel(row(`'it''s'`, `"a\\"b"`)), { provider: "it's", model: 'a"b' })
})

test('修复1：行尾注释不影响解析（带不带引号都行）', () => {
  assert.deepEqual(parseDefaultModel(row('workbuddy   # 路由', '"deepseek-flash" # 官方')), { provider: 'workbuddy', model: 'deepseek-flash' })
  const r = effortFrom(row(`'workbuddy' # x`, 'cn:deepseek-v4.1-flash #y'), 'low')
  assert.match(r.text, /^ {4}provider: "workbuddy"$/m)
  assert.match(r.text, /^ {4}model: "cn:deepseek-v4.1-flash"$/m)
  assert.match(r.text, /^ {4}reasoningEffort: low$/m)
})

test('修复1：前面有别的 provider/model 行时只取 agent-default-model 那块', () => {
  const text = [
    '# provider: comment-only',
    '- id: some-provider',
    '  config:',
    '    provider: wrong-provider',
    '    model: wrong-model',
    '    nested:',
    '      provider: deeper-wrong',
    row('right-provider', 'right-model').trimEnd(),
    '- id: after',
    '  config:',
    '    provider: after-wrong',
    '',
  ].join('\n')
  assert.deepEqual(parseDefaultModel(text), { provider: 'right-provider', model: 'right-model' })
  // A provider/model nested deeper inside the row's own config is not the row's value either.
  assert.ok(parseDefaultModel('- id: agent-default-model\n  config:\n    extra:\n      provider: x\n      model: y\n').error)
})

test('修复1：解析不出来就报错，不生成补丁', () => {
  for (const text of [
    '- id: other\n  config:\n    provider: p\n    model: m\n', // no agent-default-model row
    '- id: agent-default-model\n  config:\n    model: m\n', // no provider
    '- id: agent-default-model\n  config:\n    provider: "unterminated\n    model: m\n', // broken quote
    '- id: agent-default-model\n  config:\n    provider: p\n    provider: q\n    model: m\n', // twice
    row('p', 'm') + row('p2', 'm2'), // two rows
  ]) {
    const r = effortFrom(text)
    assert.ok(r.error, text)
    assert.ok(!r.path, text)
  }
})

test('修复1：models/ 下现有 DeepSeek 模型补丁生成的 effort 补丁和修复前逐字一样', () => {
  const expect = {
    'auto_deepseek-v4.1-flash.yml': ['workbuddy', 'deepseek-v4.1-flash-auto'],
    'cn_deepseek-v4-pro.yml': ['workbuddy', 'cn:deepseek-v4-pro'],
    'cn_deepseek-v4.1-flash.yml': ['workbuddy', 'cn:deepseek-v4.1-flash'],
    'cn_glm-5.3-flash.yml': ['workbuddy', 'cn:glm-5.3-flash'],
    'global_deepseek-v4.1-flash-sg.yml': ['workbuddy', 'global:deepseek-v4.1-flash-sg'],
    'global_deepseek-v4.1-flash.yml': ['workbuddy', 'global:deepseek-v4.1-flash'],
    'official_deepseek-flash.yml': ['deepseek-official', 'deepseek-flash'],
  }
  const sentOf = { low: 'low', medium: 'high', high: 'high', max: 'max' }
  for (const file of readdirSync(MODELS_DIR).filter(f => f.endsWith('.yml') && !f.startsWith('gpt-'))) {
    assert.ok(expect[file], `新模型补丁 ${file} 要补进这条测试`)
    const [provider, model] = expect[file]
    for (const effort of REASONING_EFFORTS) {
      const dir = mkdtempSync(join(tmpdir(), 'dsh-fix1-models-'))
      const r = writeEffortPatch(join(MODELS_DIR, file), effort, dir)
      assert.ok(!r.error, r.error)
      assert.equal(r.sent, sentOf[effort])
      assert.equal(readFileSync(r.path, 'utf8'), ['- id: agent-default-model', '  name: "@deepseek-ai/dsh-agent-default-model"', '  config:',
        `    provider: "${provider}"`, `    model: "${model}"`, `    reasoningEffort: ${sentOf[effort]}`, ''].join('\n'), `${file} ${effort}`)
    }
  }
})
