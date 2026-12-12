import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, statSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { SettingsStore, apiKeyProblem, baseUrlProblem } from '../src/settings.mjs';
import { cleanModels } from '../src/registry.mjs';
import { fakeServer, tmp } from './helpers.mjs';

const PANEL_KEY = 'sk-panel-SECRET-9876543210';
const ENV_KEY = 'sk-envfile-SECRET-1234567890';

test('密钥格式校验（同 DSH）', () => {
  assert.equal(apiKeyProblem(''), null);
  assert.equal(apiKeyProblem(undefined), null);
  assert.equal(apiKeyProblem('sk-abc_DEF.123'), null);
  assert.equal(apiKeyProblem('ABCD=='), null); // base64 补位不是 NAME=value
  assert.match(apiKeyProblem('   '), /空白/);
  assert.match(apiKeyProblem('DEEPSEEK_API_KEY=sk-1'), /NAME=/);
  assert.match(apiKeyProblem('"sk-abc"'), /引号/);
  assert.match(apiKeyProblem('sk abc'), /空格/);
});

test('模型目录校验（同 DSH）：ID 不能为空/重复，推理档位必须有值和默认档', () => {
  assert.deepEqual(cleanModels([{ id: 'm1', name: '一', contextWindow: 128000, input: ['text', 'image', 'nope'] }]), [{ id: 'm1', name: '一', contextWindow: 128000, input: ['text', 'image'] }]);
  assert.throws(() => cleanModels([{ id: '' }]), /模型 ID 不能为空/);
  assert.throws(() => cleanModels([{ id: 'a' }, { id: 'a' }]), /不能重复/);
  assert.throws(() => cleanModels([{ id: 'a', reasoningEfforts: { off: null, high: '' } }]), /API 参数值/);
  assert.throws(() => cleanModels([{ id: 'a', reasoningEfforts: { off: null } }]), /至少添加一个 Off/);
  assert.throws(() => cleanModels([{ id: 'a', reasoningEfforts: { off: null, high: 'high' }, defaultEffort: 'low' }]), /默认档位/);
  assert.deepEqual(cleanModels([{ id: 'a', reasoningEfforts: { off: null, high: 'high' }, defaultEffort: 'high' }])[0].defaultEffort, 'high');
});

test('密钥文件权限 600；权限被放宽时拒绝读取', () => {
  const dir = tmp();
  const s = new SettingsStore(dir);
  s.update('deepseek', { apiKey: PANEL_KEY }, { adapter: 'openai-chat' });
  const f = join(dir, 'secrets.json');
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.equal(new SettingsStore(dir).keyFor('deepseek'), PANEL_KEY);
  assert.ok(!readFileSync(join(dir, 'settings.json'), 'utf8').includes(PANEL_KEY), '配置文件里不能有密钥');
  chmodSync(f, 0o644);
  assert.throws(() => new SettingsStore(dir), /chmod 600/);
});

test('留空保留密钥；clearKey 删除；CLI 成员不能改协议和地址', () => {
  const s = new SettingsStore(tmp());
  s.update('x', { apiKey: PANEL_KEY }, { adapter: 'openai-chat' });
  s.update('x', { model: 'm2' }, { adapter: 'openai-chat' });
  assert.equal(s.keyFor('x'), PANEL_KEY);
  s.update('x', { clearKey: true }, { adapter: 'openai-chat' });
  assert.equal(s.keyFor('x'), '');
  s.update('claude', { adapter: 'openai-chat', baseUrl: 'http://evil', model: 'sonnet' }, { adapter: 'claude-cli' });
  assert.deepEqual(s.apply([{ id: 'claude', adapter: 'claude-cli' }])[0], { id: 'claude', adapter: 'claude-cli', model: 'sonnet' });
  assert.throws(() => s.update('x', { baseUrl: 'ftp://a' }, { adapter: 'openai-chat' }), /http/);
  assert.throws(() => s.update('x', { adapter: 'grok-cli' }, { adapter: 'openai-chat' }), /协议/);
});

