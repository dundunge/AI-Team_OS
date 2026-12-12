import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { Store } from '../src/store.mjs';
import { fakeServer, tmp } from './helpers.mjs';

const OLD_KEY = 'sk-migration-test-1234567890';
const OLD_KEY_3P = 'sk-thirdparty-test-0987654321';
const waitFor = async (fn, ms = 3000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('等待超时');
};

// 造一份 v0.2 的数据目录：members.json + data/settings.json + data/secrets.json + 一个旧房间
function legacyData(dir, upstreamBase) {
  writeFileSync(join(dir, 'members.json'), JSON.stringify({
    defaults: { maxChars: 600, timeoutSec: 180 },
    members: [
      { id: 'gpt', name: 'GPT', color: '#10a37f', adapter: 'openai-responses', modelEnv: 'GPT_MODEL', baseUrlEnv: 'GPT_BASE_URL', apiKeyEnv: 'GPT_API_KEY', persona: '唱反调', enabled: true },
      { id: 'deepseek-3p', name: 'DeepSeek（第三方）', color: '#7b8cff', adapter: 'openai-chat', modelEnv: 'DEEPSEEK3P_MODEL', baseUrlEnv: 'DEEPSEEK3P_BASE_URL', apiKeyEnv: 'DEEPSEEK3P_API_KEY', persona: '玩家视角', enabled: true },
    ],
  }));
  mkdirSync(join(dir, 'data'), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'data', 'settings.json'), JSON.stringify({
    members: {
      gpt: { name: 'GPT', color: '#10a37f', adapter: 'openai-responses', baseUrl: upstreamBase, model: 'gpt-6-astra', persona: '唱反调', maxChars: 600, timeoutSec: 180, enabled: true },
      'deepseek-3p': { name: 'DeepSeek（第三方）', color: '#7b8cff', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:7863/v1', model: 'cn:deepseek-v4-flash', persona: '玩家视角', maxChars: 600, timeoutSec: 180, enabled: true },
    },
    custom: [],
  }), { mode: 0o600 });
  writeFileSync(join(dir, 'data', 'secrets.json'), JSON.stringify({ gpt: OLD_KEY, 'deepseek-3p': OLD_KEY_3P }), { mode: 0o600 });
  const room = {
    id: 'room-legacy-0001', title: '迁移前的房间', topic: '旧房间照常可用', mode: 'chat', memberIds: ['gpt'], moderatorId: 'gpt', rounds: 1,
    materials: [{ id: 'mat-old', name: '旧资料', content: '迁移前就有的资料', addedAt: new Date().toISOString() }],
    createdAt: new Date(Date.now() - 60000).toISOString(), flow: { stepIndex: 0, status: 'idle' },
  };
  new Store(join(dir, 'data')).saveRoom(room);
  return room;
}

