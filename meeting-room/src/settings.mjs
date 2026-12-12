// 面板里保存的成员配置和密钥（参照 DSH 的做法）：
// - 配置（地址、协议、模型、人设……）写进 data/settings.json；
// - 密钥单独写进 data/secrets.json，权限 0600、目录 0700，先写临时文件再改名替换；权限被放宽时拒绝读取；
// - 密钥只写不读：API 只告诉浏览器"有没有密钥、来自哪里、末 4 位"，从不返回密钥本身。
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, statSync, chmodSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';

export const HTTP_ADAPTERS = ['openai-chat', 'openai-responses'];
const EDITABLE = ['name', 'color', 'adapter', 'baseUrl', 'model', 'persona', 'maxChars', 'timeoutSec', 'enabled'];
const ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

// 和 DSH 的 apiKeyFailure 同样的判断：可打印 ASCII、不含空格；拒绝粘贴进来的 NAME=value 和带引号的值
const LEGAL_API_KEY = /^[\x21-\x7E]+$/;
const ENV_LINE = /^[A-Z][A-Z0-9_]*=[^=]/;
export function apiKeyProblem(draft) {
  if (draft == null || draft === '') return null;
  const v = String(draft).trim();
  if (!v) return '密钥不能只有空白';
  const q = v[0];
  if ((q === '"' || q === "'" || q === '`') && v.length > 1 && v.endsWith(q)) return '密钥格式不对：请去掉两边的引号';
  if (ENV_LINE.test(v)) return '密钥格式不对：请只粘贴密钥本身，不要带 NAME= 前缀';
  if (!LEGAL_API_KEY.test(v)) return '密钥格式不对：只能包含可打印字符，不能有空格或换行';
  return null;
}

// 本机和局域网地址可以用 http；其他（公网）地址必须用 https
export function isLocalHost(host) {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h === '::1') return true;
  if (isIP(h) === 4) {
    const [a, b] = h.split('.').map(Number);
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  if (isIP(h) === 6) return /^f[cd]/.test(h) || h.startsWith('fe80:');
  return false;
}

