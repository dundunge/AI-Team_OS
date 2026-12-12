// 存储：data/rooms/<id>/{room.json, messages.jsonl, minutes.md}
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, readdirSync, existsSync, renameSync, chmodSync, statSync } from 'node:fs';
import { join } from 'node:path';

function tighten(path, depth) {
  try {
    const st = statSync(path);
    if (st.isDirectory()) {
      if ((st.mode & 0o777) !== 0o700) chmodSync(path, 0o700);
      if (depth < 3) for (const name of readdirSync(path)) tighten(join(path, name), depth + 1);
    } else if (st.isFile() && (st.mode & 0o077)) chmodSync(path, 0o600);
  } catch {}
}

const ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;
export const validId = id => typeof id === 'string' && ID_RE.test(id);

export class Store {
  // 会议记录只给当前用户看：目录 0700、文件 0600；启动时把已有的记录也收紧（只改权限，不改内容）
  constructor(dataDir) {
    this.root = join(dataDir, 'rooms');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    tighten(dataDir, 0);
  }
  dir(id) {
    if (!validId(id)) throw new Error('bad room id');
    return join(this.root, id);
  }
  listRooms() {
    const out = [];
    for (const id of readdirSync(this.root)) {
      if (!validId(id)) continue;
      const f = join(this.root, id, 'room.json');
      if (existsSync(f)) { try { out.push(JSON.parse(readFileSync(f, 'utf8'))); } catch {} }
    }
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  saveRoom(room) {
    const d = this.dir(room.id);
    mkdirSync(d, { recursive: true, mode: 0o700 });
    const tmp = join(d, 'room.json.tmp');
    writeFileSync(tmp, JSON.stringify(room, null, 2), { mode: 0o600 });
    renameSync(tmp, join(d, 'room.json'));
  }
  appendMessage(id, msg) {
    const d = this.dir(id);
    mkdirSync(d, { recursive: true, mode: 0o700 });
    appendFileSync(join(d, 'messages.jsonl'), JSON.stringify(msg) + '\n', { mode: 0o600 });
  }
  loadRoom(id) {
    const d = this.dir(id);
    const f = join(d, 'room.json');
    if (!existsSync(f)) return null;
    const room = JSON.parse(readFileSync(f, 'utf8'));
    const messages = [];
    const mf = join(d, 'messages.jsonl');
    if (existsSync(mf)) {
      for (const line of readFileSync(mf, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { messages.push(JSON.parse(line)); } catch {}
      }
    }
    // 同一条消息可能被追加多次（例如外部修改），以最后一次为准
    const byId = new Map();
    for (const m of messages) byId.set(m.id, m);
    return { room, messages: [...byId.values()].sort((a, b) => a.seq - b.seq) };
  }
  writeMinutes(id, md) {
    writeFileSync(join(this.dir(id), 'minutes.md'), md, { mode: 0o600 });
  }
}
