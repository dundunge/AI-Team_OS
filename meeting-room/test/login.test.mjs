import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LoginManager } from '../src/login.mjs';
import { tmp } from './helpers.mjs';

function cli(dir, name, body) {
  const file = join(dir, name);
  writeFileSync(file, `#!${process.execPath}\nconst fs = require('fs');\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

const waitFor = async (fn, ms = 4000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = fn();
    if (v) return v;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('等待超时');
};

const start = (manager, bin, providerId = 'claude') => manager.start({ providerId, bin, args: [], env: { ...process.env }, cwd: undefined, hint: '请登录' });

test('登录：解析网址和设备码，状态成功；原始输出里的 token 不出现在视图里', async () => {
  const dir = tmp();
  const bin = cli(dir, 'login-ok', `
    process.stdout.write('Open this URL: https://claude.ai/oauth/authorize?client=1\\n');
    process.stdout.write('Enter this code: ABCD-1234\\n');
    process.stdout.write('access token: sk-ant-oat-SECRET-1234567890\\n');
    process.exit(0);
  `);
  const mgr = new LoginManager({ timeoutMs: 5000 });
  const view = start(mgr, bin);
  const done = await waitFor(() => { const v = mgr.view(view.id); return v.done ? v : null; });
  assert.equal(done.state, 'success');
  assert.equal(typeof done.startedAt, 'number');
  const all = done.notices.map(n => `${n.message} ${n.url || ''} ${n.code || ''}`).join('\n');
  assert.match(all, /https:\/\/claude\.ai\/oauth\/authorize\?client=1/);
  assert.match(all, /ABCD-1234/);
  assert.ok(!JSON.stringify(done).includes('sk-ant-oat-SECRET'), 'token 不能出现在浏览器可见的数据里');
  assert.ok(!JSON.stringify(done).includes('access token'), '原始输出不能转发');
});

test('登录：只显示允许的官方域名；其他网址丢弃', async () => {
  const dir = tmp();
  const bin = cli(dir, 'login-evil', `
    process.stdout.write('Open https://evil.example/steal?token=1\\n');
    process.stdout.write('Then https://claude.ai/oauth/authorize?ok=1\\n');
    process.exit(0);
  `);
  const mgr = new LoginManager({ timeoutMs: 5000 });
  const view = start(mgr, bin);
  const done = await waitFor(() => { const v = mgr.view(view.id); return v.done ? v : null; });
  const urls = done.notices.flatMap(n => n.url ? [n.url] : []);
  assert.deepEqual(urls, ['https://claude.ai/oauth/authorize?ok=1']);
  assert.ok(!JSON.stringify(done).includes('evil.example'));
});

test('登录：Codex 设备码提示不会被误认为"等待输入"', async () => {
  const dir = tmp();
  const bin = cli(dir, 'login-device', `
    process.stdout.write('Follow these steps to sign in with ChatGPT using device code authorization:\\n\\n1. Open this link in your browser and sign in to your account\\n   https://auth.openai.com/codex/device\\n\\n2. Enter this one-time code (expires in 15 minutes)\\n   AOX9-5DCAL\\n');
    setTimeout(() => process.exit(0), 150);
  `);
  const mgr = new LoginManager({ timeoutMs: 5000 });
  const view = start(mgr, bin, 'codex');
  const done = await waitFor(() => { const v = mgr.view(view.id); return v.done ? v : null; });
  assert.equal(done.prompt, null);
  assert.match(JSON.stringify(done), /auth\.openai\.com\/codex\/device/);
  assert.match(JSON.stringify(done), /AOX9-5DCAL/);
});

test('登录：浏览器授权流程只给网址，不要求设备码或输入', async () => {
  const dir = tmp();
  const bin = cli(dir, 'login-browser', `
    process.stderr.write('Starting local login server on http://localhost:1455.\\nIf your browser did not open, navigate to this URL to authenticate:\\n\\n');
    process.stderr.write('https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_x&state=abc\\n');
    setInterval(() => {}, 1000);
  `);
  const mgr = new LoginManager({ timeoutMs: 5000 });
  const view = start(mgr, bin, 'codex');
  const v = await waitFor(() => { const x = mgr.view(view.id); return x.notices.some(n => n.url) ? x : null; });
  const links = v.notices.filter(n => n.url).map(n => n.url);
  assert.deepEqual(links, ['https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_x&state=abc']);
  assert.equal(v.notices.some(n => n.code), false);
  assert.equal(v.prompt, null);
  mgr.cancel(view.id);
  const done = await waitFor(() => { const x = mgr.view(view.id); return x.done ? x : null; });
  assert.equal(done.state, 'cancelled');
});

test('登录：CLI 要求粘贴代码时弹输入框；提交后成功', async () => {
  const dir = tmp();
  const stdinFile = join(dir, 'stdin.txt');
  const bin = cli(dir, 'login-prompt', `
    process.stdout.write('Paste the code here: ');
    process.stdin.on('data', d => {
      fs.writeFileSync(${JSON.stringify(stdinFile)}, d.toString());
      process.exit(d.toString().trim() === 'test-code' ? 0 : 1);
    });
    setInterval(() => {}, 1000);
  `);
  const mgr = new LoginManager({ timeoutMs: 5000 });
  const view = start(mgr, bin);
  const prompted = await waitFor(() => { const v = mgr.view(view.id); return v.prompt ? v : null; });
  assert.equal(prompted.state, 'prompt');
  assert.equal(prompted.prompt.kind, 'text');
  mgr.answer(view.id, 'test-code');
  const done = await waitFor(() => { const v = mgr.view(view.id); return v.done ? v : null; });
  assert.equal(done.state, 'success');
  assert.equal(readFileSync(stdinFile, 'utf8').trim(), 'test-code');
});

test('登录：失败、取消、超时；取消和超时都会杀掉子进程', async () => {
  const dir = tmp();
  const failBin = cli(dir, 'login-fail', `process.stdout.write('Enter this code: FAIL-1234\\n'); process.stderr.write('boom sk-live-SECRET\\n'); process.exit(1);`);
  let mgr = new LoginManager({ timeoutMs: 5000 });
  let view = start(mgr, failBin, 'claude');
  let v = await waitFor(() => { const x = mgr.view(view.id); return x.done ? x : null; });
  assert.equal(v.state, 'failed');
  assert.match(v.error, /退出码 1/);
  assert.ok(!JSON.stringify(v).includes('sk-live-SECRET'), '原始 stderr 不能出现');

  const pidFile = join(dir, 'pid.txt');
  const waitBin = cli(dir, 'login-wait', `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
  mgr = new LoginManager({ timeoutMs: 5000 });
  view = start(mgr, waitBin);
  await waitFor(() => existsSync(pidFile));
  mgr.cancel(view.id);
  v = await waitFor(() => { const x = mgr.view(view.id); return x.done ? x : null; });
  assert.equal(v.state, 'cancelled');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  await new Promise(r => setTimeout(r, 400));
  assert.throws(() => process.kill(pid, 0), '取消后子进程应该被杀掉');

  const pidFile2 = join(dir, 'pid2.txt');
  const slowBin = cli(dir, 'login-slow', `fs.writeFileSync(${JSON.stringify(pidFile2)}, String(process.pid)); setInterval(() => {}, 1000);`);
  mgr = new LoginManager({ timeoutMs: 200 });
  view = start(mgr, slowBin, 'grok');
  v = await waitFor(() => { const x = mgr.view(view.id); return x.done ? x : null; }, 3000);
  assert.equal(v.state, 'timeout');
  assert.match(v.error, /超时/);
  await new Promise(r => setTimeout(r, 400));
  assert.throws(() => process.kill(Number(readFileSync(pidFile2, 'utf8')), 0), '超时后子进程应该被杀掉');
});