async function start(env = {}, dir = tmp()) {
  const membersFile = join(dir, 'members.json');
  writeFileSync(membersFile, JSON.stringify({ members: [
    { id: 'ds', name: 'DeepSeek', adapter: 'openai-chat', model: 'deepseek-chat', baseUrlEnv: 'DS_BASE', apiKeyEnv: 'DS_KEY' },
  ] }));
  const upstream = await fakeServer((req, body, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(req.headers.authorization === `Bearer ${PANEL_KEY}` ? 200 : 401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'model-b' }, { id: 'model-a' }, { id: 'model-a' }] }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: `用的是 ${body.model}` } }] }));
  });
  const app = createApp({ rootDir: process.cwd(), env: { PATH: process.env.PATH, ...env }, membersFile, dataDir: join(dir, 'data') });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const bodies = [];
  const call = async (method, p, b) => {
    const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined });
    const t = await r.text(); bodies.push(t);
    return { status: r.status, json: JSON.parse(t) };
  };
  return { app, upstream, call, bodies, dir, dataDir: join(dir, 'data'), close: async () => { app.server.closeAllConnections(); app.server.close(); await upstream.close(); } };
}

test('面板配置：服务商填地址和 key 后，用它的成员就可用；key 从不返回', async () => {
  const t = await start();
  try {
    let ds = (await t.call('GET', '/api/members')).json.members.find(m => m.id === 'ds');
    assert.equal(ds.configured, false);
    assert.equal(ds.keySource, 'none');
    assert.equal(ds.providerId, 'ds', 'v0.2 的 HTTP 成员迁移成同 id 的服务商');
    const r = await t.call('PUT', '/api/providers/ds', { baseUrl: t.upstream.base + '/', apiKey: PANEL_KEY });
    assert.equal(r.status, 200);
    const prov = r.json.providers.find(p => p.id === 'ds');
    assert.equal(prov.keySource, 'panel');
    assert.equal(prov.baseUrl, t.upstream.base); // 去掉了末尾的 /
    await t.call('PUT', '/api/members/ds', { model: 'deepseek-reasoner' });
    ds = (await t.call('GET', '/api/members')).json.members.find(m => m.id === 'ds');
    assert.equal(ds.configured, true);
    const test1 = await t.call('POST', '/api/members/ds/test', {});
    assert.equal(test1.json.ok, true);
    assert.match(test1.json.text, /deepseek-reasoner/);
    assert.equal(t.upstream.reqs.at(-1).headers.authorization, `Bearer ${PANEL_KEY}`);
    // 获取可用模型：key 留空时用已保存的 key；去重并排序
    const ms = await t.call('POST', '/api/providers/models', { providerId: 'ds' });
    assert.deepEqual(ms.json.models.map(m => m.id), ['model-a', 'model-b']);
    // 坏 key 格式被拒绝
    assert.equal((await t.call('PUT', '/api/providers/ds', { apiKey: 'DS_KEY=abc' })).status, 400);
    assert.ok(!t.bodies.join('\n').includes(PANEL_KEY), '密钥出现在了 API 响应里');
  } finally { await t.close(); }
});

test('面板 key 优先于 .env；清除面板 key 后回落到 .env', async () => {
  const t = await start({ DS_KEY: ENV_KEY });
  try {
    await t.call('PUT', '/api/providers/ds', { baseUrl: t.upstream.base });
    let p = (await t.call('GET', '/api/providers')).json.providers.find(x => x.id === 'ds');
    assert.equal(p.keySource, 'env');
    assert.equal(p.keyEnv, 'DS_KEY');
    await t.call('PUT', '/api/providers/ds', { apiKey: PANEL_KEY });
    await t.call('POST', '/api/members/ds/test', {});
    assert.equal(t.upstream.reqs.at(-1).headers.authorization, `Bearer ${PANEL_KEY}`);
    await t.call('PUT', '/api/providers/ds', { clearKey: true });
    await t.call('POST', '/api/members/ds/test', {});
    assert.equal(t.upstream.reqs.at(-1).headers.authorization, `Bearer ${ENV_KEY}`);
    const all = t.bodies.join('\n');
    assert.ok(!all.includes(PANEL_KEY) && !all.includes(ENV_KEY));
  } finally { await t.close(); }
});

