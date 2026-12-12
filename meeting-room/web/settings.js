// 设置 → 模型：服务商目录、订阅登录、API key、模型目录和按模型声明的推理档位。
// 结构与交互参照 DSH（packages/client/ui-settings-models）：
//   服务商列表 + "添加模型提供商"卡片（内置目录 / 自定义 API 两种方式）；
//   编辑卡片里 API key 只写不读，地址和协议收在"自定义设置"里；
//   模型列表可以获取候选后勾选，也可以手动添加；每个模型可展开"模型选项"，
//   并按 DSH 的 ModelReasoningEfforts 声明 off/low/medium/high 等档位和默认档。
// DSH 用 React，这里用原生 JS 重写结构和文案，没有复制它的代码。
import { escapeHtml as esc } from './markdown.js';
import { openMemberEditor } from './member-editor.js';
import { createLoginPoller, restoreLogin } from './login-poller.js';

const KNOWN_LEVELS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const INITIAL_LEVELS = ['off', 'low', 'medium', 'high'];
const TYPE_LABEL = {
  'openai-chat': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
  'claude-cli': 'Claude 命令行（订阅账号）',
  'grok-cli': 'Grok 命令行（订阅账号）',
  'codex-cli': 'Codex 命令行（ChatGPT 订阅）',
};
const PROTOCOLS = [['openai-chat', TYPE_LABEL['openai-chat']], ['openai-responses', TYPE_LABEL['openai-responses']]];

let ctx = null;
let providers = [];
let catalog = [];
let subscriptions = [];
let tab = 'models';
let openId = null;             // 正在编辑的服务商 id；'__add' 表示添加卡片
let addMode = 'catalog';       // catalog | custom
let addCatalogId = '';
let drafts = {};               // formId -> 编辑稿
let fetchState = null;         // { formId, models, selected:Set, error, loading }
let login = null;              // { providerId, session }
const loginPoller = createLoginPoller({ tick: pollLoginTick });
const expandedModels = new Set(); // `${formId}:${index}`

const clone = v => JSON.parse(JSON.stringify(v));
const formIdOf = pid => pid;

function field(label, inner, hint = '') {
  return `<label>${label}${inner}${hint ? `<span class="hint">${hint}</span>` : ''}</label>`;
}

function option(value, label, selected) {
  return `<option value="${esc(value)}" ${value === selected ? 'selected' : ''}>${esc(label)}</option>`;
}

function typeLabel(type) { return TYPE_LABEL[type] || type; }

function normModel(m = {}) {
  return {
    id: m.id || '', name: m.name || '', contextWindow: m.contextWindow ?? '', maxTokens: m.maxTokens ?? '',
    input: Array.isArray(m.input) ? [...m.input] : null,
    reasoningEfforts: m.reasoningEfforts && typeof m.reasoningEfforts === 'object' ? clone(m.reasoningEfforts) : null,
    defaultEffort: m.defaultEffort || '',
    _expanded: false,
  };
}

function providerDraft(p) {
  return {
    id: p.id, type: p.type, name: p.name, subscription: !!p.subscription, catalogId: p.catalogId || '',
    baseUrl: p.baseUrlSet || '', defaultBaseUrl: p.defaultBaseUrl || '', models: (p.models || []).map(normModel),
    bin: p.bin || '', apiKey: '', clearKey: false, keySource: p.keySource || 'none', keyTail: p.keyTail || '', keyEnv: p.keyEnv || '', baseUrlEnv: p.baseUrlEnv || '',
  };
}

function catalogDraft(c) {
  return {
    id: c.id, type: c.type, name: c.name, subscription: false, catalogId: c.id,
    baseUrl: '', defaultBaseUrl: c.baseUrl || '', models: (c.models || []).map(normModel),
    bin: '', apiKey: '', clearKey: false, keySource: 'none', keyTail: '', keyEnv: c.keyEnv || '', baseUrlEnv: c.baseUrlEnv || '',
  };
}

function customDraft() {
  return {
    id: '', type: 'openai-chat', name: '', subscription: false, catalogId: '',
    baseUrl: '', defaultBaseUrl: '', models: [], bin: '', apiKey: '', clearKey: false, keySource: 'none', keyTail: '', keyEnv: '', baseUrlEnv: '',
  };
}

export function initSettings(c) {
  ctx = c;
  const dlg = document.getElementById('settingsDialog');
  document.getElementById('settingsBtn').onclick = () => openSettings();
  document.getElementById('closeSettings').onclick = () => dlg.close();
  dlg.addEventListener('click', e => { if (e.target === dlg) dlg.close(); });
  document.querySelector('.settings-nav').addEventListener('click', e => {
    const b = e.target.closest('[data-stab]');
    if (!b) return;
    tab = b.dataset.stab;
    renderTabs();
  });
  document.getElementById('providerList').addEventListener('click', onClick);
  document.getElementById('providerList').addEventListener('input', onInput);
  document.getElementById('providerList').addEventListener('change', onChange);
  document.getElementById('settingsMemberList').addEventListener('click', onMemberClick);
  document.getElementById('settingsAddMember').onclick = () => openMemberEditor();
}

export async function openSettings(providerId = null, targetTab = 'models') {
  if (providerId) openId = providerId;
  if (targetTab) tab = targetTab;
  await load();
  render();
  const dlg = document.getElementById('settingsDialog');
  if (!dlg.open) dlg.showModal();
  if (providerId) document.querySelector(`[data-pid="${CSS.escape(providerId)}"]`)?.scrollIntoView({ block: 'nearest' });
}

async function load() {
  const r = await ctx.api('/api/providers');
  providers = r.providers;
  catalog = r.catalog || [];
  subscriptions = r.subscriptions || [];
  ctx.onProviders?.(providers);
  // 已经打开但已被删除的服务商：收起编辑卡片
  if (openId && openId !== '__add' && !providers.some(p => p.id === openId)) openId = null;
}

// 成员在另一个对话框里改完后，让设置里的成员列表跟着刷新
export async function refreshSettings() {
  if (!document.getElementById('settingsDialog').open) return;
  await load();
  renderProviderList();
  renderMemberList();
}

