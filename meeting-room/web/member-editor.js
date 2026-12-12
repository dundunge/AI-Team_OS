// 成员编辑：选择服务商、模型和推理强度（全局默认值）。
// 结构参照 DSH 的"Bot 模型选择"：服务商和模型分开，推理档位来自模型自己的声明。
import { escapeHtml as esc } from './markdown.js';

let ctx = null;
let editing = null;   // 正在编辑的成员 id，null 表示新建
let draft = null;     // 当前表单的模型/服务商草稿

export function initMemberEditor(c) {
  ctx = c;
  const dlg = document.getElementById('memberDialog');
  document.getElementById('closeMember').onclick = () => dlg.close();
  dlg.addEventListener('click', e => { if (e.target === dlg) dlg.close(); });
  document.getElementById('memberForm').addEventListener('submit', onSubmit);
  document.getElementById('memberForm').addEventListener('click', onClick);
  document.getElementById('memberForm').addEventListener('change', onChange);
}

const providerOf = id => ctx.getProviders().find(p => p.id === id);
const memberOf = id => ctx.getMembers().find(m => m.id === id);

function modelsOf(providerId) {
  return providerOf(providerId)?.models || [];
}

function effortsOf(providerId, model) {
  const p = providerOf(providerId);
  const entry = (p?.models || []).find(m => m.id === model);
  return entry?.reasoningEfforts || null;
}

function option(value, label, selected) {
  return `<option value="${esc(value)}" ${value === selected ? 'selected' : ''}>${esc(label)}</option>`;
}

function memberBody(m) {
  const providers = ctx.getProviders();
  const pid = draft.providerId || providers[0]?.id || '';
  const provider = providerOf(pid);
  const models = modelsOf(pid);
  const model = draft.model || '';
  const efforts = effortsOf(pid, model);
  const modelDefault = efforts ? (models.find(x => x.id === model)?.defaultEffort || '') : '';
  const effortOptions = efforts
    ? Object.keys(efforts).map(level => option(level, level === 'off' ? 'off（关闭思考）' : level, draft.effort || '')).join('')
    : '';
  const suggestions = models.map(x => `<option value="${esc(x.id)}">${esc(x.name || x.id)}</option>`).join('');
  return `
    ${m ? '' : `<label>成员 ID<input name="id" value="${esc(draft.id || '')}" placeholder="例如 my-relay" required>
      <span class="hint">以小写字母开头，只能用小写字母、数字和连字符。</span></label>`}
    <div class="row2">
      <label>名字<input name="name" value="${esc(draft.name || '')}" maxlength="30" required></label>
      <label>颜色<input name="color" type="color" value="${esc(/^#[0-9a-f]{6}$/i.test(draft.color || '') ? draft.color : '#8b95a7')}"></label>
    </div>
    <label>服务商<select name="providerId">${providers.map(p => option(p.id, `${p.name}${p.subscription ? '（订阅）' : ''}`, pid)).join('')}</select></label>
    <label>模型
      <input name="model" list="memberModelOptions" value="${esc(model)}" placeholder="${esc(models[0]?.id || '留空使用服务商默认模型')}" autocomplete="off">
      <datalist id="memberModelOptions">${suggestions}</datalist>
      <span class="hint">从目录里选，也可以直接填模型 ID。留空表示使用服务商默认模型${models[0] ? `（${esc(models[0].name || models[0].id)}）` : ''}。</span>
    </label>
    <label>推理强度
      <select name="effort" ${efforts ? '' : 'disabled'}>
        ${option('', modelDefault ? `跟随模型默认（${modelDefault}）` : '不指定（由服务商默认）', draft.effort || '')}
        ${effortOptions}
      </select>
      <span class="hint">${efforts
        ? `这个模型声明了推理档位：${Object.keys(efforts).map(l => l === 'off' ? 'off（不发送）' : l).join('、')}。`
        : '这个模型没有声明推理档位，不会发送推理强度参数；可以在"设置 → 模型"里给模型添加推理等级。'}</span>
    </label>
    <label>角色设定<textarea name="persona" rows="3" placeholder="这个成员在会上扮演什么角色">${esc(draft.persona || '')}</textarea></label>
    <div class="row2">
      <label>单次发言字数上限<input name="maxChars" type="number" min="50" max="5000" value="${esc(draft.maxChars ?? 600)}"></label>
      <label>超时（秒）<input name="timeoutSec" type="number" min="10" max="900" value="${esc(draft.timeoutSec ?? 180)}"></label>
    </div>
    <label class="check"><input type="checkbox" name="enabled" ${draft.enabled !== false ? 'checked' : ''}> 启用（停用后不再发言；新建会议时默认邀请已启用的成员）</label>
    <div class="form-foot">
      <span class="form-msg" data-msg></span>
      ${m && !m.builtin ? '<button type="button" class="btn" data-act="delete">删除成员</button>' : ''}
      <button type="button" class="btn" data-act="cancel">取消</button>
      <button type="button" class="btn ghost" data-act="test" title="用表单里当前的值试一次，不保存">测试</button>
      <button type="submit" class="btn primary">${m ? '保存' : '创建成员'}</button>
    </div>`;
}