test('添加自定义服务商和成员：能参会；删除服务商时一并删掉 key，被成员使用时拒绝删除', async () => {
  const t = await start();
  try {
    assert.equal((await t.call('POST', '/api/providers', { id: '9bad', baseUrl: 'http://127.0.0.1:1', models: [{ id: 'm' }] })).status, 400);
    assert.equal((await t.call('POST', '/api/providers', { id: 'ds', baseUrl: 'http://127.0.0.1:1', models: [{ id: 'm' }] })).status, 400, 'ID 重复');
    assert.match((await t.call('POST', '/api/providers', { id: 'no-model', baseUrl: 'http://127.0.0.1:1', models: [] })).json.error, /至少需要一个模型/);
    const r = await t.call('POST', '/api/providers', { id: 'my-relay', name: '我的中转', type: 'openai-responses', baseUrl: t.upstream.base, models: [{ id: 'gpt-x' }], apiKey: PANEL_KEY });
    assert.equal(r.status, 201);
    const p = r.json.providers.find(x => x.id === 'my-relay');
    assert.equal(p.custom, true);
    assert.equal(p.type, 'openai-responses');
    const m = (await t.call('POST', '/api/members', { id: 'relay-guy', name: '中转君', providerId: 'my-relay', model: 'gpt-x' })).json.members.find(x => x.id === 'relay-guy');
    assert.equal(m.configured, true);
    assert.equal(m.adapter, 'openai-responses');
    assert.equal(m.custom, true);
    // 新成员默认被邀请进新会议
    const room = (await t.call('POST', '/api/rooms', { topic: 't' })).json.room;
    assert.ok(room.memberIds.includes('relay-guy'));
    const creds = join(t.dataDir, 'secrets.json');
    assert.ok(readFileSync(creds, 'utf8').includes(PANEL_KEY));
    // 还有成员在用：拒绝删除服务商
    assert.match((await t.call('DELETE', '/api/providers/my-relay', {})).json.error, /中转君/);
    await t.call('DELETE', '/api/members/relay-guy', {});
    const d = await t.call('DELETE', '/api/providers/my-relay', {});
    assert.ok(!d.json.providers.some(x => x.id === 'my-relay'));
    assert.ok(!readFileSync(creds, 'utf8').includes(PANEL_KEY), '删除服务商要一并删除 key');
    assert.equal((await t.call('DELETE', '/api/providers/claude', {})).status, 400, '订阅服务商不能删除');
    assert.ok(!t.bodies.join('\n').includes(PANEL_KEY));
  } finally { await t.close(); }
});

test('地址规则：只允许 http(s)，公网必须 https', () => {
  assert.equal(baseUrlProblem('https://api.deepseek.com'), null);
  assert.equal(baseUrlProblem('http://127.0.0.1:4199/v1'), null);
  assert.equal(baseUrlProblem('http://localhost:8080/v1'), null);
  assert.equal(baseUrlProblem('http://192.168.1.20/v1'), null);
  assert.match(baseUrlProblem('http://api.example.com/v1'), /https/);
  assert.match(baseUrlProblem('http://8.8.8.8/v1'), /https/);
  assert.match(baseUrlProblem('ftp://x'), /http/);
  assert.match(baseUrlProblem('https://user:pw@x.com'), /用户名或密码/);
});

test('页面只显示末 4 位；用表单当前值测试（不保存）', async () => {
  const t = await start();
  try {
    await t.call('PUT', '/api/providers/ds', { baseUrl: t.upstream.base, apiKey: PANEL_KEY });
    const p = (await t.call('GET', '/api/providers')).json.providers.find(x => x.id === 'ds');
    assert.equal(p.keyTail, PANEL_KEY.slice(-4));
    // 草稿测试：换一个模型名，不保存
    const r = await t.call('POST', '/api/providers/test', { providerId: 'ds', model: 'draft-model' });
    assert.equal(r.json.ok, true);
    assert.match(r.json.text, /draft-model/);
    assert.equal(t.upstream.reqs.at(-1).headers.authorization, `Bearer ${PANEL_KEY}`); // key 留空沿用已保存的
    assert.equal((await t.call('GET', '/api/members')).json.members.find(m => m.id === 'ds').model, 'deepseek-chat', '测试不能保存');
    // 新服务商（还没保存）也能测
    const r2 = await t.call('POST', '/api/providers/test', { id: 'new-one', type: 'openai-chat', baseUrl: t.upstream.base, model: 'm-new', apiKey: 'sk-draft-only-1234567' });
    assert.equal(r2.json.ok, true);
    assert.ok(!(await t.call('GET', '/api/providers')).json.providers.some(x => x.id === 'new-one'));
    const bad = await t.call('POST', '/api/providers/test', { id: 'x', baseUrl: 'http://public.example.com/v1', model: 'm' });
    assert.equal(bad.json.ok, false);
    assert.match(bad.json.error, /https/);
    const all = t.bodies.join('\n');
    assert.ok(!all.includes(PANEL_KEY) && !all.includes('sk-draft-only-1234567'));
  } finally { await t.close(); }
});