function renderTabs() {
  document.querySelectorAll('.settings-nav-item').forEach(b => b.classList.toggle('active', b.dataset.stab === tab));
  document.getElementById('settingsModels').hidden = tab !== 'models';
  document.getElementById('settingsMembers').hidden = tab !== 'members';
}

function render() {
  renderTabs();
  renderProviderList();
  renderMemberList();
}

function renderMemberList() {
  const list = document.getElementById('settingsMemberList');
  list.innerHTML = ctx.getMembers().map(m => {
    const p = providers.find(x => x.id === m.providerId);
    const effort = m.effortLevel ? ` · 推理 ${esc(m.effortLevel)}` : '';
    return `<div class="member-row">
      <div class="avatar" style="background:${esc(/^#[0-9a-fA-F]{6}$/.test(m.color || '') ? m.color : '#8b95a7')}">${esc((m.name || '?').slice(0, 1).toUpperCase())}</div>
      <div>
        <div><b>${esc(m.name)}</b> ${m.builtin ? '' : '<span class="ptag">自定义</span>'} ${m.enabled ? '' : '<span class="pill bad">已停用</span>'}</div>
        <div class="meta">${esc(p?.name || m.providerName || m.providerId || '—')} · ${esc(p?.name ? typeLabel(p.type) : m.adapter)}</div>
        <div class="meta">模型 ${esc(m.modelSet || m.model || '（服务商默认）')}${effort} · <span class="pill ${m.configured ? 'ok' : 'bad'}">${esc(m.status)}</span></div>
      </div>
      <div class="acts"><button class="btn small" data-mid="${esc(m.id)}">配置</button></div>
    </div>`;
  }).join('') || '<div class="hint">还没有成员。</div>';
}

function onMemberClick(e) {
  const b = e.target.closest('[data-mid]');
  if (b) openMemberEditor(b.dataset.mid);
}

// ---------- 服务商列表 ----------
function providerMeta(p) {
  if (p.subscription) {
    const account = subscriptions.find(s => s.id === p.id)?.account || TYPE_LABEL[p.type] || '';
    return `${account} · ${p.status}${p.models?.length ? ` · ${p.models.length} 个模型` : ''}`;
  }
  const keyState = p.keySource === 'panel'
    ? `API key 已配置（末 4 位 ${p.keyTail}）`
    : p.keySource === 'env' ? `API key 来自 .env（${p.keyEnv}）` : 'API key 未设置';
  return `${p.baseUrl || '（未填地址）'} · ${keyState} · ${p.models?.length || 0} 个模型`;
}

function providerRow(p) {
  const open = openId === p.id;
  return `<div class="provider" data-pid="${esc(p.id)}">
    <div class="provider-head">
      <span class="sdot ${p.configured ? 'ok' : ''}" title="${esc(p.status)}"></span>
      <span class="pname">${esc(p.name)}</span>
      ${p.subscription ? '<span class="ptag">订阅</span>' : p.custom ? '<span class="ptag">自定义</span>' : ''}
      <span class="pmeta" title="${esc(providerMeta(p))}">${esc(providerMeta(p))}</span>
      ${open ? '' : `<button class="btn small ghost" data-act="edit" data-pid="${esc(p.id)}">编辑</button>`}
      ${!open && p.subscription && !p.configured ? `<button class="btn small primary" data-act="start-login" data-pid="${esc(p.id)}">登录</button>` : ''}
      ${!p.subscription ? `<button class="btn small link-danger" data-act="delete" data-pid="${esc(p.id)}">删除</button>` : ''}
    </div>
    ${open ? providerForm(p) : ''}
  </div>`;
}

function renderProviderList() {
  const list = document.getElementById('providerList');
  const subs = providers.filter(p => p.subscription);
  const apis = providers.filter(p => !p.subscription);
  list.innerHTML = `
    <div class="provider-section-title">订阅账号 <span>通过官方命令行登录和调用，不读取 OAuth token</span></div>
    ${subs.map(providerRow).join('') || '<div class="hint">没有内置订阅服务商。</div>'}
    <div class="provider-section-title">API key 服务商</div>
    ${apis.map(providerRow).join('') || '<div class="hint">还没有 API key 类服务商。</div>'}
    ${addCard()}`;
}

function addCard() {
  if (openId !== '__add') {
    return `<button class="provider-add" data-act="add">＋ 添加模型提供商</button>`;
  }
  const d = drafts.__add;
  const usedCatalogs = providers.map(p => p.catalogId).filter(Boolean);
  const available = catalog.filter(c => !usedCatalogs.includes(c.id) && !providers.some(p => p.id === c.id));
  return `<div class="provider" data-pid="__add">
    <div class="add-modes" role="tablist">
      <button type="button" class="seg ${addMode === 'catalog' ? 'on' : ''}" data-act="add-mode" data-mode="catalog" role="tab">第三方模型提供商</button>
      <button type="button" class="seg ${addMode === 'custom' ? 'on' : ''}" data-act="add-mode" data-mode="custom" role="tab">自定义模型 API</button>
    </div>
    <p class="advanced-hint">${addMode === 'catalog'
      ? '从内置目录中选择 OpenAI、DeepSeek、Moonshot 等提供商，填入其 API 密钥即可使用。'
      : '连接中转站、自部署服务或其他兼容 OpenAI 协议的接口，需填写 API 地址、协议和模型。'}</p>
    ${addMode === 'catalog' ? `
      <div class="provider-form">
        <label>提供商
          <select data-add-catalog aria-label="提供商">
            ${available.map(c => option(c.id, c.name, addCatalogId)).join('') || '<option value="">目录中的提供商都已添加</option>'}
          </select>
        </label>
        ${available.length ? httpForm(d, true) : '<p class="hint">目录中的提供商都已添加。可以点上面的"自定义模型 API"添加中转站。</p>'}
      </div>` : `<div class="provider-form">${httpForm(d, true, true)}</div>`}
  </div>`;
}

