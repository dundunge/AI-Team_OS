import test from 'node:test'
import assert from 'node:assert/strict'
import { applyProxyDefaults, DEFAULT_NO_PROXY } from '../proxy.mjs'

test('什么都没写：不注入任何代理，环境原样不动', () => {
  const env = { PATH: '/usr/bin' }
  assert.equal(applyProxyDefaults(env), '')
  assert.deepEqual(env, { PATH: '/usr/bin' })
})

test('已有 http_proxy（小写）：沿用它，补齐其余变量和 Node fetch 开关', () => {
  const env = { http_proxy: 'http://proxy.test:8080' }
  assert.equal(applyProxyDefaults(env), 'http://proxy.test:8080')
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) assert.equal(env[k], 'http://proxy.test:8080')
  assert.equal(env.NO_PROXY, DEFAULT_NO_PROXY)
  assert.equal(env.no_proxy, DEFAULT_NO_PROXY)
  assert.equal(env.NODE_USE_ENV_PROXY, '1')
})

test('已有 HTTPS_PROXY：沿用它，只补缺的', () => {
  const env = { HTTPS_PROXY: 'http://10.0.0.1:1', NO_PROXY: 'a.b' }
  assert.equal(applyProxyDefaults(env), 'http://10.0.0.1:1')
  assert.equal(env.HTTPS_PROXY, 'http://10.0.0.1:1')
  assert.equal(env.HTTP_PROXY, 'http://10.0.0.1:1')
  assert.equal(env.no_proxy, 'a.b')
})

test('AI_BRIDGE_PROXY 指定地址：盖过继承来的', () => {
  const env = { AI_BRIDGE_PROXY: 'http://1.2.3.4:5', HTTPS_PROXY: 'http://old:1', http_proxy: 'http://old:1' }
  assert.equal(applyProxyDefaults(env), 'http://1.2.3.4:5')
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) assert.equal(env[k], 'http://1.2.3.4:5')
})

test('AI_BRIDGE_PROXY=off：直连，清掉代理变量', () => {
  const env = { AI_BRIDGE_PROXY: 'off', HTTPS_PROXY: 'x', http_proxy: 'x', ALL_PROXY: 'x', NODE_USE_ENV_PROXY: '1', NO_PROXY: 'keep' }
  assert.equal(applyProxyDefaults(env), '')
  for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'ALL_PROXY', 'NODE_USE_ENV_PROXY']) assert.equal(env[k], undefined)
})
