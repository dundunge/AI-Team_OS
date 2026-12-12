import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as claude from '../src/adapters/claude-cli.mjs';
import * as grok from '../src/adapters/grok-cli.mjs';
import { fakeCli, tmp, member } from './helpers.mjs';

const transcript = [
  { role: 'user', name: '用户', content: '会议议题：起名字' },
  { role: 'user', name: 'GPT · 提案', content: 'GPT 的提案' },
  { role: 'user', name: '主持流程', content: '请你发言' },
];
const rec = f => JSON.parse(readFileSync(f, 'utf8'));

test('claude-cli：参数拼装、对话走标准输入、系统提示词走文件、隔离目录、干净环境', async () => {
  const dir = tmp();
  const sandbox = join(dir, 'sandbox');
  const { file, record } = fakeCli(dir, 'claude', `process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '我是 Claude', usage: { output_tokens: 3 } }));`);
  process.env.SHOULD_NOT_LEAK_KEY = 'sk-' + 'fixture'.repeat(4) + '20';
  process.env.ANTHROPIC_BASE_URL = 'http://should-not-pass';
  try {
    const r = await claude.speak({ member: member({ name: 'Claude', bin: file, model: 'sonnet' }), system: '会议系统提示词', transcript, sandboxRoot: sandbox });
    assert.equal(r.text, '我是 Claude');
    const x = rec(record);
    for (const a of ['-p', '--output-format', 'json', '--tools', '', '--setting-sources', '--safe-mode', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands', '--system-prompt-file']) {
      assert.ok(x.argv.includes(a), `缺少参数 ${JSON.stringify(a)}`);
    }
    assert.equal(x.argv[x.argv.indexOf('--tools') + 1], '');
    assert.equal(x.argv[x.argv.indexOf('--model') + 1], 'sonnet');
    assert.equal(x.systemFile, '会议系统提示词');
    assert.match(x.stdin, /GPT 的提案/);
    assert.ok(!x.argv.join(' ').includes('GPT 的提案'), '对话内容不能放在命令行参数里');
    assert.ok(x.cwd.includes('sandbox'), '要在 sandbox 目录里执行');
    assert.equal(x.env.SHOULD_NOT_LEAK_KEY, undefined);
    assert.equal(x.env.ANTHROPIC_BASE_URL, undefined);
    assert.equal(readdirSync(sandbox).length, 0, '用完要删掉临时目录');
  } finally { delete process.env.SHOULD_NOT_LEAK_KEY; delete process.env.ANTHROPIC_BASE_URL; }
});

test('claude-cli：未登录（真实 CLI 的输出格式）', async () => {
  const dir = tmp();
  const { file } = fakeCli(dir, 'claude', `process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' })); process.exit(1);`);
  await assert.rejects(claude.speak({ member: member({ name: 'Claude', bin: file }), system: 's', transcript, sandboxRoot: join(dir, 'sb') }),
    e => e.code === 'not_logged_in' && e.message.includes('Claude 未登录') && e.message.includes('auth login') && e.message.includes(file));
});

test('claude-cli：非零退出码、无法解析', async () => {
  const dir = tmp();
  const { file } = fakeCli(dir, 'claude', `process.stderr.write('boom'); process.exit(3);`);
  await assert.rejects(claude.speak({ member: member({ name: 'Claude', bin: file }), system: 's', transcript, sandboxRoot: join(dir, 'sb') }),
    e => e.code === 'exit_code' && /退出码 3/.test(e.message) && /boom/.test(e.message));
});

test('claude-cli：超时后杀掉进程（包括子进程）', async () => {
  const dir = tmp();
  const pidFile = join(dir, 'child.pid');
  const { file } = fakeCli(dir, 'claude', `
    const { spawn } = require('child_process');
    const c = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
    setInterval(() => {}, 1000);`);
  const t0 = Date.now();
  // 超时留足时间，保证假脚本（node 启动约 0.3 秒）已经拉起孙进程
  await assert.rejects(claude.speak({ member: member({ name: 'Claude', bin: file, timeoutSec: 2 }), system: 's', transcript, sandboxRoot: join(dir, 'sb') }),
    e => e.code === 'timeout' && /超时/.test(e.message));
  assert.ok(Date.now() - t0 < 6000);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  await new Promise(r => setTimeout(r, 300));
  assert.throws(() => process.kill(pid, 0), '孙进程也要被杀掉');
});

test('claude-cli：中止信号杀掉进程', async () => {
  const dir = tmp();
  const { file } = fakeCli(dir, 'claude', `setInterval(() => {}, 1000);`);
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 200);
  await assert.rejects(claude.speak({ member: member({ name: 'Claude', bin: file }), system: 's', transcript, signal: ctl.signal, sandboxRoot: join(dir, 'sb') }),
    e => e.code === 'aborted');
});