test('还没保存的成员：可以用表单里的服务商、模型和推理强度测试，不创建成员', async () => {
  const t = await start();
  try {
    await t.call('PUT', '/api/providers/ds', { baseUrl: t.upstream.base, apiKey: PANEL_KEY });
    const before = (await t.call('GET', '/api/members')).json.members.length;
    const r = await t.call('POST', '/api/members/test', { id: 'draft-member', name: '草稿成员', providerId: 'ds', model: 'draft-model' });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.match(r.json.text, /draft-model/);
    assert.equal((await t.call('GET', '/api/members')).json.members.length, before, '测试不能创建成员');
    assert.equal((await t.call('POST', '/api/members/test', { providerId: 'nope' })).status, 400);
  } finally { await t.close(); }
});

test('新增、编辑、删除服务商和成员后，重启服务能恢复', async () => {
  const dir = tmp();
  let t = await start({}, dir);
  const upstreamBase = t.upstream.base;
  await t.call('POST', '/api/providers', { id: 'relay-a', name: '中转A', type: 'openai-responses', baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'ma' }, { id: 'ma2', reasoningEfforts: { off: null, high: 'high' }, defaultEffort: 'high' }], apiKey: PANEL_KEY });
  await t.call('POST', '/api/members', { id: 'm-a', name: '成员A', color: '#123456', providerId: 'relay-a', model: 'ma', persona: '挑刺', maxChars: 321 });
  await t.call('POST', '/api/members', { id: 'm-b', providerId: 'relay-a' });
  await t.call('PUT', '/api/members/m-a', { model: 'ma2', effort: 'high' });
  await t.call('PUT', '/api/providers/ds', { baseUrl: upstreamBase });
  await t.call('PUT', '/api/members/ds', { enabled: false });
  await t.call('DELETE', '/api/members/m-b', {});
  await t.close();
  t = await start({}, dir); // 同一个数据目录，重新启动
  try {
    const ms = (await t.call('GET', '/api/members')).json.members;
    const a = ms.find(m => m.id === 'm-a');
    assert.deepEqual({ name: a.name, color: a.color, adapter: a.adapter, model: a.model, effortLevel: a.effortLevel, persona: a.persona, maxChars: a.maxChars, providerId: a.providerId, custom: a.custom },
      { name: '成员A', color: '#123456', adapter: 'openai-responses', model: 'ma2', effortLevel: 'high', persona: '挑刺', maxChars: 321, providerId: 'relay-a', custom: true });
    assert.ok(!ms.some(m => m.id === 'm-b'));
    assert.equal(ms.find(m => m.id === 'ds').enabled, false);
    const ps = (await t.call('GET', '/api/providers')).json.providers;
    const pa = ps.find(p => p.id === 'relay-a');
    assert.equal(pa.keyTail, PANEL_KEY.slice(-4));
    assert.deepEqual(pa.models[1], { id: 'ma2', reasoningEfforts: { off: null, high: 'high' }, defaultEffort: 'high' });
    assert.equal(ps.find(p => p.id === 'ds').baseUrl, upstreamBase);
  } finally { await t.close(); }
});

