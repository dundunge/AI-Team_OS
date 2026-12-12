import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { fakeServer, tmp } from './helpers.mjs';

test('成员测试：预览成员用表单里的服务商 B，请求真的打到 B 的假服务器', async () => {
  const dir = tmp();
  const a = await fakeServer((req, body, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: 'A 回复' } }] })); });
  const b = await fakeServer((req, body, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: 'B 回复' } }] })); });
  const membersFile = join(dir, 'members.json');
  writeFileSync(membersFile, JSON.stringify({ members: [] }));
  const app = createApp({ rootDir: process.cwd(), env: { PATH: process.env.PATH }, membersFile, dataDir: join(dir, 'data') });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json() };
  };
  try {
    await call('POST', '/api/providers', { id: 'a', name: 'A', type: 'openai-chat', baseUrl: a.base, models: [{ id: 'ma' }], apiKey: 'sk-test-a-123456' });
    await call('POST', '/api/providers', { id: 'b', name: 'B', type: 'openai-chat', baseUrl: b.base, models: [{ id: 'mb' }], apiKey: 'sk-test-b-123456' });
    const r = await call('POST', '/api/members/test', { id: 'draft', name: '草稿', providerId: 'b', model: 'mb', effort: '' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(b.reqs.length, 1, 'B 应该收到测试请求');
    assert.equal(a.reqs.length, 0, 'A 不应该收到旧服务商的请求');
    assert.equal(b.reqs[0].body.model, 'mb');
  } finally { app.server.closeAllConnections(); app.server.close(); await a.close(); await b.close(); }
});
