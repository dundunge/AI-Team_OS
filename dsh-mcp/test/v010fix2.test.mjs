// v0.10 修复 2：agent-default-model 的 provider/model 是空值（""、''、空格）时报错，不生成 effort 补丁。
// Run: node --test "AI Team/dsh-mcp/test/"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseDefaultModel, writeEffortPatch } from '../dsh-core.mjs'

const row = (provider, model) => `- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n    provider: ${provider}\n    model: ${model}\n`

test('修复2：provider 或 model 为空值时报错，不生成补丁', () => {
  for (const [provider, model] of [
    ['""', "''"], // 审计原样的触发场景
    ['""', 'm'],
    ["''", 'm'],
    ['p', '""'],
    ['p', "''"],
    ['"   "', 'm'],
    ['p', "'  ' # 注释"],
    ['"" # 注释', 'm'],
  ]) {
    const text = row(provider, model)
    assert.ok(parseDefaultModel(text).error, text)
    const dir = mkdtempSync(join(tmpdir(), 'dsh-fix2-'))
    const patch = join(dir, 'm.yml')
    writeFileSync(patch, text)
    const r = writeEffortPatch(patch, 'high', dir)
    assert.ok(r.error, text)
    assert.ok(!r.path, text)
    assert.deepEqual(readdirSync(dir), ['m.yml'], text)
  }
})

test('修复2：非空值照旧通过', () => {
  assert.deepEqual(parseDefaultModel(row('"p"', "'m'")), { provider: 'p', model: 'm' })
})
