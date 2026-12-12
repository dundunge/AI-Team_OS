// Claude 登录令牌过期：`auth status` 仍说已登录，真实调用返回 401。看板要如实显示"登录已失效"。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import * as claude from '../src/adapters/claude-cli.mjs';
import { speak } from '../src/adapters/index.mjs';
import { checkStatus } from '../src/subscriptions.mjs';
import { createApp } from '../server.mjs';
import { tmp, member } from './helpers.mjs';

// 11-15 实测抓到的真实输出（只保留相关字段）
const EXPIRED_JSON = JSON.stringify({
  type: 'result', subtype: 'success', is_error: true, api_error_status: 401, api_error_origin: 'first_party',
  result: 'Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.',
});
const OK_JSON = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK' });

// 假的 claude：auth status 总说已登录；-p 调用按 mode 返回成功、401 或乱码，并记下调用参数
function fakeClaude(dir, mode) {
  const file = join(dir, `claude-${mode}`);
  const log = join(dir, `calls-${mode}.log`);
  writeFileSync(file, `#!${process.execPath}
const fs = require('fs'); const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, argv.join(' ') + '\\n');
if (argv[0] === 'auth' && argv[1] === 'status') { process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'pro' })); process.exit(0); }
if (argv[0] === '-p') {
  process.stdin.resume(); process.stdin.on('end', () => {
    if (${JSON.stringify(mode)} === 'ok') { process.stdout.write(${JSON.stringify(OK_JSON)}); process.exit(0); }
    if (${JSON.stringify(mode)} === 'expired') { process.stdout.write(${JSON.stringify(EXPIRED_JSON)}); process.exit(1); }
    process.stderr.write('network down'); process.exit(3);
  });
} else process.exit(2);
`);
  chmodSync(file, 0o755);
  return { file, calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [] };
}

test('令牌过期：真实 401 输出被认成"登录已失效"，提示重新登录', () => {
  assert.throws(() => claude.parseOutput({ stdout: EXPIRED_JSON, stderr: '', code: 1 }, 'Claude', '/x/claude'),
    e => e.code === 'not_logged_in' && e.message.includes(claude.EXPIRED_LABEL) && e.message.includes('auth login'));
  // 没有 api_error_status 字段、只有文字也认得出
  const textOnly = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'OAuth access token has expired' });
  assert.throws(() => claude.parseOutput({ stdout: textOnly, stderr: '', code: 1 }, 'Claude', '/x/claude'), e => e.message.includes(claude.EXPIRED_LABEL));
  // 原来的"未登录"文案不变
  const notIn = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' });
  assert.throws(() => claude.parseOutput({ stdout: notIn, stderr: '', code: 1 }, 'Claude', '/x/claude'), e => e.message.includes('Claude 未登录') && !e.message.includes('401'));
});

test('状态检查：auth status 说已登录但试调用 401 → 未登录、登录已失效；成员也显示登录已失效', async () => {
  const dir = tmp();
  const { file, calls } = fakeClaude(dir, 'expired');
  const p = { id: 'claude', type: 'claude-cli', bin: file, name: 'Claude' };
  assert.deepEqual(await checkStatus(p, join(dir, 'sb')), { loggedIn: false, label: claude.EXPIRED_LABEL });
  const st = claude.status({ bin: file });
  assert.equal(st.configured, false);
  assert.equal(st.label, claude.EXPIRED_LABEL);
  // 试调用用最便宜的配置：haiku、关闭工具、不保存会话
  const call = calls().find(c => c.startsWith('-p'));
  assert.ok(call.includes('--model haiku') && call.includes('--no-session-persistence') && call.includes('--tools'));
});

test('状态检查：试调用成功 → 已登录（套餐）；试调用因网络失败 → 仍算已登录，但注明没试成', async () => {
  const dir = tmp();
  const ok = fakeClaude(dir, 'ok');
  assert.deepEqual(await checkStatus({ id: 'claude', type: 'claude-cli', bin: ok.file, name: 'Claude' }, join(dir, 'sb')), { loggedIn: true, label: '已登录（pro）' });
  assert.equal(claude.status({ bin: ok.file }).label, '已登录');
  const down = fakeClaude(dir, 'down');
  const r = await checkStatus({ id: 'claude', type: 'claude-cli', bin: down.file, name: 'Claude' }, join(dir, 'sb'));
  assert.equal(r.loggedIn, true);
  assert.match(r.label, /^已登录（pro），试调用没成功/);
});

test('看板：检查时还能用，之后发言撞到 401 → 服务商和成员都改成登录已失效；刷新状态不会改回已登录', async () => {
  const dir = tmp('mr-auth-');
  const good = fakeClaude(dir, 'ok');
  const bad = fakeClaude(dir, 'expired');
  const membersFile = join(dir, 'seed.json');
  writeFileSync(membersFile, JSON.stringify({ members: [{ id: 'claude', name: 'Claude', adapter: 'claude-cli', enabled: true }] }));
  const app = createApp({ rootDir: process.cwd(), membersFile, dataDir: join(dir, 'data'), env: { PATH: process.env.PATH } });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, path, body) => (await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })).json();
  const provider = async () => (await call('GET', '/api/providers')).providers.find(p => p.id === 'claude');
  const memberOf = async () => (await call('GET', '/api/members')).members.find(m => m.id === 'claude');
  try {
    await call('PUT', '/api/providers/claude', { bin: good.file });
    await call('POST', '/api/providers/claude/status', {});
    assert.equal((await provider()).loggedIn, true);
    assert.equal((await memberOf()).status, '已登录');

    // 令牌在两次检查之间过期：真实发言返回 401
    await new Promise(r => setTimeout(r, 5));
    await assert.rejects(speak({ member: member({ name: 'Claude', adapter: 'claude-cli', bin: bad.file }), system: 's', transcript: [], sandboxRoot: join(dir, 'sb') }),
      e => e.code === 'not_logged_in');
    const p = await provider();
    assert.equal(p.loggedIn, false);
    assert.equal(p.status, '登录已失效（调用返回 401）');
    assert.equal((await memberOf()).status, claude.EXPIRED_LABEL);

    // 点"刷新状态"：auth status 仍说已登录，但试调用 401，状态保持登录已失效
    await call('PUT', '/api/providers/claude', { bin: bad.file });
    await call('POST', '/api/providers/claude/status', {});
    assert.equal((await provider()).loggedIn, false);
    assert.equal((await memberOf()).status, claude.EXPIRED_LABEL);

    // 用户重新登录后再刷新：恢复已登录
    await call('PUT', '/api/providers/claude', { bin: good.file });
    await call('POST', '/api/providers/claude/status', {});
    assert.equal((await provider()).loggedIn, true);
    assert.equal((await memberOf()).status, '已登录');
  } finally { app.server.closeAllConnections(); app.server.close(); }
});