// ---------- 编辑卡片 ----------
function providerForm(p) {
  const id = formIdOf(p.id);
  const d = drafts[id] || (drafts[id] = providerDraft(p));
  restoreLogin({ current: login, provider: p, poller: loginPoller, setLogin });
  return p.subscription ? subscriptionForm(p, d) : `<div class="provider-form">${httpForm(d, false, p.custom)}</div>`;
}

function subscriptionForm(p, d) {
  const id = formIdOf(p.id);
  const status = login?.providerId === p.id ? login.session : p.login;
  return `<div class="provider-form">
    ${loginPanel(p, status)}
    <details class="customized">
      <summary>自定义设置</summary>
      <div class="customized-body">
        ${field('显示名称', `<input data-field="name" value="${esc(d.name)}" maxlength="40">`)}
        ${field('程序路径', `<input data-field="bin" value="${esc(d.bin)}" placeholder="留空自动查找">`, '必须是绝对路径。Claude 默认找 Claude Desktop 自带的命令行；Grok 默认 ~/.grok/bin/grok；Codex 默认 /Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex。')}
      </div>
    </details>
    ${modelsEditor(d, id)}
    <div class="form-foot">
      <span class="form-msg" data-msg></span>
      <button type="button" class="btn" data-act="cancel">取消</button>
      <button type="button" class="btn ghost" data-act="test" data-pid="${esc(p.id)}">测试</button>
      <button type="submit" class="btn primary" data-act="save" data-pid="${esc(p.id)}">保存</button>
    </div>
  </div>`;
}

function httpForm(d, isNew, isCustom = false) {
  const id = isNew ? '__add' : formIdOf(d.id);
  return `
    ${isNew && isCustom ? `
      <div class="row2">
        ${field('Provider ID', `<input data-field="id" value="${esc(d.id)}" placeholder="acme-gateway">`, '以小写字母开头，只能用小写字母、数字和连字符。')}
        ${field('显示名称', `<input data-field="name" value="${esc(d.name)}" placeholder="显示名称" maxlength="40">`)}
      </div>
      ${field('API 协议', `<select data-field="type">${PROTOCOLS.map(([v, l]) => option(v, l, d.type)).join('')}</select>`)}
      ${field('API 地址', `<input data-field="baseUrl" value="${esc(d.baseUrl)}" placeholder="https://gateway.example/v1">`, '和 Codex 的 base_url 写法相同，通常以 /v1 结尾。公网地址必须用 https。')}
    ` : ''}
    <div class="key-field"><span class="field-label">API 密钥</span>
      <div class="key-input" style="margin-top:4px">
        <input data-field="apiKey" type="password" autocomplete="new-password" placeholder="${esc(d.apiKey ? '已输入（保存时提交）' : keyPlaceholder(d))}">
        <button type="button" class="eye" data-act="reveal" hidden aria-label="显示密钥">👁</button>
      </div>
      <div class="key-state">${keyState(d)}${d.keySource === 'panel' ? ` <button type="button" class="linkish danger" data-act="clearkey">清除 key</button>` : ''}</div>
    </div>
    <details class="customized" ${isNew && isCustom ? 'open' : ''}>
      <summary>自定义设置</summary>
      <div class="customized-body">
        ${isNew && isCustom ? '' : field('显示名称', `<input data-field="name" value="${esc(d.name)}" maxlength="40">`)}
        ${isNew && isCustom ? '' : field('API 地址', `<input data-field="baseUrl" value="${esc(d.baseUrl)}" placeholder="${esc(d.defaultBaseUrl || 'https://gateway.example/v1')}">`, d.keyEnv ? `环境变量 ${esc(d.baseUrlEnv || '')} 可以覆盖；面板里填的值优先。` : '公网地址必须用 https。')}
        ${isNew && isCustom ? '' : field('API 协议', `<select data-field="type">${PROTOCOLS.map(([v, l]) => option(v, l, d.type)).join('')}</select>`)}
      </div>
    </details>
    ${modelsEditor(d, id)}
    <div class="form-foot">
      <span class="form-msg" data-msg></span>
      <button type="button" class="btn" data-act="cancel">取消</button>
      <button type="button" class="btn ghost" data-act="test">测试</button>
      <button type="button" class="btn primary" data-act="save">${isNew ? '创建提供商' : '保存'}</button>
    </div>`;
}

function keyPlaceholder(d) {
  if (d.keySource === 'panel') return `留空保持不变（已设置，末 4 位 ${d.keyTail}）`;
  if (d.keySource === 'env') return `留空使用 .env 里的 ${d.keyEnv}（末 4 位 ${d.keyTail}）`;
  return '输入 API 密钥';
}

function keyState(d) {
  if (d.keySource === 'panel') return `已设置（末 4 位 ${esc(d.keyTail)}）`;
  if (d.keySource === 'env') return `来自 .env（末 4 位 ${esc(d.keyTail)}）`;
  return '未设置密钥';
}

// ---------- 模型目录编辑器 ----------
function modelsEditor(d, formId) {
  const count = d.models.length;
  const fetch = fetchState?.formId === formId ? fetchState : null;
  const fetchHtml = fetch ? fetchPanel(fetch) : '';
  return `<div class="model-catalog">
    <div class="model-catalog-head">
      <span class="field-label">模型目录</span>
      <span class="model-catalog-meta">${count ? `${count} 个模型` : (d.subscription ? '使用命令行默认目录' : '还没有模型')}</span>
      <button type="button" class="linkish" data-act="fetch" ${d.subscription ? '' : ''}>获取可用模型</button>
    </div>
    <p class="advanced-hint">从目录里选模型，或手动添加。模型 ID 可以和目录里已添加的任意模型一起使用。</p>
    ${d.models.map((m, i) => modelRow(d, formId, m, i)).join('')}
    ${count ? '' : '<p class="model-empty">模型选择器中将不显示任何模型；目录外 ID 仍可直接发送。</p>'}
    <button type="button" class="btn small ghost add-model-btn" data-act="add-model">＋ 添加模型</button>
    ${fetchHtml}
  </div>`;
}

