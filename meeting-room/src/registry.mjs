// v0.3：把"服务商"和"成员"分开（参照 DSH 中"服务商设置"和"Bot 模型选择"的分工）。
//   服务商（provider）：类型、凭据（订阅登录或 API key）、地址、模型目录（每个模型可声明推理档位）
//   成员（member）：名字、颜色、角色设定、字数上限，以及选择的服务商、模型和推理强度
// 文件：data/providers.json、data/members.json（不含 key）、data/secrets.json（按服务商 id 存 key，0600）
// v0.2 的 data/settings.json + data/secrets.json（按成员 id）在第一次启动时迁移，迁移前先备份。
import { readFileSync, existsSync, mkdirSync, copyFileSync, chmodSync, unlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SUBSCRIPTIONS, API_CATALOG, PROTOCOLS, CLI_TYPES, KNOWN_LEVELS } from './catalog.mjs';
import { SettingsStore, writeAtomic, apiKeyProblem, baseUrlProblem, normalizeBaseUrl, keyTail } from './settings.mjs';
import { registerSecret } from './env.mjs';

const ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const VERSION = 3;
const BIN_ENV = { 'claude-cli': 'CLAUDE_BIN', 'grok-cli': 'GROK_BIN', 'codex-cli': 'CODEX_BIN' };
const MODEL_ENV = { 'claude-cli': 'CLAUDE_MODEL', 'grok-cli': 'GROK_MODEL', 'codex-cli': 'CODEX_MODEL' };
const MIGRATED_NAMES = { gpt: 'GPT 中转（Responses）', 'gpt-chat': 'GPT 中转（Chat）', deepseek: 'DeepSeek 官方', 'deepseek-3p': 'DeepSeek 第三方' };

const clone = v => JSON.parse(JSON.stringify(v));
const originOf = v => { try { return new URL(v).origin; } catch { return ''; } };

// ---------- 模型目录校验（照搬 DSH 的规则） ----------
export function cleanModels(models) {
  if (!Array.isArray(models)) throw new Error('模型目录格式不对');
  const seen = new Set();
  return models.map((m, i) => {
    const id = String(m?.id ?? '').trim();
    if (!id) throw new Error(`第 ${i + 1} 个模型：模型 ID 不能为空。`);
    if (seen.has(id)) throw new Error(`模型 ID 不能重复：${id}`);
    seen.add(id);
    const out = { id };
    const name = String(m.name ?? '').trim();
    if (name) out.name = name.slice(0, 80);
    for (const k of ['contextWindow', 'maxTokens']) {
      if (m[k] === undefined || m[k] === null || m[k] === '') continue;
      const n = Number(m[k]);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`${id}：${k === 'contextWindow' ? '上下文窗口' : '最大输出 token 数'}必须是正整数。`);
      out[k] = n;
    }
    if (Array.isArray(m.input)) {
      const input = m.input.filter(x => x === 'text' || x === 'image');
      if (input.length) out.input = [...new Set(input)];
    }
    if (m.reasoningEfforts && typeof m.reasoningEfforts === 'object') {
      const entries = Object.entries(m.reasoningEfforts);
      for (const [level, wire] of entries) {
        if (!/^[a-z][a-z0-9_-]{0,20}$/.test(level)) throw new Error(`${id}：档位名不对：${level}`);
        const ok = typeof wire === 'string' ? wire.trim().length > 0 : (wire === null && level === 'off');
        if (!ok) throw new Error(`${id}：Off 以外的档位都需要填写 API 参数值，且参数值不能为空字符串。`);
      }
      if (!entries.some(([l]) => l !== 'off')) throw new Error(`${id}：至少添加一个 Off 以外的档位；不需要思考请关闭推理等级。`);
      out.reasoningEfforts = Object.fromEntries(entries.map(([l, w]) => [l, typeof w === 'string' ? w.trim() : null]));
      if (m.defaultEffort) {
        if (!Object.hasOwn(out.reasoningEfforts, m.defaultEffort)) throw new Error(`${id}：默认档位必须是已声明的档位之一。`);
        out.defaultEffort = m.defaultEffort;
      }
    }
    return out;
  });
}

