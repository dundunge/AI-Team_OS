import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { checkStatus, logout, parseGrokModels, parseCodexModels, listCliModels, loginSpec } from '../src/subscriptions.mjs';
import { tmp } from './helpers.mjs';

function cli(dir, name, body) {
  const file = join(dir, name);
  writeFileSync(file, `#!${process.execPath}\n${body}`);
  chmodSync(file, 0o755);
  return file;
}

test('模型目录：解析 grok models 和 codex debug models', () => {
  const grok = `You are logged in with grok.com.\n\nDefault model: grok-4.7\n\nAvailable models:\n  * grok-4.7 (default)\n  - grok-4.7-build-fast\n  - grok-4.6\n`;
  assert.deepEqual(parseGrokModels(grok), [
    { id: 'grok-4.7', default: true }, { id: 'grok-4.7-build-fast', default: false }, { id: 'grok-4.6', default: false },
  ]);
  const codex = {
    models: [
      { slug: 'gpt-6-astra', display_name: 'GPT-6-Astra', visibility: 'list', default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
      { slug: 'hidden', display_name: 'Hidden', visibility: 'hidden' },
      { slug: 'plain', display_name: 'Plain', visibility: 'list' },
    ],
  };
  assert.deepEqual(parseCodexModels(JSON.stringify(codex)), [
    { id: 'gpt-6-astra', name: 'GPT-6-Astra', reasoningEfforts: { low: 'low', high: 'high' }, defaultEffort: 'low' },
    { id: 'plain', name: 'Plain' },
  ]);
});

test('订阅状态：Claude / Grok / Codex 的官方输出被翻译成固定文案', async () => {
  const dir = tmp();
  // auth status 说已登录之后会再试调用一次（-p），这里让它成功
  const claude = cli(dir, 'claude', `if (process.argv[2] === 'auth' && process.argv[3] === 'status') { process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); }
else if (process.argv[2] === '-p') { process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK' }))); }`);
  const grok = cli(dir, 'grok', `process.stdout.write('You are logged in with grok.com.\\n\\nAvailable models:\\n  * grok-4.7 (default)\\n');`);
  const codex = cli(dir, 'codex', `process.stdout.write('Logged in using ChatGPT\\n');`);
  assert.deepEqual(await checkStatus({ id: 'claude', type: 'claude-cli', bin: claude, name: 'Claude' }, join(dir, 'sb')), { loggedIn: true, label: '已登录' });
  assert.deepEqual(await checkStatus({ id: 'grok', type: 'grok-cli', bin: grok, name: 'Grok' }, join(dir, 'sb')), { loggedIn: true, label: '已登录' });
  assert.deepEqual(await checkStatus({ id: 'codex', type: 'codex-cli', bin: codex, name: 'Codex', codexHome: join(dir, 'home') }, join(dir, 'sb')), { loggedIn: true, label: '已登录（ChatGPT）' });

  const out = cli(dir, 'out', `process.stderr.write('Not logged in'); process.exit(1);`);
  assert.equal((await checkStatus({ id: 'codex', type: 'codex-cli', bin: out, name: 'Codex', codexHome: join(dir, 'home') }, join(dir, 'sb'))).label, '未登录');
  assert.equal((await checkStatus({ id: 'claude', type: 'claude-cli', bin: join(dir, 'missing'), name: 'Claude' }, join(dir, 'sb'))).label, '未安装');
});

test('订阅登录参数：Codex 走浏览器授权（不带 --device-auth），Claude/Grok 保持原命令', () => {
  const dir = tmp();
  const codex = loginSpec({ id: 'codex', type: 'codex-cli', bin: '/bin/echo', codexHome: join(dir, 'home') }, join(dir, 'sb'));
  try {
    assert.deepEqual(codex.args, ['login']);
    assert.equal(codex.env.BROWSER, '');
    assert.equal(codex.env.CODEX_HOME, join(dir, 'home'));
    assert.ok(codex.hint.includes('浏览器'));
  } finally { codex.cleanup(); }
  const claude = loginSpec({ id: 'claude', type: 'claude-cli', bin: '/bin/echo' }, join(dir, 'sb'));
  try { assert.deepEqual(claude.args, ['auth', 'login', '--claudeai']); } finally { claude.cleanup(); }
  const grok = loginSpec({ id: 'grok', type: 'grok-cli', bin: '/bin/echo' }, join(dir, 'sb'));
  try { assert.deepEqual(grok.args, ['login', '--device-auth']); } finally { grok.cleanup(); }
});

test('订阅登录 / 退出：调用官方命令行的对应子命令；Claude 内置模型目录', async () => {
  const dir = tmp();
  const log = join(dir, 'args.txt');
  const claude = cli(dir, 'claude', `const fs=require('fs');fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ')+'\\n');`);
  await logout({ id: 'claude', type: 'claude-cli', bin: claude, name: 'Claude' }, join(dir, 'sb'));
  assert.match(readFileSync(log, 'utf8'), /^auth logout$/m);
  const models = await listCliModels({ id: 'claude', type: 'claude-cli', bin: claude, name: 'Claude' }, join(dir, 'sb'));
  assert.ok(models.some(m => m.id === 'claude-opus-5-5'));
});
