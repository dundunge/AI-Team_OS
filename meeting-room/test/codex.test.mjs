import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import * as codex from '../src/adapters/codex-cli.mjs';
import { fakeCli, tmp, member } from './helpers.mjs';

const rec = f => JSON.parse(readFileSync(f, 'utf8'));
const transcript = [
  { role: 'user', name: '用户', content: '会议议题：起名字' },
  { role: 'user', name: 'Claude · 提案', content: 'Claude 的提案' },
  { role: 'user', name: '主持流程', content: '请你发言' },
];

test('codex-cli：参数拼装（模型、推理强度、独立 CODEX_HOME、提示词走文件）', async () => {
  const dir = tmp();
  const home = join(dir, 'codex-home');
  const { file, record } = fakeCli(dir, 'codex', `
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 't1' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: '我是 Codex' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { output_tokens: 7 } }) + '\\n');
  `);
  const r = await codex.speak({ member: member({ name: 'Codex', bin: file, model: 'gpt-6-astra', effort: 'high', codexHome: home, timeoutSec: 5 }), system: '会议系统提示词', transcript, sandboxRoot: join(dir, 'sb') });
  assert.equal(r.text, '我是 Codex');
  assert.deepEqual(r.usage, { output_tokens: 7 });
  const x = rec(record);
  for (const a of ['exec', '--json', '--ephemeral', '--sandbox', 'read-only', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '-C', '-m', '-c']) {
    assert.ok(x.argv.includes(a), `缺少参数 ${a}`);
  }
  assert.equal(x.argv[x.argv.indexOf('-m') + 1], 'gpt-6-astra');
  assert.ok(x.argv.includes('model_reasoning_effort="high"'), '推理强度用 -c model_reasoning_effort 发送');
  assert.ok(x.argv.some(a => a.startsWith('model_instructions_file=')), '会议提示词走文件');
  assert.ok(!x.argv.join(' ').includes('会议系统提示词'), '系统提示词不能出现在命令行参数里');
  assert.equal(x.instructionsFile, '会议系统提示词');
  assert.match(x.stdin, /Claude 的提案/);
  assert.equal(x.env.CODEX_HOME, home);
  assert.ok(x.argv.includes('--disable') && x.argv.includes('plugins'), '关闭插件等默认能力');
  assert.equal(existsSync(join(dir, 'sb')), true);
});

test('codex-cli：解析 JSONL（错误、登录失败、退出码）', () => {
  const out = (events, code = 0) => ({ stdout: events.map(e => JSON.stringify(e)).join('\n'), stderr: '', code });
  assert.equal(codex.parseOutput(out([{ type: 'item.completed', item: { type: 'agent_message', text: '甲' } }, { type: 'turn.completed' }]), 'C').text, '甲');
  assert.throws(() => codex.parseOutput(out([{ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized: Missing bearer' } }], 1), 'C'),
    e => e.code === 'not_logged_in' && /未登录/.test(e.message));
  assert.throws(() => codex.parseOutput(out([{ type: 'turn.failed', error: { message: '模型不存在' } }], 1), 'C'),
    e => e.code === 'cli_error' && /模型不存在/.test(e.message));
  assert.throws(() => codex.parseOutput({ stdout: '', stderr: 'boom', code: 3 }, 'C'),
    e => e.code === 'exit_code' && /退出码 3/.test(e.message));
  assert.throws(() => codex.parseOutput(out([{ type: 'turn.completed' }]), 'C'), e => e.code === 'empty');
});

test('codex-cli：找不到程序；真实的未登录输出格式', async () => {
  const dir = tmp();
  await assert.rejects(codex.speak({ member: member({ name: 'Codex', bin: join(dir, 'missing'), codexHome: join(dir, 'h') }), system: 's', transcript, sandboxRoot: join(dir, 'sb') }),
    e => e.code === 'not_installed');
  const { file } = fakeCli(dir, 'codex', `
    process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header' } }) + '\\n');
    process.exit(1);
  `);
  await assert.rejects(codex.speak({ member: member({ name: 'Codex', bin: file, model: 'gpt-6-astra', codexHome: join(dir, 'h') }), system: 's', transcript, sandboxRoot: join(dir, 'sb') }),
    e => e.code === 'not_logged_in' && /设置 → 模型/.test(e.message));
});