test('内置成员只能停用；停用的成员在会上被跳过', async () => {
  const t = await start();
  try {
    const d = await t.call('DELETE', '/api/members/ds', {});
    assert.equal(d.status, 400);
    assert.match(d.json.error, /停用/);
    await t.call('PUT', '/api/providers/ds', { baseUrl: t.upstream.base, apiKey: PANEL_KEY });
    await t.call('PUT', '/api/members/ds', { enabled: false });
    const room = (await t.call('POST', '/api/rooms', { topic: 't', mode: 'chat', memberIds: ['ds'], moderatorId: 'ds' })).json.room;
    const before = t.upstream.reqs.length;
    await t.call('POST', `/api/rooms/${room.id}/messages`, { content: '你好' });
    const msgs = (await t.call('GET', `/api/rooms/${room.id}`)).json.messages;
    assert.ok(msgs.some(m => m.errorCode === 'disabled' && /已停用/.test(m.error)));
    assert.equal(t.upstream.reqs.length, before, '停用的成员不能被调用');
    // 停用的成员不会被默认邀请进新会议
    assert.ok(!(await t.call('POST', '/api/rooms', { topic: 't2' })).json.room.memberIds.includes('ds'));
  } finally { await t.close(); }
});

test('删除正在被房间使用的成员：移出房间，主控转交，并留下说明', async () => {
  const t = await start();
  try {
    await t.call('PUT', '/api/providers/ds', { baseUrl: t.upstream.base, apiKey: PANEL_KEY });
    await t.call('POST', '/api/members', { id: 'relay-x', name: '中转X', providerId: 'ds', model: 'mx' });
    const room = (await t.call('POST', '/api/rooms', { topic: 't', memberIds: ['relay-x', 'ds'], moderatorId: 'relay-x' })).json.room;
    const other = (await t.call('POST', '/api/rooms', { topic: 't', memberIds: ['ds'], moderatorId: 'ds' })).json.room;
    const d = await t.call('DELETE', '/api/members/relay-x', {});
    assert.deepEqual(d.json.affectedRooms, [room.id]);
    const v = (await t.call('GET', `/api/rooms/${room.id}`)).json;
    assert.deepEqual(v.room.memberIds, ['ds']);
    assert.equal(v.room.moderatorId, 'ds');
    assert.ok(v.messages.some(m => m.kind === 'system' && /中转X 已被删除/.test(m.content) && /主控改由 DeepSeek 担任/.test(m.content)));
    assert.equal((await t.call('GET', `/api/rooms/${other.id}`)).json.messages.length, 0, '没用到它的房间不受影响');
    // 会议照常进行
    await t.call('POST', `/api/rooms/${room.id}/control`, { action: 'start' });
    for (let i = 0; i < 100 && (await t.call('GET', `/api/rooms/${room.id}`)).json.room.flow.status !== 'done'; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal((await t.call('GET', `/api/rooms/${room.id}`)).json.room.flow.status, 'done');
  } finally { await t.close(); }
});

test('旧文件名 credentials.json 自动迁移为 secrets.json', () => {
  const dir = tmp();
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ ds: PANEL_KEY }), { mode: 0o600 });
  const s = new SettingsStore(dir);
  assert.equal(s.keyFor('ds'), PANEL_KEY);
  assert.ok(existsSync(join(dir, 'secrets.json')) && !existsSync(join(dir, 'credentials.json')));
});

// ---------- 审计修复 #1：防跨站和 key 外发 ----------
async function raw(base, method, path, headers, body) {
  const r = await fetch(base + path, { method, headers, body });
  return { status: r.status, text: await r.text() };
}

