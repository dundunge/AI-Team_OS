// AI 会议室服务：HTTP + SSE，只监听 127.0.0.1。零运行时依赖。
import { createServer as httpServer } from 'node:http';
import { readFileSync, existsSync, statSync, realpathSync } from 'node:fs';
import { join, dirname, extname, normalize, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadEnv, log, redact, redactMessageContent } from './src/env.mjs';
import { publicMember } from './src/config.mjs';
import { baseUrlProblem } from './src/settings.mjs';
import { Registry, resolveEffort, API_CATALOG, SUBSCRIPTIONS } from './src/registry.mjs';
import { LoginManager } from './src/login.mjs';
import { loginSpec, checkStatus, logout as cliLogout, listCliModels } from './src/subscriptions.mjs';
import { CLI_TYPES } from './src/catalog.mjs';
import { listModels } from './src/adapters/http-util.mjs';
import { registerSecret } from './src/env.mjs';
import { speak as defaultSpeak, memberStatus, adapters } from './src/adapters/index.mjs';
import { Store, validId } from './src/store.mjs';
import { Engine } from './src/engine/protocol.mjs';
import { DEFAULT_MATERIALS_BUDGET } from './src/engine/transcript.mjs';
import { loadWorkers, publicWorker, runWorker as bridgeRunWorker, fakeRunWorker, FAKE_WORKER } from './src/bridges.mjs';
import { publicPlaybooks } from './src/engine/playbooks.mjs';
import { TEAM_LIMITS } from './src/engine/team.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

export const FAKE_MEMBERS = [
  { id: 'fake-a', name: '假成员甲', color: '#a78bfa', adapter: 'fake', persona: '测试专用的假成员，不调用任何模型。', maxChars: 300, timeoutSec: 30, enabled: true, fake: true },
  { id: 'fake-b', name: '假成员乙', color: '#f472b6', adapter: 'fake', persona: '测试专用的假成员，不调用任何模型。', maxChars: 300, timeoutSec: 30, enabled: true, fake: true },
  { id: 'fake-c', name: '假成员丙', color: '#facc15', adapter: 'fake', persona: '测试专用的假成员，不调用任何模型。', maxChars: 300, timeoutSec: 30, enabled: true, fake: true },
];

// 工作目录里只有这几种图片可以经看板显示（其他文件只列路径，不经服务端读出来）
const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.txt': 'text/plain; charset=utf-8' };

export const mimeOf = ct => String(ct || '').split(';')[0].trim().toLowerCase();

