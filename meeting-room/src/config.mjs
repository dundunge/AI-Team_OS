// 成员配置：members.json 描述成员，.env 只放密钥和地址。
import { readFileSync } from 'node:fs';
import { registerSecret } from './env.mjs';

export function loadMembers(file, env) {
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  return resolveMembers(cfg, env);
}

export function resolveMembers(cfg, env) {
  const d = cfg.defaults || {};
  return (cfg.members || []).map(m => {
    const r = {
      maxChars: d.maxChars ?? 600,
      timeoutSec: d.timeoutSec ?? 180,
      enabled: true,
      ...m,
    };
    r.model = (m.modelEnv && env[m.modelEnv]) || m.model || '';
    r.baseUrl = (m.baseUrlEnv && env[m.baseUrlEnv]) || m.baseUrl || '';
    r.apiKey = (m.apiKeyEnv && env[m.apiKeyEnv]) || '';
    r.bin = (m.binEnv && env[m.binEnv]) || m.bin || '';
    registerSecret(r.apiKey);
    return r;
  });
}

// 返回给浏览器的成员信息：绝不包含 apiKey，只说密钥"有没有、来自哪里"
const HTTP = ['openai-chat', 'openai-responses'];
export function publicMember(m, status) {
  return {
    id: m.id, name: m.name, color: m.color, adapter: m.adapter,
    model: m.model || '', persona: m.persona || '', maxChars: m.maxChars, timeoutSec: m.timeoutSec,
    enabled: !!m.enabled, configured: status.configured, status: status.label,
    hint: status.hint || '',
    http: HTTP.includes(m.adapter), custom: !!m.custom, fake: !!m.fake,
    baseUrl: HTTP.includes(m.adapter) ? (m.baseUrl || '') : '',
    keySource: m.keySource || 'none', keyEnv: m.apiKeyEnv || '',
    keyTail: HTTP.includes(m.adapter) && m.apiKey ? (m.apiKey.length >= 8 ? m.apiKey.slice(-4) : '****') : '',
  };
}
