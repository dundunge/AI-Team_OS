// 输入框：发送失败时把原文放回去，但不能覆盖用户在等待期间新打的字。
// 浏览器和测试（node）共用这个模块。

export function restoreAfterFailure(current, sent) {
  if (!current.trim()) return sent;           // 输入框还是空的：原样放回
  if (current.includes(sent)) return current; // 已经放回过了
  return `${sent}\n${current}`;               // 新打的字保留在后面
}
