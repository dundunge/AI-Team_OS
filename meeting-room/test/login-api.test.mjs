import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync, readFileSync, existsSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { tmp } from './helpers.mjs';

const waitFor = async (fn, ms = 5000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise(r => setTimeout(r, 30));
  }
  throw new Error('等待超时');
};

function fakeClaude(dir, recordFile) {
  const file = join(dir, 'claude');
  writeFileSync(file, `#!${process.execPath}
const fs = require('fs');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify(argv) + '\\n');
if (argv[0] === 'auth' && argv[1] === 'login') {
  process.stdout.write('Open this URL: https://claude.ai/oauth/authorize?client=room\\n');
  process.stdout.write('Enter this code: WXYZ-9876\\n');
  process.stdout.write('secret token: sk-ant-oat-LEAK-123456789\\n');
  process.stdout.write('Paste the code here: ');
  process.stdin.on('data', d => process.exit(d.toString().trim() === 'room-code' ? 0 : 1));
  setInterval(() => {}, 1000);
} else if (argv[0] === 'auth' && argv[1] === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }));
  process.exit(0);
} else if (argv[0] === 'auth' && argv[1] === 'logout') {
  process.exit(0);
} else process.exit(2);
`);
  chmodSync(file, 0o755);
  return file;
}

async function start(dir, env = {}) {
  const membersFile = join(dir, 'members.json');
  writeFileSync(membersFile, JSON.stringify({ members: [{ id: 'claude', name: 'Claude', adapter: 'claude-cli', enabled: true }] }));
  const app = createApp({ rootDir: process.cwd(), env: { PATH: process.env.PATH, ...env }, membersFile, dataDir: join(dir, 'data') });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const bodies = [];
  const call = async (method, p, b) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
    const t = await r.text(); bodies.push(t);
    return { status: r.status, text: t, json: JSON.parse(t) };
  };
  return { app, call, bodies, close: async () => { app.server.closeAllConnections(); app.server.close(); } };
}

test('登录 API：启动官方 CLI、显示网址和设备码、弹输入框、提交后成功；token 不出现在响应里', async () => {
  const dir = tmp();
  const record = join(dir, 'args.log');
  const bin = fakeClaude(dir, record);
  const t = await start(dir);
  try {
    assert.equal((await t.call('PUT', '/api/providers/claude', { bin })).status, 200);
    const started = await t.call('POST', '/api/providers/claude/login', {});
    assert.equal(started.status, 201);
    const id = started.json.login.id;
    const prompt = await waitFor(async () => {
      const r = await t.call('GET', `/api/logins/${id}`);
      return r.json.login.prompt ? r.json.login : null;
    });
    const all = JSON.stringify(prompt);
    assert.match(all, /https:\/\/claude\.ai\/oauth\/authorize\?client=room/);
    assert.match(all, /WXYZ-9876/);
    assert.ok(!all.includes('sk-ant-oat-LEAK'), 'token 不能出现在 API 响应里');
    await t.call('POST', `/api/logins/${id}/answer`, { text: 'room-code' });
    const done = await waitFor(async () => {
      const r = await t.call('GET', `/api/logins/${id}`);
      return r.json.login.done ? r.json.login : null;
    });
    assert.equal(done.state, 'success');
    assert.ok(!t.bodies.join('\n').includes('sk-ant-oat-LEAK'));
    assert.ok(readFileSync(record, 'utf8').includes('auth'));
    const p = await waitFor(async () => {
      const x = (await t.call('GET', '/api/providers')).json.providers.find(y => y.id === 'claude');
      return x.loggedIn === true ? x : null;
    });
    assert.equal(p.loggedIn, true);
  } finally { await t.close(); }
});

test('登录 API：退出登录失败时返回 ok:false 和固定原因（不暴露 CLI 原文）', async () => {
  const dir = tmp();
  const fail = join(dir, 'claude-fail-logout');
  writeFileSync(fail, `#!${process.execPath}
const argv = process.argv.slice(2);
if (argv[0] === 'auth' && argv[1] === 'logout') { process.stderr.write('secret stderr text'); process.exit(1); }
if (argv[0] === 'auth' && argv[1] === 'status') { process.stdout.write('{"loggedIn":true}'); process.exit(0); }
`);
  chmodSync(fail, 0o755);
  const t = await start(dir);
  try {
    await t.call('PUT', '/api/providers/claude', { bin: fail });
    const r = await t.call('POST', '/api/providers/claude/logout', {});
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false);
    assert.match(r.json.error, /退出登录失败/);
    assert.ok(!r.text.includes('secret stderr text'), '不能把 CLI 原文返回给浏览器');
  } finally { await t.close(); }
});

