// 登录会话轮询：同一个会话最多一个定时器；刷新/重开设置时只补一次，不重复起。
// 浏览器和 node 测试共用（不依赖 DOM）。
export function createLoginPoller({ tick, interval = 1000, setIntervalFn = setInterval, clearIntervalFn = clearInterval }) {
  let timer = null;
  return {
    start() {
      if (timer) return false;
      timer = setIntervalFn(tick, interval);
      return true;
    },
    stop() {
      if (!timer) return false;
      clearIntervalFn(timer);
      timer = null;
      return true;
    },
    get running() { return timer !== null; },
  };
}

// 是否应该接回一个已有的登录会话：
// - 不同会话：接回
// - 同一会话但轮询已经停了：接回（只补一次）
// - 同一会话且正在轮询：不重复
export function shouldRestoreLogin({ current, providerId, view, running }) {
  if (!view || view.done) return false;
  if (current?.providerId === providerId && current?.session?.id === view.id) return !running;
  return true;
}

// providerForm 恢复会话的完整路径，包含新会话保护和实际启动轮询。
export function restoreLogin({ current, provider, poller, setLogin }) {
  if (!provider.subscription || !provider.login || provider.login.done) return false;
  const localSameProvider = current?.providerId === provider.id;
  if (localSameProvider && current?.session?.id !== provider.login.id) return false;
  if (!shouldRestoreLogin({ current, providerId: provider.id, view: provider.login, running: poller.running })) return false;
  const same = localSameProvider && current?.session?.id === provider.login.id;
  if (!same) setLogin(provider.id, provider.login);
  return poller.start();
}