test('审计#1：content-type 必须正好是 application/json；外部 Origin / 跨站请求返回 403', async () => {
  const t = await start();
  try {
    const base = `http://127.0.0.1:${t.app.server.address().port}`;
    const body = JSON.stringify({ topic: 'x' });
    assert.equal((await raw(base, 'POST', '/api/rooms', { 'content-type': 'text/plain; x=application/json' }, body)).status, 415);
    assert.equal((await raw(base, 'POST', '/api/rooms', { 'content-type': 'application/jsonx' }, body)).status, 415);
    assert.equal((await raw(base, 'POST', '/api/rooms', { 'content-type': 'application/json; charset=utf-8' }, body)).status, 201);
    assert.equal((await raw(base, 'POST', '/api/rooms', { 'content-type': 'application/json', origin: 'https://evil.example' }, body)).status, 403);
    assert.equal((await raw(base, 'POST', '/api/rooms', { 'content-type': 'application/json', origin: 'http://127.0.0.1:1' }, body)).status, 403, '本机其他端口也不行');
    assert.equal((await raw(base, 'GET', '/api/members', { origin: 'https://evil.example' })).status, 403);
    assert.equal((await raw(base, 'POST', '/api/rooms', { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' }, body)).status, 403);
    assert.equal((await raw(base, 'POST', '/api/rooms', { 'content-type': 'application/json', origin: base }, body)).status, 201, '自己的源可以');
    assert.equal((await raw(base, 'POST', '/api/rooms', { 'content-type': 'application/json', origin: base.replace('127.0.0.1', 'localhost') }, body)).status, 201);
  } finally { await t.close(); }
});

test('审计#1：换了地址、key 留空时，测试和获取模型都不会把已保存的 key 发到新地址', async () => {
  const t = await start();
  const evil = await fakeServer((req, body, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.url.endsWith('/models') ? '{"data":[]}' : JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });
  try {
    await t.call('PUT', '/api/providers/ds', { baseUrl: t.upstream.base, apiKey: PANEL_KEY });
    // 同一个地址：带 key（正常使用）
    await t.call('POST', '/api/providers/models', { providerId: 'ds', baseUrl: t.upstream.base + '/' });
    assert.equal(t.upstream.reqs.at(-1).headers.authorization, `Bearer ${PANEL_KEY}`);
    // 换了地址：不带 key
    await t.call('POST', '/api/models', { memberId: 'ds', baseUrl: evil.base }); // 旧接口名也一样
    const tr = await t.call('POST', '/api/providers/test', { providerId: 'ds', baseUrl: evil.base });
    // 测试时不带旧 key，于是在发请求之前就报"未配置 API key"
    assert.equal(tr.json.ok, false);
    assert.match(tr.json.error, /API key/);
    assert.equal(evil.reqs.length, 1);
    for (const r of evil.reqs) assert.ok(!String(r.headers.authorization || '').includes(PANEL_KEY), `新地址收到了旧 key：${r.headers.authorization}`);
    // /api/models 用和保存配置相同的地址校验
    assert.match((await t.call('POST', '/api/providers/models', { baseUrl: 'http://public.example.com/v1' })).json.error, /https/);
    assert.match((await t.call('POST', '/api/providers/models', { baseUrl: 'https://u:p@x.example.com/v1' })).json.error, /用户名或密码/);
    // 保存时把地址换到另一台主机、又没填新 key：拒绝
    const r = await t.call('PUT', '/api/providers/ds', { baseUrl: evil.base.replace('127.0.0.1', 'localhost') });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /重新填写 API key/);
    // 同一台主机只改路径可以
    assert.equal((await t.call('PUT', '/api/providers/ds', { baseUrl: t.upstream.base + '/x' })).status, 200);
    // 清空地址会回落到默认/.env 地址，也不能让旧 key 跟过去
    assert.match((await t.call('PUT', '/api/providers/ds', { baseUrl: '' })).json.error, /重新填写 API key/);
    // 填了新 key 就可以换主机
    assert.equal((await t.call('PUT', '/api/providers/ds', { baseUrl: evil.base, apiKey: 'sk-new-key-for-evil-1234' })).status, 200);
  } finally { await t.close(); await evil.close(); }
});

test('审计#1：.env 的 key 不会因为"清除面板 key"就跟到新主机', async () => {
  const t = await start({ DS_KEY: ENV_KEY });
  const evil = await fakeServer((req, body, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
  });
  try {
    await t.call('PUT', '/api/providers/ds', { baseUrl: t.upstream.base });
    const r = await t.call('PUT', '/api/providers/ds', { baseUrl: evil.base, clearKey: true });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /重新填写 API key/);
    assert.equal(evil.reqs.length, 0);
    // 同时填新 key 就可以换主机
    assert.equal((await t.call('PUT', '/api/providers/ds', { baseUrl: evil.base, apiKey: 'sk-new-for-env-1234567' })).status, 200);
  } finally { await t.close(); await evil.close(); }
});