function modelRow(d, formId, m, i) {
  const key = `${formId}:${i}`;
  const expanded = m._expanded || expandedModels.has(key);
  return `<div class="model-entry">
    <div class="model-row">
      <input data-model-field="id" data-i="${i}" value="${esc(m.id)}" placeholder="模型 ID" aria-label="模型 ID ${i + 1}">
      <input data-model-field="name" data-i="${i}" value="${esc(m.name)}" placeholder="显示名称" aria-label="显示名称 ${i + 1}">
      <button type="button" class="icon-btn" data-act="toggle-model" data-i="${i}" title="模型选项" aria-expanded="${expanded}">${expanded ? '▾' : '▸'}</button>
      <button type="button" class="icon-btn danger" data-act="del-model" data-i="${i}" title="删除模型">🗑</button>
    </div>
    ${expanded ? modelAdvanced(d, m, i) : ''}
  </div>`;
}

function modelAdvanced(d, m, i) {
  return `<div class="model-advanced">
    <div class="row2">
      ${field('上下文窗口', `<input data-model-field="contextWindow" data-i="${i}" value="${esc(m.contextWindow)}" inputmode="numeric" placeholder="使用提供商默认值">`)}
      ${field('最大输出 token 数', `<input data-model-field="maxTokens" data-i="${i}" value="${esc(m.maxTokens)}" inputmode="numeric" placeholder="使用提供商默认值">`)}
    </div>
    <div class="field">
      <span class="field-label">输入类型</span>
      <div class="check-row">
        <label class="check"><input type="checkbox" data-model-input="text" data-i="${i}" ${!m.input || m.input.includes('text') ? 'checked' : ''}> 文本</label>
        <label class="check"><input type="checkbox" data-model-input="image" data-i="${i}" ${m.input?.includes('image') ? 'checked' : ''}> 图片</label>
      </div>
    </div>
    ${reasoningEditor(m, i)}
  </div>`;
}

function reasoningEditor(m, i) {
  const on = m.reasoningEfforts !== null;
  if (!on) {
    return `<div class="reasoning">
      <label class="check reasoning-switch"><input type="checkbox" data-eff-switch data-i="${i}"> 推理等级</label>
      <span class="hint">打开后默认有 off、low、medium、high 四档；每档可以改实际发送的值，并设一个默认档。</span>
    </div>`;
  }
  const entries = Object.entries(m.reasoningEfforts);
  const used = entries.map(([l]) => l);
  const choicesFor = level => [...(KNOWN_LEVELS.includes(level) ? [] : [level]), ...KNOWN_LEVELS.filter(x => x === level || !used.includes(x))];
  const rows = entries.map(([level, wire], idx) => `<div class="reasoning-row">
    <select data-eff-level data-i="${i}" data-j="${idx}" aria-label="推理档位 ${idx + 1}">
      ${choicesFor(level).map(l => option(l, l, level)).join('')}
    </select>
    <input data-eff-value data-i="${i}" data-j="${idx}" value="${esc(typeof wire === 'string' ? wire : '')}" placeholder="${level === 'off' ? '关闭思考' : level}" aria-label="${esc(level)} API 参数值" ${level === 'off' ? 'disabled' : ''}>
    <button type="button" class="icon-btn danger" data-act="del-eff" data-i="${i}" data-j="${idx}" title="删除档位">🗑</button>
  </div>`).join('');
  const hasNonOff = entries.some(([l]) => l !== 'off');
  return `<div class="reasoning">
    <div class="reasoning-head">
      <label class="check"><input type="checkbox" data-eff-switch data-i="${i}" checked> 推理等级</label>
      <span class="hint">API 参数值会写入请求的推理强度字段（Chat 协议的 reasoning_effort，Responses 协议的 reasoning.effort）。</span>
    </div>
    <div class="reasoning-label-row"><span>档位</span><span>API 参数值</span><span></span></div>
    ${rows}
    ${!hasNonOff ? '<p class="form-msg bad">至少添加一个 Off 以外的档位；不需要思考请关闭推理等级。</p>' : ''}
    <div class="reasoning-foot">
      <select data-eff-default data-i="${i}" aria-label="默认档位">
        ${option('', '默认档：不指定', m.defaultEffort || '')}
        ${entries.map(([l]) => option(l, `默认档：${l}`, m.defaultEffort || '')).join('')}
      </select>
      <button type="button" class="btn small ghost" data-act="add-eff" data-i="${i}" ${entries.length >= KNOWN_LEVELS.length ? 'disabled' : ''}>＋ 添加档位</button>
    </div>
  </div>`;
}

function fetchPanel(f) {
  return `<div class="fetch-panel">
    <div class="fetch-head"><b>选择要添加的模型</b><button type="button" class="linkish" data-act="fetch-close">关闭</button></div>
    ${f.loading ? '<p class="hint">正在询问提供商…</p>' : f.error ? `<p class="form-msg bad">${esc(f.error)}</p>` : ''}
    ${!f.loading && !f.error ? (f.models.length ? `
      <p class="hint">以下是模型提供商的可用模型，勾选要添加的模型。</p>
      <div class="fetch-actions"><button type="button" class="linkish" data-act="fetch-all">全选</button><button type="button" class="linkish" data-act="fetch-none">取消全选</button></div>
      <div class="fetch-list">${f.models.map((m, i) => {
        const p = f.present.find(x => x.id === m.id);
        return `<label class="check fetch-item ${p ? 'present' : ''}"><input type="checkbox" data-fetch-i="${i}" ${f.selected.has(m.id) ? 'checked' : ''} ${p ? 'disabled' : ''}> <span>${esc(m.name || m.id)}</span><small>${esc(m.id)}${p ? ' · 已添加' : ''}</small></label>`;
      }).join('')}</div>
      <div class="form-foot"><button type="button" class="btn primary" data-act="fetch-adopt">添加所选</button></div>` : '<p class="hint">该提供商没有列出任何模型，请手动添加。</p>') : ''}
  </div>`;
}