test('登录 API：Codex 浏览器授权 + 手动回调地址（假 CLI 的本机回调服务）', async () => {
  const dir = tmp();
  const codex = join(dir, 'codex');
  writeFileSync(codex, `#!${process.execPath}
const http = require('http');
const argv = process.argv.slice(2);
if (argv[0] === 'login' && argv[1] === 'status') { process.stdout.write('Logged in using ChatGPT'); process.exit(0); }
if (argv[0] === 'logout') process.exit(0);
if (argv[0] === 'login') {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/auth/callback') { res.writeHead(200); res.end('ok'); setTimeout(() => process.exit(0), 100); }
    else { res.writeHead(404); res.end(); }
  });
  srv.listen(0, '127.0.0.1', () => {
    const port = srv.address().port;
    const redirect = 'http://127.0.0.1:' + port + '/auth/callback';
    process.stderr.write('https://auth.openai.com/oauth/authorize?response_type=code&redirect_uri=' + encodeURIComponent(redirect) + '&state=abc\\n');
  });
  setInterval(() => {}, 1000);
}
`);
  chmodSync(codex, 0o755);
  const t = await start(dir);
  try {
    assert.equal((await t.call('PUT', '/api/providers/codex', { bin: codex })).status, 200);
    const started = await t.call('POST', '/api/providers/codex/login', {});
    const id = started.json.login.id;
    const ready = await waitFor(async () => {
      const r = await t.call('GET', `/api/logins/${id}`);
      return r.json.login.canManualCallback ? r.json.login : null;
    });
    const auth = new URL(ready.notices.find(n => n.url).url);
    const callback = new URL(auth.searchParams.get('redirect_uri'));
    callback.searchParams.set('code', 'manual-code');
    callback.searchParams.set('state', auth.searchParams.get('state'));
    const submitted = await t.call('POST', `/api/logins/${id}/callback`, { url: callback.toString() });
    assert.equal(submitted.status, 200);
    assert.equal(submitted.json.login.canManualCallback, true, '登录还没结束时允许重新粘贴');
    const done = await waitFor(async () => {
      const r = await t.call('GET', `/api/logins/${id}`);
      return r.json.login.done ? r.json.login : null;
    });
    assert.equal(done.state, 'success');
    const p = await waitFor(async () => {
      const x = (await t.call('GET', '/api/providers')).json.providers.find(y => y.id === 'codex');
      return x.loggedIn === true ? x : null;
    });
    assert.equal(p.loggedIn, true);
    assert.equal((await t.call('POST', `/api/logins/${id}/callback`, { url: callback.toString() })).status, 400);
    assert.equal((await t.call('POST', `/api/logins/${id}/callback`, { url: 'http://evil.example/auth/callback?code=x' })).status, 400);
  } finally { await t.close(); }
});

test('登录 API：取消；非订阅服务商不能登录；超时', async () => {
  const dir = tmp();
  const slow = join(dir, 'slow');
  writeFileSync(slow, `#!${process.execPath}
const argv = process.argv.slice(2);
if (argv[0] === 'auth' && argv[1] === 'login') { process.stdout.write('Paste the code here: '); setInterval(() => {}, 1000); }
else if (argv[0] === 'auth' && argv[1] === 'status') { process.stdout.write('{"loggedIn":false}'); process.exit(0); }
`);
  chmodSync(slow, 0o755);
  const t = await start(dir, { MEETING_LOGIN_TIMEOUT_MS: '1200' });
  try {
    await t.call('PUT', '/api/providers/claude', { bin: slow });
    const started = await t.call('POST', '/api/providers/claude/login', {});
    const id = started.json.login.id;
    await waitFor(async () => (await t.call('GET', `/api/logins/${id}`)).json.login.prompt);
    const timed = await waitFor(async () => {
      const r = await t.call('GET', `/api/logins/${id}`);
      return r.json.login.done ? r.json.login : null;
    });
    assert.equal(timed.state, 'timeout');

    const started2 = await t.call('POST', '/api/providers/claude/login', {});
    const id2 = started2.json.login.id;
    assert.equal((await t.call('POST', `/api/logins/${id2}/cancel`, {})).json.login.state, 'cancelled');

    await t.call('POST', '/api/providers', { id: 'my-api', name: '测试 API', type: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'm' }], apiKey: 'sk-testkey-123456' });
    assert.equal((await t.call('POST', '/api/providers/my-api/login', {})).status, 400);
  } finally { await t.close(); }
});
