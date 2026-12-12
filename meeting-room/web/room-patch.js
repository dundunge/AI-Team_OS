// 房间 PATCH 结果保护：较晚返回的旧房间 PATCH 不能覆盖已经切过去的房间。
// 只更新房间列表；只有返回的 room.id 仍是当前房间时才写入 state.room 并重绘。
export function applyRoomPatch({ room, currentRoomId, upsertRoom, setRoom, render }) {
  if (!room?.id) return false;
  upsertRoom?.(room);
  if (!currentRoomId || room.id !== currentRoomId) return false;
  setRoom?.(room);
  render?.();
  return true;
}

// 从发请求到校验再写入的完整页面流程；读取的是请求返回时的当前房间。
export async function patchRoom({ state, api, roomId, patch, upsertRoom, render }) {
  const res = await api(`/api/rooms/${roomId}`, { method: 'PATCH', body: patch });
  return applyRoomPatch({
    room: res.room, currentRoomId: state.room?.id, upsertRoom,
    setRoom: room => { state.room = room; }, render,
  });
}