test('claude-cli：自动找最新版本的程序', () => {
  const root = tmp();
  for (const [v, h] of [['2.1.299', 'aaa'], ['2.1.304', 'bbb'], ['2.1.30', 'ccc']]) {
    const d = join(root, v, h, 'claude.app/Contents/MacOS');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'claude'), '');
  }
  assert.ok(claude.findClaudeBin(root).includes('2.1.304/bbb'));
  assert.equal(claude.findClaudeBin(join(root, 'nope')), '');
});

test('grok-cli：参数拼装、对话走 prompt 文件、关闭工具和搜索', async () => {
  const dir = tmp();
  const { file, record } = fakeCli(dir, 'grok', `process.stdout.write(JSON.stringify({ type: 'result', result: '我是 Grok' }));`);
  const r = await grok.speak({ member: member({ name: 'Grok', bin: file, model: 'grok-4' }), system: '会议提示词', transcript, sandboxRoot: join(dir, 'sb') });
  assert.equal(r.text, '我是 Grok');
  const x = rec(record);
  for (const a of ['--prompt-file', '--output-format', '--tools', '--disallowed-tools', '--disable-web-search', '--agent', '--no-subagents', '--max-turns', '--cwd']) assert.ok(x.argv.includes(a), a);
  // 白名单里的唯一工具也在黑名单里 → 没有任何工具
  const allow = x.argv[x.argv.indexOf('--tools') + 1].split(',');
  const deny = x.argv[x.argv.indexOf('--disallowed-tools') + 1].split(',');
  assert.ok(allow.every(t => deny.includes(t)));
  assert.ok(deny.includes('search_tool') && deny.includes('use_tool'));
  assert.equal(x.env.GROK_MEMORY, '0');
  // 审计#13：系统提示词走 agent 定义文件，不出现在命令行参数里（ps 看不到）
  assert.ok(!x.argv.includes('--system-prompt-override'));
  assert.ok(!x.argv.join(' ').includes('会议提示词'), '系统提示词不能出现在命令行参数里');
  assert.equal(x.agentFile, '---\nname: meeting-member\ndescription: AI 会议室的参会成员（只输出文字）\n---\n会议提示词\n');
  assert.equal(x.argv[x.argv.indexOf('-m') + 1], 'grok-4');
  assert.match(x.promptFile, /GPT 的提案/);
  assert.ok(!x.argv.join(' ').includes('GPT 的提案'));
});

test('grok-cli：未登录（退出码 0 但 JSON 是错误，真实 CLI 的格式）', async () => {
  const dir = tmp();
  const { file } = fakeCli(dir, 'grok', `process.stdout.write(JSON.stringify({ type: 'error', message: 'Not signed in. To authenticate without a browser, run:\\n  grok login --device-code' }) + '\\n'); process.stderr.write('Error: Not signed in.');`);
  await assert.rejects(grok.speak({ member: member({ name: 'Grok', bin: file }), system: 's', transcript, sandboxRoot: join(dir, 'sb') }),
    e => e.code === 'not_logged_in' && e.message.includes('Grok 未登录') && e.message.includes('grok login'));
});

