// 桥的代理设置：codex、codex-image、grok、gemini 几个模式开头都调一次 applyProxyDefaults()。
// 它只改本进程的环境变量；任务进程和各家 CLI 都是从这里继承环境的，所以一起生效。
//   AI_BRIDGE_PROXY=http://host:port  指定代理（优先级最高）
//   AI_BRIDGE_PROXY=off               直连：清掉继承来的代理变量
//   都没写                             沿用已有的 HTTPS_PROXY / HTTP_PROXY；没有就什么都不注入（直连）
// 有代理时补 NODE_USE_ENV_PROXY=1，让 Node 自己的 fetch 也走代理（它默认不看 HTTPS_PROXY）；
// 这个变量 Node 只在启动时读，所以对本进程无效，对之后拉起的任务进程有效。
export const DEFAULT_NO_PROXY = 'localhost,127.0.0.1,::1,.local'
const URL_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']

/** @returns {string} 生效的代理地址，直连时是 '' */
export function applyProxyDefaults(env = process.env) {
  const want = (env.AI_BRIDGE_PROXY || '').trim()
  if (want.toLowerCase() === 'off') {
    for (const k of [...URL_KEYS, 'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY']) delete env[k]
    return ''
  }
  const inherited = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy
  const url = want || inherited
  if (!url) return '' // 没有任何代理配置：不注入，环境原样不动
  // 显式指定时四个变量都改成它；否则只补缺的，已有的不动
  for (const k of URL_KEYS) if (want || !env[k]) env[k] = url
  const noProxy = env.NO_PROXY || env.no_proxy || DEFAULT_NO_PROXY
  env.NO_PROXY = noProxy
  env.no_proxy = noProxy
  if (!env.NODE_USE_ENV_PROXY) env.NODE_USE_ENV_PROXY = '1'
  return url
}
