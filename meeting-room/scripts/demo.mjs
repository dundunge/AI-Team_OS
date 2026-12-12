// 演示实例：只有假成员和假的动手成员，不调用任何模型和桥，不花额度。
// 数据和工作目录都放在系统临时目录里，不碰 data/ 下真实的会议记录。
// 用法：npm run demo（默认端口 4188，可用 DEMO_PORT 改）
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'meeting-room-demo-'));
const membersFile = join(tmp, 'members.json');
writeFileSync(membersFile, JSON.stringify({ members: [] }));

const app = createApp({
  rootDir: root,
  env: { PATH: process.env.PATH, HOME: process.env.HOME, USER: process.env.USER, MEETING_FAKE_MEMBERS: '1' },
  membersFile,
  dataDir: join(tmp, 'data'),
  workspaceRoot: join(tmp, 'workspaces'),
  // 指向一个不存在的登记文件：真的桥在演示里都显示"用不了"，点不到，也就不会误花额度
  bridgesConfig: join(tmp, 'no-bridges.json'),
  // 演示时不真的弹访达和浏览器，只打印要打开的路径
  opener: target => console.log('[demo] open', target),
});
const port = Number(process.env.DEMO_PORT || 4188);
app.server.listen(port, '127.0.0.1', () => console.log(`演示实例：http://127.0.0.1:${port}（数据在 ${tmp}）`));