test('grok-cli：解析多种 JSON 形态', () => {
  assert.equal(grok.parseOutput({ stdout: '{"text":"甲"}', stderr: '', code: 0 }, 'G').text, '甲');
  assert.equal(grok.parseOutput({ stdout: '{"type":"start"}\n{"result":"乙"}\n', stderr: '', code: 0 }, 'G').text, '乙');
  assert.equal(grok.parseOutput({ stdout: '{"message":{"content":[{"type":"text","text":"丙"}]}}', stderr: '', code: 0 }, 'G').text, '丙');
  assert.throws(() => grok.parseOutput({ stdout: '', stderr: 'crash', code: 2 }, 'G'), e => e.code === 'exit_code');
  // 真实 CLI：到达 max turns 时退出码 1，但 JSON 里有半截文字
  assert.throws(() => grok.parseOutput({ stdout: '{"text":"我先看看目录","stopReason":"max_turn_requests"}', stderr: 'Error: max turns reached', code: 1 }, 'G'),
    e => e.code === 'exit_code' && /max turns/.test(e.message));
  // 真实 CLI 的成功输出形态
  assert.equal(grok.parseOutput({ stdout: '{"text":"无工具","stopReason":"end_turn","usage":{"total_tokens":1}}', stderr: '', code: 0 }, 'G').text, '无工具');
});

test('grok-cli：超时后杀进程', async () => {
  const dir = tmp();
  const { file } = fakeCli(dir, 'grok', `setInterval(() => {}, 1000);`);
  await assert.rejects(grok.speak({ member: member({ name: 'Grok', bin: file, timeoutSec: 0.3 }), system: 's', transcript, sandboxRoot: join(dir, 'sb') }),
    e => e.code === 'timeout');
});

test('CLI 程序不存在', async () => {
  const dir = tmp();
  await assert.rejects(grok.speak({ member: member({ name: 'Grok', bin: join(dir, 'missing') }), system: 's', transcript, sandboxRoot: join(dir, 'sb') }), e => e.code === 'not_installed');
  await assert.rejects(claude.speak({ member: member({ name: 'Claude', bin: join(dir, 'missing') }), system: 's', transcript, sandboxRoot: join(dir, 'sb') }), e => e.code === 'not_installed');
});

test('审计#7：claude 输出了"成功"的 JSON 但退出码不是 0，按失败处理', async () => {
  const dir = tmp();
  const { file } = fakeCli(dir, 'claude', `process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '看起来成功' })); process.stderr.write('segfault'); process.exit(2);`);
  await assert.rejects(claude.speak({ member: member({ name: 'Claude', bin: file }), system: 's', transcript, sandboxRoot: join(dir, 'sb') }),
    e => e.code === 'exit_code' && /退出码 2/.test(e.message) && /segfault/.test(e.message));
  assert.equal(claude.parseOutput({ stdout: '{"subtype":"success","is_error":false,"result":"好"}', stderr: '', code: 0 }, 'C', 'x').text, '好');
});

test('Claude / Grok：不同模型和推理强度对应不同的命令行参数', async () => {
  const dir = tmp();
  const claudeCli = fakeCli(dir, 'claude-model', `process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '好' }));`);
  await claude.speak({ member: member({ name: 'Claude', bin: claudeCli.file, model: 'claude-sonnet-5-5', effort: 'xhigh' }), system: 's', transcript, sandboxRoot: join(dir, 'sb1') });
  let x = rec(claudeCli.record);
  assert.equal(x.argv[x.argv.indexOf('--model') + 1], 'claude-sonnet-5-5');
  assert.equal(x.argv[x.argv.indexOf('--effort') + 1], 'xhigh');

  const grokCli = fakeCli(dir, 'grok-model', `process.stdout.write(JSON.stringify({ type: 'result', result: '好' }));`);
  await grok.speak({ member: member({ name: 'Grok', bin: grokCli.file, model: 'grok-4.6', effort: 'medium' }), system: 's', transcript, sandboxRoot: join(dir, 'sb2') });
  x = rec(grokCli.record);
  assert.equal(x.argv[x.argv.indexOf('-m') + 1], 'grok-4.6');
  assert.equal(x.argv[x.argv.indexOf('--reasoning-effort') + 1], 'medium');
});