test('迁移 v0.2 → v0.3：先备份；旧房间、GPT 中转和 DeepSeek 第三方的地址和 key 照常可用', async () => {
  const dir = tmp();
  const upstream = await fakeServer((req, body, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url.endsWith('/responses')) return res.end(JSON.stringify({ output: [{ type: 'message', content: [{ type: 'output_text', text: `中转答复 ${body.model}` }] }], usage: { total_tokens: 3 } }));
    res.end(JSON.stringify({ choices: [{ message: { content: 'chat 答复' } }] }));
  });
  const oldRoom = legacyData(dir, upstream.base);
  const settingsBefore = readFileSync(join(dir, 'data', 'settings.json'), 'utf8');
  const secretsBefore = readFileSync(join(dir, 'data', 'secrets.json'), 'utf8');
  let t = await start(dir);
  try {
    const mig = t.app.registry.migration;
    assert.ok(mig && mig.backupDir, '第一次启动要执行迁移');
    assert.ok(existsSync(join(mig.backupDir, 'settings.json')) && existsSync(join(mig.backupDir, 'secrets.json')) && existsSync(join(mig.backupDir, 'members.seed.json')));
    assert.equal(readFileSync(join(mig.backupDir, 'settings.json'), 'utf8'), settingsBefore);
    assert.equal(readFileSync(join(mig.backupDir, 'secrets.json'), 'utf8'), secretsBefore);
    assert.equal(statSync(join(mig.backupDir, 'secrets.json')).mode & 0o777, 0o600);
    assert.ok(!existsSync(join(dir, 'data', 'settings.json')), '迁移完成后旧的 settings.json 已备份并移走');

    const ps = (await t.call('GET', '/api/providers')).json.providers;
    const gpt = ps.find(p => p.id === 'gpt');
    assert.equal(gpt.type, 'openai-responses');
    assert.equal(gpt.baseUrl, upstream.base);
    assert.equal(gpt.keySource, 'panel');
    assert.equal(gpt.keyTail, OLD_KEY.slice(-4));
    assert.deepEqual(gpt.models.map(m => m.id), ['gpt-6-astra']);
    const ds3 = ps.find(p => p.id === 'deepseek-3p');
    assert.equal(ds3.baseUrl, 'http://127.0.0.1:7863/v1');
    assert.deepEqual(ds3.models.map(m => m.id), ['cn:deepseek-v4-flash']);
    assert.equal(ds3.keyTail, OLD_KEY_3P.slice(-4));
    const ms = (await t.call('GET', '/api/members')).json.members;
    assert.equal(ms.find(m => m.id === 'gpt').modelSet, 'gpt-6-astra');
    assert.equal(ms.find(m => m.id === 'deepseek-3p').providerId, 'deepseek-3p');

    // 迁移后旧房间还在，资料和成员都在
    const room = (await t.call('GET', '/api/rooms/room-legacy-0001')).json;
    assert.equal(room.room.title, oldRoom.title);
    assert.equal(room.room.materials[0].content, '迁移前就有的资料');
    assert.deepEqual(room.room.memberIds, ['gpt']);

    // 旧 key 照常可用于测试：请求真的带上了 key，且用的是迁移过来的地址
    const test1 = await t.call('POST', '/api/providers/test', { providerId: 'gpt' });
    assert.equal(test1.json.ok, true);
    assert.match(test1.json.text, /中转答复 gpt-6-astra/);
    assert.equal(upstream.reqs.at(-1).headers.authorization, `Bearer ${OLD_KEY}`);

    // 旧房间照常发言
    await t.call('POST', '/api/rooms/room-legacy-0001/messages', { content: '迁移后继续聊' });
    const replied = await waitFor(async () => {
      const v = (await t.call('GET', '/api/rooms/room-legacy-0001')).json;
      return v.messages.find(m => m.kind === 'member' && m.status === 'done');
    });
    assert.match(replied.content, /中转答复/);

    // 配置文件里没有 key；响应里也没有完整 key
    const providersJson = readFileSync(join(dir, 'data', 'providers.json'), 'utf8');
    const membersJson = readFileSync(join(dir, 'data', 'members.json'), 'utf8');
    assert.ok(!providersJson.includes(OLD_KEY) && !membersJson.includes(OLD_KEY));
    assert.ok(!t.bodies.join('\n').includes(OLD_KEY) && !t.bodies.join('\n').includes(OLD_KEY_3P));
  } finally { await t.close(); }
  // 再次启动：不应该重复迁移，数据保持一致
  t = await start(dir);
  try {
    assert.equal(t.app.registry.migration, null);
    assert.equal((await t.call('GET', '/api/providers')).json.providers.find(p => p.id === 'gpt').baseUrl, upstream.base);
    assert.equal((await t.call('GET', '/api/rooms/room-legacy-0001')).json.room.title, oldRoom.title);
  } finally { await t.close(); await upstream.close(); }
});

async function start(dir) {
  const app = createApp({ rootDir: process.cwd(), env: { PATH: process.env.PATH }, membersFile: join(dir, 'members.json'), dataDir: join(dir, 'data') });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const bodies = [];
  const call = async (method, p, b) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
    const text = await r.text(); bodies.push(text);
    return { status: r.status, text, json: JSON.parse(text) };
  };
  return { app, call, bodies, close: async () => { app.server.closeAllConnections(); app.server.close(); } };
}