// ---------- 登录面板 ----------
function loginPanel(p, session) {
  return `<div class="login-panel" id="loginPanel" data-login-pid="${esc(p.id)}">
    <div class="login-status">
      <span class="pill ${p.configured ? 'ok' : 'bad'}">${esc(p.status || '未确认')}</span>
      ${p.loggedIn === true ? '<span class="hint">订阅已登录</span>' : p.loggedIn === false ? '<span class="hint">尚未登录</span>' : ''}
      <span class="login-actions">
        <button type="button" class="btn small primary" data-act="login" data-pid="${esc(p.id)}" ${session && !session.done ? 'disabled' : ''}>登录</button>
        <button type="button" class="btn small" data-act="status" data-pid="${esc(p.id)}">检查状态</button>
        <button type="button" class="btn small" data-act="logout" data-pid="${esc(p.id)}" ${p.loggedIn === false ? 'disabled' : ''}>退出登录</button>
        ${session && !session.done ? '<button type="button" class="btn small danger" data-act="cancel-login" data-pid="' + esc(p.id) + '">取消登录</button>' : ''}
      </span>
    </div>
    ${session ? loginSessionHtml(session) : '<p class="hint">登录由官方命令行完成：网址和设备码会显示在这里，命令行输出不会转发到浏览器。</p>'}
  </div>`;
}

function loginSessionHtml(s) {
  const notices = (s.notices || []).map(n => `<div class="login-notice">
    <span>${esc(n.message || '')}</span>
    ${n.url && /^https:\/\//.test(n.url) ? `<span class="login-open-row"><a class="btn small ghost login-open" href="${esc(n.url)}" target="_blank" rel="noopener noreferrer">打开登录页面</a><span class="login-url">${esc(n.url)}</span></span>` : ''}
    ${n.code ? `<span class="login-code">${esc(n.code)} <button type="button" class="linkish" data-act="copy-code" data-code="${esc(n.code)}">复制</button></span>` : ''}
  </div>`).join('');
  const prompt = s.prompt && !s.done ? `<form class="login-prompt" data-login-prompt>
    <label>${esc(s.prompt.message || '请输入命令行要求的代码')}<input name="answer" placeholder="${esc(s.prompt.placeholder || '粘贴代码')}" autocomplete="off"></label>
    <button type="submit" class="btn small primary">提交</button>
  </form>` : '';
  // 浏览器授权失败时（例如浏览器打不开 127.0.0.1），把地址栏里的回调地址粘回来
  const callback = s.canManualCallback && !s.done ? `<form class="login-callback" data-login-callback>
    <label>手动回调地址<input name="url" placeholder="http://127.0.0.1:1455/auth/callback?code=…&state=…" autocomplete="off"></label>
    <span class="hint">浏览器完成授权后，如果停在一个打不开的页面，把地址栏里的完整地址复制到这里；只有这次登录的本机地址会被接受。</span>
    <div class="login-callback-foot"><button type="submit" class="btn small primary">提交回调地址</button><span class="form-msg" data-cb-msg></span></div>
  </form>` : '';
  const waited = s.startedAt ? Math.max(0, Math.round((Date.now() - s.startedAt) / 1000)) : 0;
  const hasCode = (s.notices || []).some(n => n.code);
  const hasUrl = (s.notices || []).some(n => n.url);
  let status;
  if (s.done) status = `<p class="login-result ${s.state === 'success' ? 'ok' : 'bad'}">${esc(s.error || (s.state === 'success' ? '登录成功。' : ''))}</p>`;
  else if (!hasUrl && !hasCode) status = `<p class="hint">正在等待官方命令行返回登录网址…（已等待 ${waited} 秒）${waited > 20 ? '如果一直没有出现，可以点“取消登录”后重试。' : ''}</p>`;
  else status = `<p class="hint">${hasCode
    ? `设备码登录已启动：在浏览器输入上面的设备码，然后回到这里等状态自动刷新。（已等待 ${waited} 秒）`
    : `浏览器登录已启动：点“打开登录页面”完成授权，然后回到这里等状态自动刷新。登录由官方 CLI 在本机完成，token 不会经过浏览器。（已等待 ${waited} 秒）`}</p>`;
  return `<div class="login-session">
    ${notices}
    ${prompt}
    ${callback}
    ${status}
  </div>`;
}

function loginStateOf(pid) {
  if (login?.providerId !== pid) return null;
  return login.session;
}

// ---------- 交互 ----------
function currentDraft() {
  if (!openId) return null;
  const key = openId === '__add' ? '__add' : formIdOf(openId);
  return drafts[key] || null;
}

function msgFor(form, text, ok = false) {
  const el = form?.querySelector?.('[data-msg]');
  if (!el) return;
  el.textContent = text;
  el.className = 'form-msg ' + (ok ? 'ok' : 'bad');
}

function onClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  const form = btn.closest('form') || btn.closest('.provider-form');
  const d = currentDraft();

  if (act === 'edit') {
    openId = btn.dataset.pid;
    drafts[openId] ||= providerDraft(providers.find(p => p.id === openId));
    renderProviderList();
    return;
  }
  if (act === 'add') {
    openId = '__add';
    addMode = 'catalog';
    addCatalogId = catalog.find(c => !providers.some(p => p.catalogId === c.id))?.id || '';
    const c = catalog.find(x => x.id === addCatalogId);
    drafts.__add = c ? catalogDraft(c) : customDraft();
    if (!c) addMode = 'custom';
    renderProviderList();
    return;
  }
  if (act === 'add-mode') {
    addMode = btn.dataset.mode;
    if (addMode === 'catalog') {
      const c = catalog.find(x => x.id === addCatalogId && !providers.some(p => p.catalogId === x.id)) || catalog.find(c => !providers.some(p => p.catalogId === c.id));
      addCatalogId = c?.id || '';
      drafts.__add = c ? catalogDraft(c) : customDraft();
    } else {
      drafts.__add = customDraft();
    }
    renderProviderList();
    return;
  }
  if (act === 'cancel') {
    if (openId === '__add') { openId = null; fetchState = null; }
    else { delete drafts[openId]; openId = null; }
    fetchState = null;
    renderProviderList();
    return;
  }
  if (act === 'reveal') {
    const k = form?.elements?.apiKey || form?.querySelector('[data-field=apiKey]');
    if (k) k.type = k.type === 'password' ? 'text' : 'password';
    return;
  }
  if (act === 'clearkey') {
    if (!d) return;
    d.clearKey = true; d.keySource = 'none'; d.keyTail = ''; d.apiKey = '';
    renderProviderList();
    if (openId) msgFor(document.querySelector(`[data-pid="${CSS.escape(openId)}"]`), '保存后会清除已保存的 key。', true);
    return;
  }
  if (act === 'save') { save(btn); return; }
  if (act === 'test') { test(btn); return; }
  if (act === 'delete') { removeProvider(btn.dataset.pid); return; }
  if (act === 'add-model') {
    if (!d) return;
    d.models.push(normModel());
    expandedModels.add(`${formIdOf(openId)}:${d.models.length - 1}`);
    renderProviderList();
    return;
  }
  if (act === 'toggle-model') {
    const i = Number(btn.dataset.i);
    const key = `${formIdOf(openId)}:${i}`;
    if (expandedModels.has(key)) expandedModels.delete(key); else expandedModels.add(key);
    d.models[i]._expanded = !d.models[i]._expanded;
    renderProviderList();
    return;
  }
  if (act === 'del-model') {
    const i = Number(btn.dataset.i);
    d.models.splice(i, 1);
    expandedModels.clear();
    renderProviderList();
    return;
  }
  if (act === 'add-eff') {
    const i = Number(btn.dataset.i);
    const m = d.models[i];
    const used = Object.keys(m.reasoningEfforts);
    const next = INITIAL_LEVELS.find(l => !used.includes(l)) || KNOWN_LEVELS.find(l => !used.includes(l));
    if (next) {
      m.reasoningEfforts[next] = next === 'off' ? null : next;
      if (!m.defaultEffort) m.defaultEffort = next === 'off' ? '' : next;
    }
    renderProviderList();
    return;
  }
  if (act === 'del-eff') {
    const i = Number(btn.dataset.i), j = Number(btn.dataset.j);
    const m = d.models[i];
    const level = Object.keys(m.reasoningEfforts)[j];
    delete m.reasoningEfforts[level];
    if (m.defaultEffort === level) m.defaultEffort = Object.keys(m.reasoningEfforts).find(l => l !== 'off') || '';
    renderProviderList();
    return;
  }
  if (act === 'fetch') { fetchModels(form); return; }
  if (act === 'fetch-close') { fetchState = null; renderProviderList(); return; }
  if (act === 'fetch-all' || act === 'fetch-none') {
    if (!fetchState) return;
    fetchState.selected = act === 'fetch-all' ? new Set(fetchState.models.filter(m => !fetchState.present.some(p => p.id === m.id)).map(m => m.id)) : new Set();
    renderProviderList();
    return;
  }
  if (act === 'fetch-adopt') {
    if (!fetchState || !d) return;
    for (const m of fetchState.models) {
      if (!fetchState.selected.has(m.id) || d.models.some(x => x.id === m.id)) continue;
      d.models.push(normModel(m));
    }
    fetchState = null;
    renderProviderList();
    return;
  }
  if (act === 'start-login') {
    const pid = btn.dataset.pid;
    openId = pid;
    drafts[pid] ||= providerDraft(providers.find(p => p.id === pid));
    fetchState = null;
    renderProviderList();
    startLogin(pid);
    return;
  }
  if (act === 'login') { startLogin(btn.dataset.pid); return; }
  if (act === 'status') { refreshStatus(btn.dataset.pid); return; }
  if (act === 'logout') { logout(btn.dataset.pid); return; }
  if (act === 'copy-code') { copyText(btn.dataset.code); return; }
}

function onInput(e) {
  const d = currentDraft();
  if (!d) return;
  const t = e.target;
  if (t.dataset.field) {
    const f = t.dataset.field;
    if (f === 'apiKey') {
      d.apiKey = t.value;
      const reveal = t.form?.querySelector('[data-act=reveal]') || t.closest('.key-input')?.querySelector('[data-act=reveal]');
      if (reveal) reveal.hidden = !t.value;
      if (t.value) d.clearKey = false;
      return;
    }
    if (f === 'models') return;
    d[f] = t.value;
    return;
  }
  if (t.dataset.modelField) {
    const i = Number(t.dataset.i), f = t.dataset.modelField;
    const v = t.value;
    d.models[i][f] = f === 'contextWindow' || f === 'maxTokens' ? v : v;
    return;
  }
  if (t.dataset.effValue !== undefined) {
    const i = Number(t.dataset.i), j = Number(t.dataset.j);
    const m = d.models[i];
    const level = Object.keys(m.reasoningEfforts)[j];
    m.reasoningEfforts[level] = t.value.trim() === '' ? (level === 'off' ? null : '') : t.value.trim();
    return;
  }
}