function render() {
  document.getElementById('memberTitle').textContent = editing ? `成员设置 · ${draft?.name || editing}` : '新增成员';
  document.getElementById('memberBody').innerHTML = memberBody(editing ? memberOf(editing) : null);
}

export function openMemberEditor(id = null) {
  editing = id;
  const m = id ? memberOf(id) : null;
  const providers = ctx.getProviders();
  draft = m ? {
    name: m.name, color: m.color, providerId: m.providerId || providers[0]?.id || '', model: m.modelSet || m.model || '',
    effort: m.effortSet || '', persona: m.persona || '', maxChars: m.maxChars, timeoutSec: m.timeoutSec, enabled: m.enabled,
    id: m.id,
  } : {
    id: '', name: '', color: '#8b95a7', providerId: providers[0]?.id || '', model: '', effort: '',
    persona: '', maxChars: 600, timeoutSec: 180, enabled: true,
  };
  render();
  const dlg = document.getElementById('memberDialog');
  if (!dlg.open) dlg.showModal();
}

function collect(form, providers = ctx.getProviders()) {
  const f = form.elements;
  const out = {
    name: f.name.value, color: f.color.value, providerId: f.providerId.value, model: f.model.value,
    effort: f.effort.value, persona: f.persona.value, maxChars: Number(f.maxChars.value), timeoutSec: Number(f.timeoutSec.value),
    enabled: f.enabled.checked,
  };
  if (f.id) out.id = f.id.value.trim();
  // 服务商里没有这个模型 ID 时，不发送推理强度（无法确认档位）
  if (!providers.find(p => p.id === out.providerId)?.models?.find(m => m.id === out.model)?.reasoningEfforts) out.effort = '';
  return out;
}

function msg(text, ok = false) {
  const el = document.querySelector('#memberForm [data-msg]');
  if (!el) return;
  el.textContent = text;
  el.className = 'form-msg ' + (ok ? 'ok' : 'bad');
}

function syncDraft(form) {
  const f = form.elements;
  draft = { ...draft, name: f.name.value, color: f.color.value, providerId: f.providerId.value, model: f.model.value, effort: f.effort.value, persona: f.persona.value, maxChars: Number(f.maxChars.value), timeoutSec: Number(f.timeoutSec.value), enabled: f.enabled.checked };
  if (f.id) draft.id = f.id.value.trim();
}

function onChange(e) {
  const t = e.target;
  if (!t.name) return;
  if (t.name === 'providerId') {
    syncDraft(t.form);
    // 换服务商：模型和推理强度跟着目录重置
    draft.model = modelsOf(draft.providerId)[0]?.id || '';
    draft.effort = '';
    render();
    return;
  }
  if (t.name === 'model') {
    syncDraft(t.form);
    draft.effort = '';
    render();
    return;
  }
  syncDraft(t.form);
}

async function onSubmit(e) {
  e.preventDefault();
  const form = e.target;
  const d = collect(form);
  try {
    const r = editing
      ? await ctx.api(`/api/members/${encodeURIComponent(editing)}`, { method: 'PUT', body: d })
      : await ctx.api('/api/members', { method: 'POST', body: d });
    ctx.onSaved(r.members);
    document.getElementById('memberDialog').close();
  } catch (err) { msg(err.message); }
}

async function onClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const form = e.target.closest('form');
  switch (btn.dataset.act) {
    case 'cancel': document.getElementById('memberDialog').close(); break;
    case 'delete': {
      if (!editing) return;
      if (!confirm(`删除成员 ${draft.name || editing}？它会被移出正在使用它的房间。`)) return;
      try {
        const r = await ctx.api(`/api/members/${encodeURIComponent(editing)}`, { method: 'DELETE', body: {} });
        ctx.onSaved(r.members);
        document.getElementById('memberDialog').close();
      } catch (err) { msg(err.message); }
      break;
    }
    case 'test': {
      msg('测试中…', true);
      try {
        const r = await requestMemberTest({ form, api: ctx.api, providers: ctx.getProviders() });
        msg(r.ok ? `✓ ${r.text}` : `✗ ${r.error}`, r.ok);
      } catch (err) { msg(err.message); }
      break;
    }
  }
}

export { effortsOf, modelsOf };

// 点击测试和回归测试共用实际请求流程，编辑与新建均使用当前表单。
export function requestMemberTest({ form, api, providers }) {
  const d = collect(form, providers);
  return api('/api/members/test', { method: 'POST', body: d });
}