// 测试（previewMember）和正式调用（resolve）共用的推理档位解析：
// requested 为空时跟随模型默认档；只有模型声明了这个档位才发送实际值。
export function resolveEffort(entry, requested) {
  const declared = entry?.reasoningEfforts;
  let level = String(requested || '') || entry?.defaultEffort || '';
  if (level && !(declared && Object.hasOwn(declared, level))) level = '';
  return { level, wire: level && declared ? declared[level] : null };
}

export class Registry {
  constructor({ dataDir, seedFile, env = {}, extraMembers = [] }) {
    Object.assign(this, { dataDir, seedFile, env, extraMembers });
    this.providersFile = join(dataDir, 'providers.json');
    this.membersFile = join(dataDir, 'members.json');
    this.secretsFile = join(dataDir, 'secrets.json');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try { chmodSync(dataDir, 0o700); } catch {}
    this.migration = null;
    if (!existsSync(this.providersFile)) this.migration = this.#migrate();
    this.#load();
  }

  // ---------- 读写 ----------
  #load() {
    this.providers = JSON.parse(readFileSync(this.providersFile, 'utf8')).providers;
    this.members = JSON.parse(readFileSync(this.membersFile, 'utf8')).members;
    this.secrets = this.#readSecrets();
    // 内置的订阅服务商总是存在（升级后新加的也补上）
    for (const s of SUBSCRIPTIONS) {
      if (!this.providers.some(p => p.id === s.id)) this.providers.push(this.#subscriptionProvider(s));
    }
    for (const v of Object.values(this.secrets)) registerSecret(v);
  }

