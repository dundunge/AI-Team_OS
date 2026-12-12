// 切换房间：只认最后一次打开的房间。较早发出的加载请求晚返回时直接丢弃，
// 旧房间的事件流先关掉，关掉之后还到达的事件也丢弃，并核对事件属于当前房间。
// 浏览器和测试（node）共用这个模块。

export function createRoomSwitcher({ fetchRoom, openStream, onSnapshot, onEvent }) {
  let seq = 0;
  let current = null; // { id, stream }

  function close() {
    if (current?.stream) current.stream.close();
    current = null;
  }

  async function open(id) {
    const my = ++seq;
    close();
    if (!id) { onSnapshot(null); return; }
    const data = await fetchRoom(id).catch(e => { if (my === seq) throw e; return null; });
    if (my !== seq || !data) return; // 期间又打开了别的房间
    if (data.room?.id !== id) return;
    onSnapshot(data);
    const entry = { id, stream: null };
    entry.stream = openStream(id, (type, payload) => {
      if (current !== entry) return; // 已经切走了
      if (type === 'snapshot' && payload.room?.id !== id) return;
      if (type === 'room' && payload.id !== id) return;
      if (type === 'snapshot') onSnapshot(payload);
      else onEvent(type, payload);
    });
    current = entry;
  }

  return { open, close, get currentId() { return current?.id ?? null; } };
}
