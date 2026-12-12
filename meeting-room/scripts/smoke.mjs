// 真实调用冒烟测试：对每个成员发一句真实的话，逐个打印结果（成功 / 失败及原因 / 未配置）。
// v0.3：配置来自 data/providers.json + data/members.json（服务商 / 模型 / 推理强度），.env 作为后备。
// 用法：npm run smoke   或   node scripts/smoke.mjs gpt deepseek
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { loadEnv, redact } from '../src/env.mjs';
import { Registry } from '../src/registry.mjs';
import { speak, memberStatus } from '../src/adapters/index.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = loadEnv(join(root, '.env'));
const only = process.argv.slice(2);
const registry = new Registry({ dataDir: join(root, 'data'), seedFile: join(root, 'members.json'), env });
const members = registry.runtimeMembers().filter(m => m.adapter !== 'fake' && (!only.length || only.includes(m.id)));

console.log(`配置来源：data/providers.json + data/members.json${existsSync(join(root, '.env')) ? ' + .env 后备' : ''}`);
const rows = [];
for (const m of members) {
  const st = memberStatus(m);
  const where = `${m.providerName || m.providerId || ''}${m.model ? ' / ' + m.model : ''}${m.effortLevel ? ' / ' + m.effortLevel : ''}`;
  if (!st.configured) { rows.push([m.id, m.adapter, '未配置', `${st.label}${st.hint ? '：' + st.hint : ''}${where ? '（' + where + '）' : ''}`]); continue; }
  const t0 = Date.now();
  try {
    const r = await speak({
      member: { ...m, timeoutSec: Math.min(m.timeoutSec, 120) },
      system: '你是连通性测试助手。只用一句中文回答，不超过 40 字。',
      transcript: [{ role: 'user', name: '用户', content: '请用一句话说你好，并说出你是哪个模型。' }],
      sandboxRoot: join(root, 'data/sandbox'),
    });
    rows.push([m.id, m.adapter, `成功 ${Date.now() - t0}ms`, `${where ? '[' + where + '] ' : ''}${r.text.replace(/\s+/g, ' ').slice(0, 120)}`]);
  } catch (e) {
    rows.push([m.id, m.adapter, `失败（${e.code}）`, e.message]);
  }
}
for (const r of rows) console.log(redact(`- ${r[0].padEnd(12)} ${r[1].padEnd(17)} ${r[2]}：${r[3]}`));