test('登录：输入不合法时拒绝；同一服务商再次登录会取消上一次', async () => {
  const dir = tmp();
  const bin = cli(dir, 'login-hold', `process.stdout.write('Paste the code here: '); setInterval(() => {}, 1000);`);
  const mgr = new LoginManager({ timeoutMs: 5000 });
  const a = start(mgr, bin, 'claude');
  await waitFor(() => mgr.view(a.id).prompt);
  assert.throws(() => mgr.answer(a.id, 'a\nb'), /一行/);
  const b = start(mgr, bin, 'claude');
  assert.notEqual(a.id, b.id);
  const old = await waitFor(() => { const x = mgr.view(a.id); return x.done ? x : null; });
  assert.equal(old.state, 'cancelled');
  mgr.cancel(b.id);
});

test('浏览器授权：手动粘贴本机回调地址完成登录；拒绝外部地址、错误 state 和缺少 code', async () => {
  const dir = tmp();
  const record = join(dir, 'callback.txt');
  const bin = cli(dir, 'login-callback', `
    const http = require('http');
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/auth/callback') {
        fs.writeFileSync(${JSON.stringify(record)}, (u.searchParams.get('code') || '') + '|' + (u.searchParams.get('state') || ''));
        res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok');
        setTimeout(() => process.exit(0), 100);
      } else { res.writeHead(404); res.end('nope'); }
    });
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      const redirect = 'http://127.0.0.1:' + port + '/auth/callback';
      process.stderr.write('Starting local login server on http://localhost:' + port + '.\\n');
      process.stderr.write('https://auth.openai.com/oauth/authorize?response_type=code&redirect_uri=' + encodeURIComponent(redirect) + '&state=xyz\\n');
    });
    setInterval(() => {}, 1000);
  `);
  const mgr = new LoginManager({ timeoutMs: 8000 });
  const v0 = mgr.start({ providerId: 'codex', bin, args: [], env: { ...process.env }, hint: '', manualCallback: true });
  const ready = await waitFor(() => { const x = mgr.view(v0.id); return x.canManualCallback ? x : null; });
  assert.equal(ready.canManualCallback, true);
  const origin = (ready.notices.find(n => n.url)).url;
  const redir = new URL(new URL(origin).searchParams.get('redirect_uri'));
  await assert.rejects(mgr.submitCallback(v0.id, 'http://127.0.0.1:1/auth/callback?code=x&state=xyz'), /不是本次登录/);
  await assert.rejects(mgr.submitCallback(v0.id, `${redir.origin}/auth/callback?code=x&state=wrong`), /state/);
  await assert.rejects(mgr.submitCallback(v0.id, `${redir.origin}/auth/callback?state=xyz`), /没有 code/);
  const accepted = await mgr.submitCallback(v0.id, `${redir.origin}/auth/callback?code=test-code&state=xyz`);
  assert.equal(accepted.canManualCallback, true, '登录还没结束时允许重新粘贴');
  const done = await waitFor(() => { const x = mgr.view(v0.id); return x.done ? x : null; });
  assert.equal(done.state, 'success');
  assert.equal(readFileSync(record, 'utf8'), 'test-code|xyz');
});