function onChange(e) {
  const d = currentDraft();
  if (!d) return;
  const t = e.target;
  if (t.dataset.addCatalog !== undefined) {
    addCatalogId = t.value;
    const c = catalog.find(x => x.id === addCatalogId);
    if (c) drafts.__add = catalogDraft(c);
    renderProviderList();
    return;
  }
  if (t.dataset.field) { d[t.dataset.field] = t.value; return; }
  if (t.dataset.modelInput) {
    const i = Number(t.dataset.i);
    const m = d.models[i];
    const set = new Set(m.input || ['text']);
    if (t.checked) set.add(t.dataset.modelInput); else set.delete(t.dataset.modelInput);
    m.input = set.size ? [...set] : null;
    return;
  }
  if (t.dataset.effSwitch !== undefined) {
    const i = Number(t.dataset.i);
    const m = d.models[i];
    if (t.checked) {
      m.reasoningEfforts = Object.fromEntries(INITIAL_LEVELS.map(l => [l, l === 'off' ? null : l]));
      m.defaultEffort = 'medium';
    } else {
      m.reasoningEfforts = null; m.defaultEffort = '';
    }
    renderProviderList();
    return;
  }
  if (t.dataset.effLevel !== undefined) {
    const i = Number(t.dataset.i), j = Number(t.dataset.j);
    const m = d.models[i];
    const levels = Object.keys(m.reasoningEfforts);
    const from = levels[j], to = t.value;
    const wire = m.reasoningEfforts[from];
    const carried = typeof wire === 'string' && wire !== '' && wire !== from && from !== 'off' && to !== 'off';
    const entries = levels.map((l, k) => [k === j ? to : l, k === j ? (carried ? wire : (to === 'off' ? null : to)) : m.reasoningEfforts[l]]);
    m.reasoningEfforts = Object.fromEntries(entries);
    if (m.defaultEffort === from) m.defaultEffort = to;
    renderProviderList();
    return;
  }
  if (t.dataset.effDefault !== undefined) {
    d.models[Number(t.dataset.i)].defaultEffort = t.value;
    return;
  }
  if (t.dataset.fetchI !== undefined) {
    const m = fetchState.models[Number(t.dataset.fetchI)];
    if (!m) return;
    if (t.checked) fetchState.selected.add(m.id); else fetchState.selected.delete(m.id);
    return;
  }
  if (t.dataset.field === 'type' || t.dataset.field === 'name' || t.dataset.field === 'baseUrl') d[t.dataset.field] = t.value;
}

// ---------- 保存 / 测试 / 删除 ----------
export function modelsPayload(d) {
  const out = [];
  const seen = new Set();
  d.models.forEach((m, i) => {
    const id = String(m.id || '').trim();
    if (!id) throw new Error(`第 ${i + 1} 个模型：模型 ID 不能为空。`);
    if (seen.has(id)) throw new Error(`模型 ID 不能重复：${id}`);
    seen.add(id);
    const row = { id };
    if (String(m.name || '').trim()) row.name = String(m.name).trim();
    for (const k of ['contextWindow', 'maxTokens']) {
      if (m[k] === '' || m[k] === undefined || m[k] === null) continue;
      const n = Number(m[k]);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`${id}：${k === 'contextWindow' ? '上下文窗口' : '最大输出 token 数'}必须是正整数。`);
      row[k] = n;
    }
    if (m.input?.length) row.input = m.input;
    if (m.reasoningEfforts !== null) {
      const entries = Object.entries(m.reasoningEfforts);
      if (!entries.some(([l]) => l !== 'off')) throw new Error(`${id}：至少添加一个 Off 以外的档位；不需要思考请关闭推理等级。`);
      for (const [level, wire] of entries) {
        if (level !== 'off' && !String(wire || '').trim()) throw new Error(`${id}：档位 ${level} 需要填写 API 参数值。`);
      }
      row.reasoningEfforts = Object.fromEntries(entries.map(([l, w]) => [l, l === 'off' ? null : String(w).trim()]));
      if (m.defaultEffort && Object.hasOwn(row.reasoningEfforts, m.defaultEffort)) row.defaultEffort = m.defaultEffort;
    }
    out.push(row);
  });
  return out;
}

function draftPayload(d, isNew, isCustom) {
  const body = { name: d.name, models: modelsPayload(d) };
  if (d.apiKey) body.apiKey = d.apiKey;
  if (d.clearKey) body.clearKey = true;
  if (d.subscription) {
    if (d.bin !== undefined) body.bin = d.bin;
  } else {
    body.type = d.type;
    body.baseUrl = d.baseUrl;
    if (isNew) {
      body.id = String(d.id || '').trim();
      if (d.catalogId) body.catalogId = d.catalogId;
    }
  }
  return body;
}

async function save(btn) {
  const form = btn.closest('.provider-form') || btn.closest('form');
  const d = currentDraft();
  if (!d) return;
  const isAdd = openId === '__add';
  const isCustom = isAdd && addMode === 'custom';
  try {
    const body = draftPayload(d, isAdd, isCustom);
    const r = isAdd
      ? await ctx.api('/api/providers', { method: 'POST', body })
      : await ctx.api(`/api/providers/${encodeURIComponent(openId)}`, { method: 'PUT', body });
    await load();
    ctx.onProviders?.(providers);
    if (isAdd) {
      openId = body.id;
      drafts[openId] = null;
      delete drafts[openId];
    } else {
      drafts[openId] = providerDraft(providers.find(p => p.id === openId));
    }
    render();
    const nf = document.querySelector(`[data-pid="${CSS.escape(openId)}"] [data-msg]`);
    if (nf) { nf.textContent = `已保存 ${d.name || body.id}。`; nf.className = 'form-msg ok'; }
    if (isAdd) await ctx.refreshMembers?.();
  } catch (err) { msgFor(form, err.message); }
}

async function test(btn) {
  const form = btn.closest('.provider-form') || btn.closest('form');
  const d = currentDraft();
  if (!d) return;
  msgFor(form, '测试中…', true);
  try {
    const body = draftPayload(d, openId === '__add', openId === '__add' && addMode === 'custom');
    body.model = d.models[0]?.id || '';
    body.effort = '';
    const r = await ctx.api('/api/providers/test', { method: 'POST', body: { ...body, providerId: openId === '__add' ? undefined : openId, models: body.models } });
    msgFor(form, r.ok ? `✓ ${r.text}` : `✗ ${r.error}`, r.ok);
  } catch (err) { msgFor(form, err.message); }
}

async function removeProvider(pid) {
  const p = providers.find(x => x.id === pid);
  if (!p) return;
  if (!confirm(`删除 ${p.name}？会移除它的配置和保存的 API 密钥。`)) return;
  try {
    const r = await ctx.api(`/api/providers/${encodeURIComponent(pid)}`, { method: 'DELETE', body: {} });
    await load();
    ctx.onProviders?.(providers);
    ctx.onSaved?.(r.members);
    if (openId === pid) openId = null;
    render();
  } catch (err) { alert(err.message); }
}