  #readSecrets() {
    if (!existsSync(this.secretsFile)) return {};
    const mode = statSync(this.secretsFile).mode & 0o777;
    if (mode & 0o077) throw new Error(`密钥文件 ${this.secretsFile} 的权限太宽（${mode.toString(8)}），为安全起见拒绝读取。请先运行：chmod 600 "${this.secretsFile}"`);
    return JSON.parse(readFileSync(this.secretsFile, 'utf8'));
  }

  #save() {
    writeAtomic(this.providersFile, JSON.stringify({ version: VERSION, providers: this.providers }, null, 2), 0o600);
    writeAtomic(this.membersFile, JSON.stringify({ version: VERSION, members: this.members }, null, 2), 0o600);
  }
  #saveSecrets() { writeAtomic(this.secretsFile, JSON.stringify(this.secrets, null, 2), 0o600); }

  #subscriptionProvider(s) {
    return { id: s.id, type: s.type, name: s.name, subscription: true, models: clone(s.models), binEnv: BIN_ENV[s.type] };
  }

  // ---------- 迁移 v0.2 → v0.3 ----------
  #migrate() {
    const legacyFiles = ['settings.json', 'secrets.json', 'credentials.json'].filter(f => existsSync(join(this.dataDir, f)));
    let backupDir = null;
    if (legacyFiles.length) {
      backupDir = join(this.dataDir, 'backup', `v0.2-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      try { chmodSync(join(this.dataDir, 'backup'), 0o700); } catch {}
      for (const f of legacyFiles) { copyFileSync(join(this.dataDir, f), join(backupDir, f)); chmodSync(join(backupDir, f), 0o600); }
      if (existsSync(this.seedFile)) { copyFileSync(this.seedFile, join(backupDir, 'members.seed.json')); chmodSync(join(backupDir, 'members.seed.json'), 0o600); }
    }
    const legacy = new SettingsStore(this.dataDir); // 读 v0.2 的 settings.json 和按成员 id 存的 key（顺便迁移 credentials.json）
    const seed = existsSync(this.seedFile) ? JSON.parse(readFileSync(this.seedFile, 'utf8')) : { members: [] };
    const d = seed.defaults || {};
    const raw = legacy.apply((seed.members || []).map(m => ({ maxChars: d.maxChars ?? 600, timeoutSec: d.timeoutSec ?? 180, enabled: true, ...m })));
    const providers = SUBSCRIPTIONS.map(s => this.#subscriptionProvider(s));
    const members = [];
    const secrets = {};
    for (const m of raw) {
      const member = {
        id: m.id, name: m.name, color: m.color || '#8b95a7', persona: m.persona || '', maxChars: m.maxChars, timeoutSec: m.timeoutSec,
        enabled: m.enabled !== false, model: m.model || '', effort: '', builtin: !m.custom,
      };
      if (m.modelEnv) member.modelEnv = m.modelEnv;
      if (CLI_TYPES.includes(m.adapter)) {
        member.providerId = SUBSCRIPTIONS.find(s => s.type === m.adapter).id;
      } else if (PROTOCOLS.includes(m.adapter)) {
        // 每个 HTTP 成员原来自带地址和 key：迁移成一个同 id 的服务商，key 原样搬过去
        const p = {
          id: m.id, type: m.adapter, name: MIGRATED_NAMES[m.id] || m.name, custom: !!m.custom,
          baseUrl: m.custom ? (m.baseUrl || '') : (legacy.settings.members[m.id]?.baseUrl || ''),
          defaultBaseUrl: m.custom ? '' : ((seed.members || []).find(x => x.id === m.id)?.baseUrl || ''),
          models: m.model ? [{ id: m.model }] : [],
        };
        const sm = (seed.members || []).find(x => x.id === m.id);
        if (sm?.baseUrlEnv) p.baseUrlEnv = sm.baseUrlEnv;
        if (sm?.apiKeyEnv) p.apiKeyEnv = sm.apiKeyEnv;
        providers.push(p);
        member.providerId = p.id;
        const key = legacy.keyFor(m.id);
        if (key) secrets[p.id] = key;
      } else continue;
      members.push(member);
    }
    if (!members.some(m => m.providerId === 'codex')) {
      members.push({ id: 'codex', name: 'Codex', color: '#6b7280', persona: '你擅长把方案拆成可执行的步骤，盯实现细节和工程风险：哪里会卡住、先做什么、怎么验证。', maxChars: d.maxChars ?? 600, timeoutSec: d.timeoutSec ?? 180, enabled: true, providerId: 'codex', model: '', effort: '', builtin: true });
    }
    this.providers = providers; this.members = members; this.secrets = secrets;
    this.#save();
    this.#saveSecrets();
    if (existsSync(join(this.dataDir, 'settings.json'))) unlinkSync(join(this.dataDir, 'settings.json')); // 已备份
    return { backupDir, migratedFrom: legacyFiles, providers: providers.map(p => p.id), members: members.map(m => m.id) };
  }

  // ---------- 解析成适配器用的成员 ----------
  provider(id) { return this.providers.find(p => p.id === id); }
  member(id) { return this.members.find(m => m.id === id); }
  keyFor(providerId) { return this.secrets[providerId] || ''; }

  // 服务商实际生效的地址和 key（面板 > .env > 目录默认值）
  effective(p) {
    const env = this.env;
    const saved = this.keyFor(p.id);
    const envKey = p.apiKeyEnv ? env[p.apiKeyEnv] || '' : '';
    registerSecret(envKey);
    return {
      baseUrl: normalizeBaseUrl(p.baseUrl || (p.baseUrlEnv && env[p.baseUrlEnv]) || p.defaultBaseUrl || ''),
      apiKey: saved || envKey,
      keySource: saved ? 'panel' : (envKey ? 'env' : 'none'),
      bin: p.bin || (p.binEnv && env[p.binEnv]) || '',
    };
  }

  // 成员 + 服务商 + 房间里的临时覆盖 → 适配器拿到的成员对象。effort 是实际发送的值（null 表示不发送）
  resolve(memberId, override = {}) {
    const m = this.member(memberId);
    if (!m) return this.extraMembers.find(x => x.id === memberId) || null;
    const p = this.provider(m.providerId);
    if (!p) return { ...m, adapter: 'missing', providerName: '（已删除的服务商）' };
    const e = this.effective(p);
    const envModel = (m.modelEnv && this.env[m.modelEnv]) || (MODEL_ENV[p.type] && this.env[MODEL_ENV[p.type]]) || '';
    const model = override.model || m.model || envModel || p.models?.[0]?.id || '';
    const entry = p.models?.find(x => x.id === model);
    const requested = override.effort !== undefined && override.effort !== '' ? override.effort : (m.effort || '');
    const { level, wire } = resolveEffort(entry, requested);
    return {
      ...m, adapter: p.type, providerId: p.id, providerName: p.name,
      baseUrl: e.baseUrl, apiKey: e.apiKey, keySource: e.keySource, apiKeyEnv: p.apiKeyEnv, baseUrlEnv: p.baseUrlEnv,
      bin: e.bin, codexHome: join(this.dataDir, 'codex-home'),
      model, effortLevel: level, effort: wire,
    };
  }

  // 还没保存的成员编辑稿：用来在保存前"测试"（服务商和模型都取自表单）
  previewMember(draft = {}) {
    const p = this.provider(draft.providerId);
    if (!p) throw new Error('请选择服务商');
    const e = this.effective(p);
    const model = String(draft.model || '').trim() || p.models?.[0]?.id || '';
    const entry = p.models?.find(x => x.id === model);
    const { level, wire } = resolveEffort(entry, draft.effort);
    return {
      id: '__test', name: String(draft.name || p.name || '测试').slice(0, 30), adapter: p.type, providerId: p.id, providerName: p.name,
      baseUrl: e.baseUrl, apiKey: e.apiKey, bin: e.bin, model, effortLevel: level, effort: wire,
      maxChars: Math.min(500, Math.max(50, Number(draft.maxChars) || 300)), timeoutSec: Math.min(900, Math.max(10, Number(draft.timeoutSec) | 0 || 180)),
      codexHome: join(this.dataDir, 'codex-home'), apiKeyEnv: p.apiKeyEnv, baseUrlEnv: p.baseUrlEnv,
    };
  }

  // 服务商 + 生效的地址/key/程序路径（订阅类的状态检查、登录、获取模型用）
  runtimeProvider(id) {
    const p = this.provider(id);
    if (!p) return null;
    return { ...clone(p), ...this.effective(p), codexHome: join(this.dataDir, 'codex-home') };
  }

  runtimeMembers() {
    return [...this.members.map(m => this.resolve(m.id)), ...this.extraMembers];
  }

  // ---------- 服务商的增删改 ----------
  #cleanProvider(draft, current) {
    const out = {};
    if (draft.name !== undefined) { out.name = String(draft.name).trim().slice(0, 40); if (!out.name) throw new Error('显示名称不能为空。'); }
    const isCli = current ? CLI_TYPES.includes(current.type) : false;
    if (!isCli) {
      if (draft.type !== undefined) {
        if (!PROTOCOLS.includes(draft.type)) throw new Error('API 协议只能是 OpenAI Chat Completions 或 OpenAI Responses。');
        out.type = draft.type;
      }
      if (draft.baseUrl !== undefined) {
        out.baseUrl = normalizeBaseUrl(draft.baseUrl);
        const problem = out.baseUrl && baseUrlProblem(out.baseUrl);
        if (problem) throw new Error(problem);
      }
    } else if (draft.bin !== undefined) {
      out.bin = String(draft.bin).trim();
      if (out.bin && !out.bin.startsWith('/')) throw new Error('程序路径必须是绝对路径。');
    }
    if (draft.models !== undefined) out.models = cleanModels(draft.models);
    return out;
  }

  createProvider(draft) {
    const problem = apiKeyProblem(draft.apiKey);
    if (problem) throw new Error(problem);
    const tpl = draft.catalogId ? API_CATALOG.find(c => c.id === draft.catalogId) : null;
    if (draft.catalogId && !tpl) throw new Error('目录里没有这个服务商。');
    const id = String(draft.id || tpl?.id || '').trim();
    if (!ID_RE.test(id)) throw new Error('Provider ID 需以小写字母开头，之后可用小写字母、数字和短横线。');
    if (this.provider(id)) throw new Error('已有提供商使用了这个 ID。');
    const p = {
      id, type: tpl?.type || 'openai-chat', name: tpl?.name || id, custom: !tpl, catalogId: tpl?.id,
      baseUrl: '', defaultBaseUrl: tpl?.baseUrl || '', models: clone(tpl?.models || []),
    };
    if (tpl?.apiKeyEnv) p.apiKeyEnv = tpl.apiKeyEnv;
    if (tpl?.baseUrlEnv) p.baseUrlEnv = tpl.baseUrlEnv;
    Object.assign(p, this.#cleanProvider(draft, null));
    if (!tpl && !p.baseUrl) throw new Error('自定义模型 API 需要填写 API 地址。');
    if (tpl?.needsBaseUrl && !p.baseUrl) throw new Error('请填写中转站的 API 地址。');
    if (!tpl && !p.models.length) throw new Error('自定义模型 API 至少需要一个模型。');
    this.providers.push(p);
    this.#save();
    this.#setKey(id, draft);
    return p;
  }

  updateProvider(id, draft) {
    const p = this.provider(id);
    if (!p) throw new Error('没有这个服务商');
    const problem = apiKeyProblem(draft.apiKey);
    if (problem) throw new Error(problem);
    const patch = this.#cleanProvider(draft, p);
    // 把地址换到另一台主机时，已保存的 key 不能跟过去：必须重新填写 key。
    // 清空地址也会回落到默认地址或 .env 地址；清掉面板 key 之后还可能回落到 .env 的 key，
    // 所以看的是"改完之后还会不会带 key"。只有确实不再带 key 时才允许直接换地址。
    const before = this.effective(p);
    const afterBase = normalizeBaseUrl(patch.baseUrl !== undefined
      ? patch.baseUrl
      : (p.baseUrl || (p.baseUrlEnv && this.env[p.baseUrlEnv]) || p.defaultBaseUrl || ''));
    const envKey = p.apiKeyEnv ? this.env[p.apiKeyEnv] || '' : '';
    const keyAfter = (draft.clearKey ? '' : (this.keyFor(p.id) || '')) || envKey;
    if (patch.baseUrl !== undefined && before.baseUrl && keyAfter && !draft.apiKey && afterBase !== before.baseUrl && originOf(afterBase) !== originOf(before.baseUrl)) {
      throw new Error('地址换到了另一台主机，为防止旧 key 被发到新地址，请重新填写 API key');
    }
    Object.assign(p, patch);
    this.#save();
    this.#setKey(id, draft);
    return p;
  }

  removeProvider(id) {
    const p = this.provider(id);
    if (!p) throw new Error('没有这个服务商');
    if (p.subscription) throw new Error('订阅服务商不能删除；不想用的话，可以在"成员"里停用对应的成员，或者退出登录。');
    const users = this.members.filter(m => m.providerId === id);
    if (users.length) throw new Error(`还有成员在用这个服务商：${users.map(m => m.name).join('、')}。请先在"成员"里给他们换一个服务商。`);
    this.providers = this.providers.filter(x => x.id !== id);
    this.#save();
    if (id in this.secrets) { delete this.secrets[id]; this.#saveSecrets(); }
  }

  #setKey(id, draft) {
    const key = draft.apiKey ? String(draft.apiKey).trim() : '';
    if (key) { this.secrets[id] = key; registerSecret(key); this.#saveSecrets(); }
    else if (draft.clearKey && id in this.secrets) { delete this.secrets[id]; this.#saveSecrets(); }
  }

  // "测试"和"获取可用模型"用：编辑稿叠加到服务商上，不保存。key 留空时，只有地址和已保存的完全相同才沿用已保存的 key
  previewProvider(draft, current) {
    const problem = apiKeyProblem(draft.apiKey);
    if (problem) throw new Error(problem);
    const tpl = draft.catalogId ? API_CATALOG.find(c => c.id === draft.catalogId) : null;
    const base = current ? clone(current) : { id: draft.id || tpl?.id || 'draft', type: tpl?.type || 'openai-chat', name: tpl?.name || draft.name || '新服务商', defaultBaseUrl: tpl?.baseUrl || '', models: clone(tpl?.models || []), apiKeyEnv: tpl?.apiKeyEnv };
    const patch = this.#cleanProvider({ ...draft, models: undefined }, current);
    const p = { ...base, ...patch };
    const before = current ? this.effective(current) : { baseUrl: '', apiKey: '' };
    const after = normalizeBaseUrl(p.baseUrl || (p.baseUrlEnv && this.env[p.baseUrlEnv]) || p.defaultBaseUrl || '');
    const typed = draft.apiKey ? String(draft.apiKey).trim() : '';
    const apiKey = typed || (!draft.clearKey && current && after === before.baseUrl ? before.apiKey : '');
    registerSecret(typed);
    return { provider: p, baseUrl: after, apiKey };
  }

  // ---------- 成员的增删改 ----------
  #cleanMember(draft, current) {
    const out = {};
    if (draft.name !== undefined) { out.name = String(draft.name).trim().slice(0, 30); if (!out.name) throw new Error('显示名不能为空'); }
    if (draft.color !== undefined && /^#[0-9a-fA-F]{6}$/.test(draft.color)) out.color = draft.color;
    if (draft.persona !== undefined) out.persona = String(draft.persona).slice(0, 2000);
    if (draft.maxChars !== undefined) out.maxChars = Math.min(5000, Math.max(50, Number(draft.maxChars) | 0 || 600));
    if (draft.timeoutSec !== undefined) out.timeoutSec = Math.min(900, Math.max(10, Number(draft.timeoutSec) | 0 || 180));
    if (draft.enabled !== undefined) out.enabled = !!draft.enabled;
    if (draft.providerId !== undefined) {
      if (!this.provider(draft.providerId)) throw new Error('没有这个服务商');
      out.providerId = draft.providerId;
    }
    if (draft.model !== undefined) out.model = String(draft.model).trim().slice(0, 120);
    if (draft.effort !== undefined) {
      out.effort = String(draft.effort || '');
      if (out.effort && !KNOWN_LEVELS.includes(out.effort) && !/^[a-z][a-z0-9_-]{0,20}$/.test(out.effort)) throw new Error('推理强度不对');
    }
    // 选了模型和推理强度时，推理强度必须是这个模型声明过的档位
    const providerId = out.providerId ?? current?.providerId;
    const model = out.model ?? current?.model;
    const effort = out.effort ?? current?.effort;
    if (effort && providerId) {
      const entry = this.provider(providerId)?.models?.find(x => x.id === model);
      if (entry && !(entry.reasoningEfforts && Object.hasOwn(entry.reasoningEfforts, effort))) throw new Error(`模型 ${model} 没有声明"${effort}"这个推理档位`);
    }
    return out;
  }

  createMember(draft) {
    const id = String(draft.id || '').trim();
    if (!ID_RE.test(id)) throw new Error('成员 id 只能用小写字母、数字和连字符，并以字母开头，例如 my-relay');
    if (this.member(id) || this.extraMembers.some(m => m.id === id)) throw new Error(`成员 id "${id}" 已经存在`);
    if (!draft.providerId) throw new Error('请选择服务商');
    const m = { id, name: id, color: '#8b95a7', persona: '', maxChars: 600, timeoutSec: 180, enabled: true, model: '', effort: '', builtin: false, ...this.#cleanMember(draft, null) };
    this.members.push(m);
    this.#save();
    return m;
  }

  updateMember(id, draft) {
    const m = this.member(id);
    if (!m) throw new Error('没有这个成员');
    Object.assign(m, this.#cleanMember(draft, m));
    this.#save();
    return m;
  }

  removeMember(id) {
    const m = this.member(id);
    if (!m) throw new Error('没有这个成员');
    if (m.builtin) throw new Error('内置成员不能删除，只能停用（编辑里取消勾选"启用"）');
    this.members = this.members.filter(x => x.id !== id);
    this.#save();
  }

  // ---------- 给浏览器看的视图（不含 key） ----------
  publicProvider(p, status) {
    const e = this.effective(p);
    return {
      id: p.id, type: p.type, name: p.name, subscription: !!p.subscription, custom: !!p.custom, catalogId: p.catalogId || '',
      baseUrl: CLI_TYPES.includes(p.type) ? '' : e.baseUrl, baseUrlSet: p.baseUrl || '', defaultBaseUrl: p.defaultBaseUrl || '',
      keySource: e.keySource, keyTail: e.apiKey ? keyTail(e.apiKey) : '', keyEnv: p.apiKeyEnv || '', baseUrlEnv: p.baseUrlEnv || '',
      bin: p.bin || '', models: clone(p.models || []),
      usedBy: this.members.filter(m => m.providerId === p.id).map(m => m.id),
      ...status,
    };
  }
}

export { API_CATALOG, SUBSCRIPTIONS };