// 本服务自己的源（浏览器发来的 Origin 只能是这几个）
function selfOrigins(req) {
  const port = req.socket.localPort;
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`];
}

export function createApp({
  rootDir = HERE,
  env = loadEnv(join(rootDir, '.env')),
  membersFile = join(rootDir, 'members.json'),
  dataDir = join(rootDir, 'data'),
  extraMembers = [],
  speak = defaultSpeak,
  // 派活群的动手成员：优先读 meeting-room/bridges-mcp.json（独立归档），否则回退 AI Team/global-mcp.json
  bridgesConfig = env.MEETING_BRIDGES_CONFIG || (existsSync(join(rootDir, 'bridges-mcp.json')) ? join(rootDir, 'bridges-mcp.json') : join(rootDir, '..', 'global-mcp.json')),
  extraWorkers = [],
  runWorker,
  workspaceRoot = join(rootDir, 'workspaces'),
  opener = target => spawn('open', [target], { stdio: 'ignore', detached: true }).unref(),
} = {}) {
  // v0.3：服务商和成员分开（src/registry.mjs）。第一次启动时把 v0.2 的数据迁移过来，迁移前先备份
  const extras = [...(env.MEETING_FAKE_MEMBERS === '1' ? FAKE_MEMBERS : []), ...extraMembers]
    .map(m => ({ maxChars: 600, timeoutSec: 180, enabled: true, ...m }));
  const registry = new Registry({ dataDir, seedFile: membersFile, env, extraMembers: extras });
  if (registry.migration?.backupDir) log.info(`已把 v0.2 的配置迁移到 v0.3，旧文件备份在 ${registry.migration.backupDir}`);
  let list = [];
  const members = new Map();
  const rebuild = () => {
    list = registry.runtimeMembers();
    members.clear();
    for (const m of list) members.set(m.id, m);
  };
  rebuild();
  const sandboxRoot = join(dataDir, 'sandbox');
  const store = new Store(dataDir);
  const clients = new Map(); // roomId -> Set<res>
  // 所有对外消息共用打码：流式、中止、出错和不完整内容持续遮住末尾 key 前缀。
  // 房间详情、消息查询、SSE 初始快照和实时事件都覆盖旧版落盘消息。
  const messageForView = m => (m && typeof m.content === 'string'
    ? { ...m, content: redactMessageContent(m) }
    : m);
  const dataForEvent = (event, data) => {
    if (data && typeof data.content === 'string' && (event === 'message' || event === 'delta')) {
      return { ...data, content: redactMessageContent(event === 'delta' ? { ...data, status: 'streaming' } : data) };
    }
    return data;
  };
  const emit = (roomId, event, data) => {
    const set = clients.get(roomId);
    if (!set?.size) return;
    const payload = `event: ${event}\ndata: ${redact(JSON.stringify(dataForEvent(event, data)))}\n\n`;
    for (const res of set) res.write(payload);
  };
  const materialsBudget = Number(env.MEETING_MATERIALS_BUDGET) > 0 ? Number(env.MEETING_MATERIALS_BUDGET) : DEFAULT_MATERIALS_BUDGET;
  // 房间里可以临时覆盖成员的模型和推理强度（room.memberOverrides）
  const resolveMember = (memberId, override) => registry.resolve(memberId, override || {});
  const fakeOn = env.MEETING_FAKE_MEMBERS === '1';
  const workers = loadWorkers({ configFile: bridgesConfig, extra: [...(fakeOn ? [FAKE_WORKER] : []), ...extraWorkers] });
  const doWork = runWorker || (opts => (opts.worker?.fake ? fakeRunWorker(opts) : bridgeRunWorker(opts)));
  const engine = new Engine({ store, members, speak, emit, sandboxRoot, materialsBudget, resolveMember, workers, runWorker: doWork, workspaceRoot });

  const publicMembers = () => list.map(m => {
    const raw = registry.member(m.id);
    return { ...publicMember(m, memberStatus(m)), providerId: m.providerId || '', providerName: m.providerName || '', modelSet: raw?.model ?? m.model ?? '', effortSet: raw?.effort ?? '', effortLevel: m.effortLevel || '', builtin: raw ? !!raw.builtin : true, custom: raw ? !raw.builtin : false };
  });

  // 订阅服务商的登录状态（由官方 CLI 查询；只缓存固定文案）
  const authStatus = new Map();
  const refreshStatus = async (id) => {
    const rp = registry.runtimeProvider(id);
    if (!rp || !CLI_TYPES.includes(rp.type)) return null;
    const r = await checkStatus(rp, sandboxRoot);
    authStatus.set(id, { ...r, checkedAt: new Date().toISOString() });
    rebuild();
    return authStatus.get(id);
  };
  const loginSpecs = new Map();
  const logins = new LoginManager({
    timeoutMs: Number(env.MEETING_LOGIN_TIMEOUT_MS) > 0 ? Number(env.MEETING_LOGIN_TIMEOUT_MS) : 10 * 60 * 1000,
    onFinish: async (s) => { loginSpecs.get(s.id)?.cleanup?.(); loginSpecs.delete(s.id); await refreshStatus(s.providerId); },
  });

  const providerStatus = (p) => {
    if (CLI_TYPES.includes(p.type)) {
      let a = authStatus.get(p.id);
      // 上次检查之后，真实发言撞到登录问题（或又成功了）：以发言的结果为准
      const live = adapters[p.type]?.authState?.();
      if (live && live.loggedIn !== null && live.at > Date.parse(a?.checkedAt || 0) && live.loggedIn !== a?.loggedIn) {
        a = live.loggedIn
          ? { loggedIn: true, label: '已登录（刚才调用成功）', checkedAt: new Date(live.at).toISOString() }
          : { loggedIn: false, label: live.expired ? '登录已失效（调用返回 401）' : '未登录（调用被拒）', checkedAt: new Date(live.at).toISOString() };
      }
      return { configured: a?.loggedIn === true, status: a ? a.label : '未确认', loggedIn: a?.loggedIn ?? null, checkedAt: a?.checkedAt || '', login: logins.latest(p.id) };
    }
    const e = registry.effective(p);
    const missing = [!e.baseUrl && 'API 地址', !e.apiKey && 'API key'].filter(Boolean);
    return { configured: !missing.length, status: missing.length ? `缺少 ${missing.join('、')}` : 'API 密钥已配置' };
  };
  const publicProviders = () => registry.providers.map(p => registry.publicProvider(p, providerStatus(p)));
  const catalogView = () => ({
    catalog: API_CATALOG.map(c => ({ id: c.id, name: c.name, type: c.type, baseUrl: c.baseUrl, needsBaseUrl: !!c.needsBaseUrl, hint: c.hint || '', keyEnv: c.apiKeyEnv || '', models: c.models })),
    subscriptions: SUBSCRIPTIONS.map(s => ({ id: s.id, type: s.type, name: s.name, account: s.account, loginHint: s.loginHint })),
  });

  // 用一个临时成员试一次（服务商编辑稿 + 模型 + 推理强度）
  const draftMember = (provider, baseUrl, apiKey, model, effortLevel) => {
    model = model || provider.models?.[0]?.id || '';
    const entry = provider.models?.find(x => x.id === model);
    const { wire: effort } = resolveEffort(entry, effortLevel);
    return { id: '__test', name: provider.name || '测试', adapter: provider.type, baseUrl, apiKey, model: model || provider.models?.[0]?.id || '', effort, maxChars: 100, timeoutSec: 60, codexHome: join(dataDir, 'codex-home'), bin: provider.bin, apiKeyEnv: provider.apiKeyEnv, baseUrlEnv: provider.baseUrlEnv };
  };

  const send = (res, code, body, headers = {}) => {
    // 字符串响应（例如纪要下载）也要打码
    const text = redact(typeof body === 'string' ? body : JSON.stringify(body));
    res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
    res.end(text);
  };

  const readBody = (req, limit = 2_000_000) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(Object.assign(new Error('请求体太大'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('JSON 格式错误'), { status: 400 })); }
    });
    req.on('error', reject);
  });

  const roomView = st => ({ room: st.room, messages: st.messages.map(messageForView), limits: { materialsBudget } });

  async function testMember(mem) {
    const t0 = Date.now();
    try {
      const r = await speak({ member: mem, system: '你是连通性测试助手。只用一句中文回答。', transcript: [{ role: 'user', name: '用户', content: '请用一句话做个自我介绍，并说出你是哪个模型。' }], sandboxRoot });
      return { ok: true, text: r.text, ms: Date.now() - t0 };
    } catch (e) { return { ok: false, code: e.code, error: e.message, ms: Date.now() - t0 }; }
  }

  async function handle(req, res) {
    // 防 DNS 重绑定：只接受本机 Host
    const host = (req.headers.host || '').replace(/:\d+$/, '');
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return send(res, 403, { error: 'forbidden host' });
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;
    const method = req.method;
    // 防跨站：带 Origin 时必须是本服务自己的源；浏览器标明跨站（包括本机其他端口）也拒绝
    const origin = req.headers.origin;
    if (origin !== undefined && !selfOrigins(req).includes(origin)) return send(res, 403, { error: 'forbidden origin' });
    const sfs = req.headers['sec-fetch-site'];
    if (sfs === 'cross-site' || sfs === 'same-site') return send(res, 403, { error: 'forbidden origin' });
    // 写操作必须是 JSON：按 MIME 本体精确比较（text/plain; x=application/json 这类不经预检的请求被拒绝）
    if (method !== 'GET' && method !== 'HEAD' && mimeOf(req.headers['content-type']) !== 'application/json') {
      return send(res, 415, { error: '请使用 application/json' });
    }

    if (!p.startsWith('/api/')) return serveStatic(p, res);

    let m;
    if (p === '/api/members' && method === 'GET') return send(res, 200, { members: publicMembers() });
    // ---------- 服务商 ----------
    if (p === '/api/providers' && method === 'GET') return send(res, 200, { providers: publicProviders(), ...catalogView() });
    if (p === '/api/providers' && method === 'POST') {
      const b = await readBody(req);
      try { registry.createProvider(b); } catch (e) { return send(res, 400, { error: e.message }); }
      rebuild();
      return send(res, 201, { providers: publicProviders(), members: publicMembers() });
    }
    // 获取可用模型（不保存）：HTTP 类请求 {地址}/models，订阅类调用官方 CLI（grok models / codex debug models / 内置目录）
    if ((p === '/api/providers/models' || p === '/api/models') && method === 'POST') {
      const b = await readBody(req);
      const pid = b.providerId || (b.memberId ? registry.member(b.memberId)?.providerId : '');
      const cur = pid ? registry.provider(pid) : null;
      if (pid && !cur) return send(res, 404, { error: '没有这个服务商' });
      if (cur && CLI_TYPES.includes(cur.type)) {
        try { return send(res, 200, { models: await listCliModels(registry.runtimeProvider(cur.id), sandboxRoot) }); }
        catch (e) { return send(res, 200, { models: [], error: e.message }); }
      }
      let pv;
      try { pv = registry.previewProvider(b, cur); } catch (e) { return send(res, 400, { error: e.message }); }
      if (!pv.baseUrl) return send(res, 400, { error: '请先填写 API 地址，再获取。' });
      const urlProblem = baseUrlProblem(pv.baseUrl);
      if (urlProblem) return send(res, 400, { error: urlProblem });
      try { return send(res, 200, { models: (await listModels({ baseUrl: pv.baseUrl, apiKey: pv.apiKey })).map(id => ({ id })) }); }
      catch (e) { return send(res, 200, { models: [], error: e.message }); }
    }
    // 用表单当前的值测试（不保存）。key 留空时，只有地址和已保存的完全相同才沿用已保存的 key
    if (p === '/api/providers/test' && method === 'POST') {
      const b = await readBody(req);
      const cur = b.providerId ? registry.provider(b.providerId) : null;
      if (b.providerId && !cur) return send(res, 404, { error: '没有这个服务商' });
      if (cur && CLI_TYPES.includes(cur.type)) {
        const rp = registry.runtimeProvider(cur.id);
        return send(res, 200, await testMember(draftMember(rp, '', '', b.model, b.effort)));
      }
      let pv;
      try { pv = registry.previewProvider(b, cur); } catch (e) { return send(res, 200, { ok: false, error: e.message }); }
      const prov = { ...pv.provider, models: Array.isArray(b.models) ? b.models : pv.provider.models };
      return send(res, 200, await testMember(draftMember(prov, pv.baseUrl, pv.apiKey, b.model, b.effort)));
    }
    if ((m = p.match(/^\/api\/providers\/([\w-]+)$/)) && (method === 'PUT' || method === 'DELETE')) {
      if (!registry.provider(m[1])) return send(res, 404, { error: '没有这个服务商' });
      try {
        if (method === 'PUT') registry.updateProvider(m[1], await readBody(req));
        else registry.removeProvider(m[1]);
      } catch (e) { return send(res, 400, { error: e.message }); }
      rebuild();
      return send(res, 200, { providers: publicProviders(), members: publicMembers() });
    }
    // ---------- 订阅登录（只通过官方 CLI） ----------
    if ((m = p.match(/^\/api\/providers\/([\w-]+)\/(status|login|logout)$/)) && method === 'POST') {
      const rp = registry.runtimeProvider(m[1]);
      if (!rp) return send(res, 404, { error: '没有这个服务商' });
      if (!CLI_TYPES.includes(rp.type)) return send(res, 400, { error: '只有订阅服务商需要登录' });
      if (m[2] === 'status') return send(res, 200, { status: await refreshStatus(rp.id), providers: publicProviders() });
      if (m[2] === 'logout') {
        let result;
        try { result = await cliLogout(rp, sandboxRoot); }
        catch (e) {
          await refreshStatus(rp.id);
          return send(res, 200, { ok: false, error: '退出登录失败：官方命令行没有响应，请在终端运行该服务商的 logout 命令检查' });
        }
        if (!result?.ok) {
          await refreshStatus(rp.id);
          return send(res, 200, { ok: false, error: '退出登录失败：官方命令行返回失败，请在终端运行该服务商的 logout 命令检查' });
        }
        await refreshStatus(rp.id);
        return send(res, 200, { ok: true, providers: publicProviders() });
      }
      const spec = loginSpec(rp, sandboxRoot);
      if (!spec.bin) { spec.cleanup(); return send(res, 400, { error: '找不到这个服务商的官方命令行' }); }
      const view = logins.start(spec);
      log.info(`已启动 ${rp.name} 的官方命令行登录流程（${view.id}）`);
      loginSpecs.set(view.id, spec);
      // 例如程序不存在时 start 会立即结束，这时 onFinish 还没来得及拿到 spec
      if (view.done) { spec.cleanup?.(); loginSpecs.delete(view.id); }
      return send(res, 201, { login: view });
    }
    if ((m = p.match(/^\/api\/logins\/(login-[0-9a-f]+)(\/answer|\/cancel|\/callback)?$/))) {
      const view = logins.view(m[1]);
      if (!view) return send(res, 404, { error: '没有这次登录' });
      if (!m[2] && method === 'GET') return send(res, 200, { login: view });
      if (m[2] === '/cancel' && method === 'POST') return send(res, 200, { login: logins.cancel(m[1]) });
      if (m[2] === '/answer' && method === 'POST') {
        const b = await readBody(req);
        try { return send(res, 200, { login: logins.answer(m[1], b.text) }); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
      // 浏览器授权：把用户粘贴的回调地址交给这次登录的本机 CLI（只允许 localhost）
      if (m[2] === '/callback' && method === 'POST') {
        const b = await readBody(req);
        try { return send(res, 200, { login: await logins.submitCallback(m[1], b.url) }); }
        catch (e) { return send(res, 400, { error: e.message }); }
      }
    }
    // ---------- 成员 ----------
    if (p === '/api/members' && method === 'POST') {
      const b = await readBody(req);
      try { registry.createMember(b); } catch (e) { return send(res, 400, { error: e.message }); }
      rebuild();
      return send(res, 201, { members: publicMembers() });
    }
    if ((m = p.match(/^\/api\/members\/([\w-]+)$/)) && (method === 'PUT' || method === 'DELETE')) {
      const mem = registry.member(m[1]);
      if (!mem) return send(res, 404, { error: registry.extraMembers.some(x => x.id === m[1]) ? '测试成员不能修改' : '没有这个成员' });
      let affected = [];
      try {
        if (method === 'PUT') registry.updateMember(mem.id, await readBody(req));
        else registry.removeMember(mem.id);
      } catch (e) { return send(res, 400, { error: e.message }); }
      rebuild();
      // 删除正在被房间使用的成员：从这些房间移出，主控改由剩下的第一个成员担任，并在房间里留一条说明
      if (method === 'DELETE') affected = engine.removeMember(mem.id, mem.name);
      return send(res, 200, { members: publicMembers(), affectedRooms: affected });
    }
    // 还没保存的成员：用表单里的服务商、模型和推理强度试一次
    if (p === '/api/members/test' && method === 'POST') {
      const b = await readBody(req);
      try { return send(res, 200, await testMember(registry.previewMember(b))); }
      catch (e) { return send(res, 400, { error: e.message }); }
    }
    if ((m = p.match(/^\/api\/members\/([\w-]+)\/test$/)) && method === 'POST') {
      const b = await readBody(req);
      const mem = resolveMember(m[1], { model: b.model, effort: b.effort });
      if (!mem) return send(res, 404, { error: '没有这个成员' });
      return send(res, 200, await testMember(mem));
    }
    // 派活群用到的：动手成员（MCP 桥）、主持人剧本、上限
    if (p === '/api/team' && method === 'GET') {
      return send(res, 200, { workers: [...workers.values()].map(publicWorker), playbooks: publicPlaybooks(), limits: { hostTurns: TEAM_LIMITS.hostTurns, batch: TEAM_LIMITS.batch } });
    }
    if (p === '/api/rooms' && method === 'GET') return send(res, 200, { rooms: engine.list() });
    if (p === '/api/rooms' && method === 'POST') {
      const b = await readBody(req);
      if (!b.topic?.trim()) return send(res, 400, { error: '请填写议题' });
      const ids = Array.isArray(b.memberIds) ? b.memberIds
        : list.filter(x => x.enabled && memberStatus(x).configured).map(x => x.id);
      const room = engine.createRoom({ ...b, memberIds: ids });
      return send(res, 201, { room });
    }
    if ((m = p.match(/^\/api\/rooms\/([\w-]+)(\/.*)?$/))) {
      const id = m[1];
      const sub = m[2] || '';
      if (!validId(id)) return send(res, 404, { error: '没有这个房间' });
      const st = engine.get(id);
      if (!st) return send(res, 404, { error: '没有这个房间' });
      if (sub === '' && method === 'GET') return send(res, 200, roomView(st));
      if (sub === '' && method === 'PATCH') return send(res, 200, { room: engine.update(id, await readBody(req)) });
      if (sub === '/messages' && method === 'GET') {
        const since = Number(url.searchParams.get('since') || 0);
        return send(res, 200, { messages: st.messages.filter(x => x.seq > since).map(messageForView) });
      }
      if (sub === '/messages' && method === 'POST') {
        const b = await readBody(req);
        try {
          const msg = await engine.post(id, { content: b.content, memberId: b.memberId });
          if (!msg) return send(res, 400, { error: '内容为空' });
          return send(res, 201, { message: msg });
        } catch (e) { return send(res, 400, { error: e.message }); }
      }
      if (sub === '/control' && method === 'POST') {
        const b = await readBody(req);
        const ok = ['start', 'resume', 'pause', 'skip_to_resolution', 'end', 'summarize'];
        if (!ok.includes(b.action)) return send(res, 400, { error: '未知操作' });
        return send(res, 200, { room: engine.control(id, b.action) });
      }
      if (sub === '/materials' && method === 'POST') {
        const b = await readBody(req);
        if (!String(b.content || '').trim()) return send(res, 400, { error: '资料内容为空' });
        return send(res, 201, { material: engine.addMaterial(id, b) });
      }
      if ((m = sub.match(/^\/materials\/([\w-]+)$/)) && method === 'DELETE') {
        engine.removeMaterial(id, m[1]);
        return send(res, 200, { ok: true });
      }
      // 工作目录里的图片（动手成员画的图）：只给图片类型，路径解析后必须还在工作目录里
      if ((m = sub.match(/^\/files\/(.+)$/)) && method === 'GET') {
        let rel = '';
        try { rel = decodeURIComponent(m[1]); } catch { return send(res, 404, { error: 'not found' }); }
        const type = IMAGE_MIME[extname(rel).toLowerCase()];
        const real = type && !rel.includes('\0') ? insideWorkspace(st.room, rel) : null;
        let info = null;
        try { info = real ? statSync(real) : null; } catch {}
        if (!info?.isFile() || info.size > MAX_IMAGE_BYTES) return send(res, 404, { error: 'not found' });
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" });
        return res.end(readFileSync(real));
      }
      // 在访达里打开工作目录，或用默认浏览器打开里面的一个 .html（原型）。别的文件类型不打开
      if (sub === '/open' && method === 'POST') {
        const b = await readBody(req);
        if (st.room.mode !== 'team') return send(res, 400, { error: '只有派活群有工作目录' });
        const rel = String(b.path || '');
        if (rel && !/\.html?$/i.test(rel)) return send(res, 400, { error: '只能打开 .html 文件' });
        const target = insideWorkspace(st.room, rel);
        if (!target) return send(res, 404, { error: rel ? '工作目录里没有这个文件' : '工作目录还没有建（还没有动手成员干过活）' });
        try { opener(target); } catch (e) { return send(res, 500, { error: `打不开：${e.message}` }); }
        return send(res, 200, { ok: true });
      }
      if (sub === '/minutes' && method === 'GET') {
        const md = engine.minutes(id);
        try { store.writeMinutes(id, md); } catch {}
        return send(res, 200, md, {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': `attachment; filename="minutes-${id}.md"`,
        });
      }
      if (sub === '/events' && method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write(`event: snapshot\ndata: ${redact(JSON.stringify(roomView(st)))}\n\n`);
        if (!clients.has(id)) clients.set(id, new Set());
        clients.get(id).add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 20000);
        req.on('close', () => { clearInterval(ping); clients.get(id)?.delete(res); });
        return;
      }
    }
    return send(res, 404, { error: 'not found' });
  }

  // 把相对路径解析到本群工作目录里的真实路径；跳出工作目录（包括经符号链接）或不存在都返回 null
  function insideWorkspace(room, rel) {
    try {
      const root = realpathSync(engine.workspaceOf(room));
      const real = realpathSync(resolve(root, rel || '.'));
      return real === root || real.startsWith(root + sep) ? real : null;
    } catch { return null; }
  }

  function serveStatic(p, res) {
    const rel = p === '/' ? 'index.html' : p.slice(1);
    const file = normalize(join(rootDir, 'web', rel));
    if (!file.startsWith(join(rootDir, 'web')) || !existsSync(file) || !statSync(file).isFile()) return send(res, 404, 'not found');
    res.writeHead(200, {
      'content-type': MIME[extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
      'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'",
      'x-content-type-options': 'nosniff',
    });
    res.end(readFileSync(file));
  }

  const server = httpServer((req, res) => {
    handle(req, res).catch(e => {
      log.error('request failed', e);
      if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : '服务器内部错误' });
    });
  });

  async function probe() {
    await Promise.all(SUBSCRIPTIONS.map(s => refreshStatus(s.id).catch(() => {})));
  }

  return { server, engine, members, workers, get list() { return list; }, publicMembers, publicProviders, probe, registry, logins };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  const app = createApp();
  const env = loadEnv(join(HERE, '.env'));
  const port = Number(env.PORT || 4173);
  app.server.listen(port, '127.0.0.1', async () => {
    log.info(`AI 会议室已启动：http://127.0.0.1:${port}`);
    await app.probe();
    for (const m of app.publicMembers()) log.info(`  - ${m.name.padEnd(12)} ${m.adapter.padEnd(17)} ${m.status}${m.hint ? '：' + m.hint : ''}`);
  });
}