async function fetchModels(form) {
  const d = currentDraft();
  if (!d) return;
  const formId = formIdOf(openId);
  fetchState = { formId, models: [], selected: new Set(), error: '', loading: true, present: d.models.filter(m => m.id) };
  renderProviderList();
  try {
    const body = { providerId: openId === '__add' ? undefined : openId };
    if (openId === '__add') Object.assign(body, { id: d.id, catalogId: d.catalogId || undefined, type: d.type, baseUrl: d.baseUrl, apiKey: d.apiKey || undefined, models: d.models });
    else { body.baseUrl = d.baseUrl; body.apiKey = d.apiKey || undefined; }
    body.models = modelsPayload(d);
    const r = await ctx.api('/api/providers/models', { method: 'POST', body });
    fetchState = { formId, models: r.models || [], selected: new Set((r.models || []).map(m => m.id)), error: r.error || '', loading: false, present: d.models.filter(m => m.id) };
  } catch (err) {
    fetchState = { formId, models: [], selected: new Set(), error: err.message, loading: false, present: d.models.filter(m => m.id) };
  }
  renderProviderList();
}

// ---------- 订阅登录 ----------
function setLogin(pid, session) {
  loginPoller.stop();
  login = { providerId: pid, session };
}

function scrollToLogin() {
  requestAnimationFrame(() => {
    const el = document.getElementById('loginPanel');
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.top < 60 || r.top > window.innerHeight - 80) el.scrollIntoView({ block: 'nearest' });
  });
}

async function startLogin(pid) {
  try {
    const r = await ctx.api(`/api/providers/${encodeURIComponent(pid)}/login`, { method: 'POST', body: {} });
    setLogin(pid, r.login);
    renderProviderList();
    scrollToLogin();
    pollLogin();
  } catch (err) { alert(err.message); }
}

function pollLogin() {
  if (!login) return;
  loginPoller.start(); // 幂等：同一个会话最多一个定时器
}

async function pollLoginTick() {
  if (!login) { loginPoller.stop(); return; }
  const current = login;
  try {
    const r = await ctx.api(`/api/logins/${encodeURIComponent(current.session.id)}`);
    if (!login || login.session.id !== current.session.id) return; // 期间换了会话
    login.session = r.login;
    // 不要打断正在粘贴的代码：登录轮询不重绘输入框
    const typing = document.querySelector('#loginPanel .login-prompt input, #loginPanel .login-callback input');
    const busyTyping = typing && (document.activeElement === typing || typing.value);
    if (openId === login.providerId && (!busyTyping || r.login.done)) renderProviderList();
    if (r.login.done) {
      loginPoller.stop();
      await load();
      if (openId === login.providerId) renderProviderList();
    }
  } catch {
    loginPoller.stop();
  }
}

async function refreshStatus(pid) {
  try {
    const r = await ctx.api(`/api/providers/${encodeURIComponent(pid)}/status`, { method: 'POST', body: {} });
    await load();
    renderProviderList();
    const nf = document.querySelector(`[data-pid="${CSS.escape(pid)}"] [data-msg]`);
    if (nf) { nf.textContent = r.status ? `状态：${r.status.label}` : '已刷新'; nf.className = 'form-msg ok'; }
  } catch (err) { alert(err.message); }
}

async function logout(pid) {
  if (!confirm('退出这个订阅账号的登录？退出的只是官方命令行当前使用的账号。')) return;
  try {
    const r = await ctx.api(`/api/providers/${encodeURIComponent(pid)}/logout`, { method: 'POST', body: {} });
    if (!r.ok) {
      // 退出失败：刷新一次状态，把固定原因显示在编辑卡片里
      await load();
      renderProviderList();
      const nf = document.querySelector(`[data-pid="${CSS.escape(pid)}"] [data-msg]`);
      if (nf) { nf.textContent = r.error || '退出登录失败'; nf.className = 'form-msg bad'; }
      else alert(r.error || '退出登录失败');
      return;
    }
    loginPoller.stop();
    login = null;
    await load();
    renderProviderList();
  } catch (err) { alert(err.message); }
}

async function submitCallbackLogin(form) {
  if (!login || !form) return;
  const input = form.elements.url;
  const msg = form.querySelector('[data-cb-msg]');
  const url = String(input?.value || '').trim();
  if (!url) { if (msg) { msg.textContent = '请先粘贴回调地址'; msg.className = 'form-msg bad'; } return; }
  try {
    const r = await ctx.api(`/api/logins/${encodeURIComponent(login.session.id)}/callback`, { method: 'POST', body: { url } });
    login.session = r.login;
    renderProviderList();
    scrollToLogin();
  } catch (err) {
    if (msg) { msg.textContent = err.message; msg.className = 'form-msg bad'; }
    else alert(err.message);
  }
}

async function answerLogin(form) {
  if (!login || !form) return;
  const text = form.elements.answer.value;
  try {
    const r = await ctx.api(`/api/logins/${encodeURIComponent(login.session.id)}/answer`, { method: 'POST', body: { text } });
    login.session = r.login;
    renderProviderList();
  } catch (err) { alert(err.message); }
}

function copyText(text) {
  try { navigator.clipboard?.writeText(text); } catch {}
}

// 登录面板里的提问表单和复制按钮单独处理（避免和 provider 表单的 submit 冲突）
document.addEventListener('submit', e => {
  if (e.target.matches('[data-login-prompt]')) { e.preventDefault(); answerLogin(e.target); }
  if (e.target.matches('[data-login-callback]')) { e.preventDefault(); submitCallbackLogin(e.target); }
});
document.addEventListener('click', e => {
  const b = e.target.closest('[data-act="cancel-login"]');
  if (!b) return;
  const pid = b.dataset.pid;
  if (login) {
    ctx.api(`/api/logins/${encodeURIComponent(login.session.id)}/cancel`, { method: 'POST', body: {} })
      .then(r => { login.session = r.login; renderProviderList(); }).catch(() => {});
  }
});
