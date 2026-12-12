// 对页面实际执行的模块逐个撤掉关键修复，再以断言失败验证测试强度；每次都恢复原文件。
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cases = [
  { name: 'old-app-integration', file: 'web/app.js', pattern: 'v032 #7 PATCH', sourceRef: '93ca51e:meeting-room/web/app.js' },
  { name: 'old-settings-integration', file: 'web/settings.js', pattern: 'v032 #7 刷新恢复', sourceRef: '93ca51e:meeting-room/web/settings.js' },
  {
    name: 'room-guard', file: 'web/room-patch.js', pattern: 'v032 #7 PATCH',
    from: '  if (!currentRoomId || room.id !== currentRoomId) return false;\n', to: '',
  },
  {
    name: 'member-full-form', file: 'web/member-editor.js', pattern: 'v032 #3 #7 成员',
    from: "  return api('/api/members/test', { method: 'POST', body: d });",
    to: "  return api('/api/members/test', { method: 'POST', body: { name: d.name, providerId: d.providerId, model: d.model, effort: d.effort } });",
  },
  {
    name: 'member-endpoint', file: 'web/member-editor.js', pattern: 'v032 #3 #7 成员',
    from: "  return api('/api/members/test', { method: 'POST', body: d });",
    to: "  return api('/api/members/saved/test', { method: 'POST', body: d });",
  },
  {
    name: 'login-start', file: 'web/login-poller.js', pattern: 'v032 #7 刷新恢复',
    from: '  return poller.start();', to: '  return false;',
  },
  {
    name: 'login-new-session-guard', file: 'web/login-poller.js', pattern: 'v032 #7 刷新恢复',
    from: '  if (localSameProvider && current?.session?.id !== provider.login.id) return false;\n', to: '',
  },
];
for (const c of cases) {
  const path = resolve(root, c.file);
  const original = readFileSync(path, 'utf8');
  if (!c.sourceRef && !original.includes(c.from)) throw new Error(`${c.name}: 找不到变异目标`);
  let result;
  try {
    const oldSource = c.sourceRef ? spawnSync('git', ['show', c.sourceRef], { cwd: root, encoding: 'utf8' }) : null;
    if (oldSource && oldSource.status !== 0) throw new Error(oldSource.stderr);
    writeFileSync(path, oldSource ? oldSource.stdout : original.replace(c.from, c.to));
    result = spawnSync(process.execPath, ['--test', '--test-reporter=spec', '--test-name-pattern', c.pattern, 'test/v032-web.test.mjs'], { cwd: root, encoding: 'utf8' });
  } finally { writeFileSync(path, original); }
  const output = (result.stdout || '') + (result.stderr || '');
  writeFileSync(resolve(root, `acceptance/v032-mutation-${c.name}.txt`), output);
  if (result.status !== 1 || !output.includes('ERR_ASSERTION') || /ERR_MODULE_NOT_FOUND|SyntaxError|ReferenceError/.test(output)) {
    throw new Error(`${c.name}: 没有得到预期的断言失败\n${output}`);
  }
  console.log(`${c.name}: 断言失败已捕获，源文件已恢复`);
}
