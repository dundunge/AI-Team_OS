// Tests for generateWithAccounts (overload -> switch account). Fake store and generate; no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateWithAccounts } from '../image-accounts.mjs'

const acct = (name, index) => ({ name, home: `/tmp/${name}`, priority: 0, index })
const ACCTS = [acct('a', 0), acct('b', 1), acct('c', 2)]
const memStore = (init) => {
  let s = init || { accounts: {}, sessions: {} }
  return {
    read: () => structuredClone(s),
    update(fn) { const out = fn(s); if (out?.state) s = out.state; return out?.ret },
    get state() { return s },
  }
}
const run = (over) => {
  const calls = []
  const generate = over.generate
  return generateWithAccounts({
    accounts: ACCTS, store: over.store, body: {}, model: 'm1', threshold: 90, retries: 2, cooldownMs: 600_000,
    sleep: async () => {}, readAuth: (a) => ({ who: a.name }), tried: over.tried || new Set(),
    generate: async (auth, body) => { calls.push(auth.who); return generate(auth, body) },
  }).then((r) => ({ r, calls }))
}

test('first account overloaded, second succeeds', async () => {
  const store = memStore()
  const { r, calls } = await run({ store, generate: async (au) => au.who === 'a' ? { ok: false, kind: 'overload', message: 'busy' } : { ok: true, b64: 'x', revised: 'rv' } })
  assert.equal(r.ok, true)
  assert.equal(r.account, 'b')
  assert.deepEqual(calls, ['a', 'a', 'b'])
  assert.ok(store.state.accounts.a.modelCooldown.m1 > Date.now())
  assert.ok(r.notes.some((n) => n.includes('a 过载，换号')))
})

test('all accounts overloaded fails and names each', async () => {
  const store = memStore()
  const { r } = await run({ store, generate: async () => ({ ok: false, kind: 'overload', message: 'busy' }) })
  assert.equal(r.ok, false)
  assert.match(r.message, /No account could make image/)
  for (const n of ['a', 'b', 'c']) assert.match(r.message, new RegExp(`${n}: `))
})

test('bad request fails at once without switching', async () => {
  const store = memStore()
  const { r, calls } = await run({ store, generate: async () => ({ ok: false, kind: 'bad', message: 'moderation' }) })
  assert.equal(r.ok, false)
  assert.equal(r.message, 'moderation')
  assert.equal(calls.length, 1)
})

test('quota switches account and adds it to tried', async () => {
  const store = memStore()
  const tried = new Set()
  const { r } = await run({ store, tried, generate: async (au) => au.who === 'a' ? { ok: false, kind: 'quota', message: 'limit' } : { ok: true, b64: 'x' } })
  assert.equal(r.ok, true)
  assert.equal(r.account, 'b')
  assert.ok(tried.has('a'))
  assert.ok(store.state.accounts.a.cooldownUntil > Date.now())
})

test('account in modelCooldown is not picked', async () => {
  const store = memStore({ accounts: { a: { modelCooldown: { m1: Date.now() + 600_000 } } }, sessions: {} })
  const { r, calls } = await run({ store, generate: async () => ({ ok: true, b64: 'x' }) })
  assert.equal(r.ok, true)
  assert.equal(r.account, 'b')
  assert.deepEqual(calls, ['b'])
})
