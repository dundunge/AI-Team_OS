import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Registry } from '../src/registry.mjs';
import { tmp } from './helpers.mjs';

test('推理强度：previewMember（测试）和正式 resolve 用同一套最终档位，跟随模型默认时也发送 defaultEffort', () => {
  const dir = tmp();
  const seed = join(dir, 'members.json');
  writeFileSync(seed, JSON.stringify({ members: [] }));
  const r = new Registry({ dataDir: join(dir, 'data'), seedFile: seed, env: {} });
  r.createProvider({
    id: 'local', name: '本地', type: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1',
    models: [{ id: 'think', reasoningEfforts: { off: null, low: 'low', high: 'high' }, defaultEffort: 'high' }],
  });
  r.createMember({ id: 'member', name: '成员', providerId: 'local', model: 'think', effort: '' });
  const formal = r.resolve('member');
  const preview = r.previewMember({ providerId: 'local', model: 'think', effort: '' });
  assert.equal(formal.effortLevel, 'high');
  assert.equal(formal.effort, 'high');
  assert.equal(preview.effortLevel, formal.effortLevel, '测试和正式解析的档位必须一致');
  assert.equal(preview.effort, formal.effort, '测试和正式解析发送的参数必须一致');

  const previewLow = r.previewMember({ providerId: 'local', model: 'think', effort: 'low' });
  const formalLow = r.resolve('member', { effort: 'low' });
  assert.equal(previewLow.effortLevel, formalLow.effortLevel);
  assert.equal(previewLow.effort, formalLow.effort);
  assert.equal(previewLow.effort, 'low');
});