export function baseUrlProblem(v) {
  let u;
  try { u = new URL(v); } catch { return 'API 地址格式不对，应类似 https://api.example.com/v1'; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'API 地址必须以 http:// 或 https:// 开头';
  if (u.protocol === 'http:' && !isLocalHost(u.hostname)) return '公网地址必须使用 https://（只有本机和局域网地址可以用 http://）';
  if (u.username || u.password) return 'API 地址里不要带用户名或密码，key 请填在"API key"一栏';
  return null;
}

export function normalizeBaseUrl(v) {
  return String(v || '').trim().replace(/\/+$/, '');
}

// 地址"完全相同"：只忽略末尾的 /
export function sameBaseUrl(a, b) {
  return !!a && normalizeBaseUrl(a) === normalizeBaseUrl(b);
}

function originOf(v) {
  try { return new URL(v).origin; } catch { return ''; }
}

// 页面上只显示末 4 位
export function keyTail(key) {
  return key && key.length >= 8 ? key.slice(-4) : (key ? '****' : '');
}

export function writeAtomic(file, text, mode) {
  const tmp = file + '.tmp';
  writeFileSync(tmp, text, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, file);
}

export class SettingsStore {
  constructor(dataDir) {
    this.dir = dataDir;
    this.settingsFile = join(dataDir, 'settings.json');
    this.credFile = join(dataDir, 'secrets.json');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try { chmodSync(dataDir, 0o700); } catch {}
    // v0.2 之前的文件名是 credentials.json，迁移过来
    const legacy = join(dataDir, 'credentials.json');
    if (existsSync(legacy) && !existsSync(this.credFile)) renameSync(legacy, this.credFile);
    this.settings = this.#read(this.settingsFile, { members: {}, custom: [] });
    this.settings.members ||= {};
    this.settings.custom ||= [];
    this.creds = this.#readCreds();
  }

  #read(file, fallback) {
    if (!existsSync(file)) return fallback;
    return JSON.parse(readFileSync(file, 'utf8'));
  }

  #readCreds() {
    if (!existsSync(this.credFile)) return {};
    const mode = statSync(this.credFile).mode & 0o777;
    if (mode & 0o077) {
      throw new Error(`密钥文件 ${this.credFile} 的权限太宽（${mode.toString(8)}），为安全起见拒绝读取。请先运行：chmod 600 "${this.credFile}"`);
    }
    return this.#read(this.credFile, {});
  }

  #save() { writeAtomic(this.settingsFile, JSON.stringify(this.settings, null, 2), 0o600); }
  #saveCreds() { writeAtomic(this.credFile, JSON.stringify(this.creds, null, 2), 0o600); }

  keyFor(id) { return this.creds[id] || ''; }
  isCustom(id) { return this.settings.custom.some(m => m.id === id); }

  // 把面板里的配置叠加到 members.json 的成员上，并追加自定义成员
  apply(baseList) {
    const out = baseList.map(m => ({ ...m, ...(this.settings.members[m.id] || {}) }));
    for (const c of this.settings.custom) if (!out.some(m => m.id === c.id)) out.push({ ...c, custom: true });
    return out;
  }

  // 校验并清理一份编辑稿；base 是当前的成员（用来判断是不是 CLI 成员）
  clean(draft, base) {
    const out = {};
    for (const k of EDITABLE) if (draft[k] !== undefined) out[k] = draft[k];
    const isCli = base && !HTTP_ADAPTERS.includes(base.adapter);
    if (isCli) { delete out.adapter; delete out.baseUrl; }
    if (out.adapter !== undefined && !HTTP_ADAPTERS.includes(out.adapter)) throw new Error('协议只能是 OpenAI Chat Completions 或 OpenAI Responses');
    if (out.baseUrl !== undefined) {
      out.baseUrl = normalizeBaseUrl(out.baseUrl);
      const problem = out.baseUrl && baseUrlProblem(out.baseUrl);
      if (problem) throw new Error(problem);
    }
    if (out.name !== undefined) { out.name = String(out.name).trim().slice(0, 30); if (!out.name) throw new Error('显示名不能为空'); }
    if (out.model !== undefined) out.model = String(out.model).trim().slice(0, 120);
    if (out.persona !== undefined) out.persona = String(out.persona).slice(0, 2000);
    if (out.color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(out.color)) delete out.color;
    if (out.maxChars !== undefined) out.maxChars = Math.min(5000, Math.max(50, Number(out.maxChars) | 0 || 600));
    if (out.timeoutSec !== undefined) out.timeoutSec = Math.min(900, Math.max(10, Number(out.timeoutSec) | 0 || 180));
    if (out.enabled !== undefined) out.enabled = !!out.enabled;
    return out;
  }

  // 更新已有成员。apiKey：留空 = 保留；clearKey = 删除面板里保存的密钥（回落到 .env）
  update(id, draft, base) {
    const problem = apiKeyProblem(draft.apiKey);
    if (problem) throw new Error(problem);
    const patch = this.clean(draft, base);
    // 把地址换到另一台主机时，已保存的 key 不能跟过去：必须重新填写 key（或同时清除 key）
    if (patch.baseUrl && base?.baseUrl && base.apiKey && !draft.apiKey && !draft.clearKey && originOf(patch.baseUrl) !== originOf(base.baseUrl)) {
      throw new Error('地址换到了另一台主机，为防止旧 key 被发到新地址，请重新填写 API key');
    }
    if (this.isCustom(id)) {
      const i = this.settings.custom.findIndex(m => m.id === id);
      this.settings.custom[i] = { ...this.settings.custom[i], ...patch };
    } else {
      this.settings.members[id] = { ...(this.settings.members[id] || {}), ...patch };
    }
    this.#save();
    this.#setKey(id, draft);
  }

  create(draft, takenIds) {
    const id = String(draft.id || '').trim();
    if (!ID_RE.test(id)) throw new Error('成员 id 只能用小写字母、数字和连字符，并以字母开头，例如 my-relay');
    if (takenIds.includes(id)) throw new Error(`成员 id "${id}" 已经存在`);
    const problem = apiKeyProblem(draft.apiKey);
    if (problem) throw new Error(problem);
    const m = { id, adapter: 'openai-chat', color: '#8b95a7', persona: '', enabled: true, ...this.clean(draft, null) };
    if (!m.name) m.name = id;
    if (!m.baseUrl) throw new Error('请填写 API 地址');
    if (!m.model) throw new Error('请填写模型名');
    this.settings.custom.push(m);
    this.#save();
    this.#setKey(id, draft);
    return m;
  }

  // 只能删除自定义成员（配置和密钥一起删）；内置成员只能停用
  remove(id) {
    if (!this.isCustom(id)) throw new Error('内置成员不能删除，只能停用（编辑里取消勾选"启用"）');
    this.settings.custom = this.settings.custom.filter(m => m.id !== id);
    this.#save();
    if (id in this.creds) { delete this.creds[id]; this.#saveCreds(); }
  }

  // "测试"用：把编辑稿叠加到当前成员上得到一份临时成员，不保存。key 留空时沿用 current 的 key
  preview(draft, current) {
    const problem = apiKeyProblem(draft.apiKey);
    if (problem) throw new Error(problem);
    const patch = this.clean(draft, current);
    const m = { adapter: 'openai-chat', maxChars: 600, timeoutSec: 60, ...(current || {}), ...patch };
    // 已保存的 key 只发给已保存的地址：测试时换了地址又没填 key，就不带 key
    const sameAddr = current && (patch.baseUrl === undefined || sameBaseUrl(patch.baseUrl, current.baseUrl));
    m.apiKey = draft.apiKey ? String(draft.apiKey).trim() : (draft.clearKey || !sameAddr ? '' : (current?.apiKey || ''));
    m.name ||= draft.id || '新成员';
    m.timeoutSec = Math.min(m.timeoutSec, 60);
    return m;
  }

  #setKey(id, draft) {
    const key = draft.apiKey ? String(draft.apiKey).trim() : '';
    if (key) { this.creds[id] = key; this.#saveCreds(); }
    else if (draft.clearKey && id in this.creds) { delete this.creds[id]; this.#saveCreds(); }
  }
}