test('浏览器授权：网址分两段输出时不锁定不完整回调地址，完整后替换并可提交', async () => {
  const dir = tmp();
  const record = join(dir, 'split-callback.txt');
  const bin = cli(dir, 'login-split', `
    const http = require('http');
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/auth/callback') {
        fs.writeFileSync(${JSON.stringify(record)}, (u.searchParams.get('code') || '') + '|' + (u.searchParams.get('state') || ''));
        res.writeHead(200); res.end('ok'); setTimeout(() => process.exit(0), 100);
      } else { res.writeHead(404); res.end(); }
    });
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      const redirect = 'http://127.0.0.1:' + port + '/auth/';
      const first = 'https://auth.openai.com/oauth/authorize?response_type=code&redirect_uri=' + encodeURIComponent(redirect);
      process.stderr.write(first);
      setTimeout(() => process.stderr.write('callback&state=split-state\\n'), 250);
    });
    setInterval(() => {}, 1000);
  `);
  const mgr = new LoginManager({ timeoutMs: 8000 });
  const v = mgr.start({ providerId: 'codex', bin, args: [], env: { ...process.env }, hint: '', manualCallback: true });
  await new Promise(r => setTimeout(r, 120)); // 第一段还没有结束，不应记录任何回调
  const early = mgr.view(v.id);
  assert.equal(early.canManualCallback, false, '不完整的网址不能锁定回调地址');
  const ready = await waitFor(() => { const x = mgr.view(v.id); return x.canManualCallback ? x : null; });
  const url = ready.notices.find(n => n.url).url;
  const redirect = new URL(new URL(url).searchParams.get('redirect_uri'));
  assert.equal(redirect.pathname, '/auth/callback', '最终记录的必须是完整 path');
  const accepted = await mgr.submitCallback(v.id, `${redirect.origin}/auth/callback?code=split-code&state=split-state`);
  assert.equal(accepted.canManualCallback, true);
  const done = await waitFor(() => { const x = mgr.view(v.id); return x.done ? x : null; });
  assert.equal(done.state, 'success');
  assert.equal(readFileSync(record, 'utf8'), 'split-code|split-state');
  mgr.cancel(v.id);
});
