// One image across several accounts: retry overload a little, then switch account (and cool that account/model down).
import { rankAccounts, markQuota, markAuth, markCapacity, clearErrorsOnSuccess } from './accounts.mjs'

const defaultSleep = (ms) => new Promise((ok) => setTimeout(ok, ms))

/**
 * Make one image. `tried` is shared across images of a job (auth/quota failures stay out for the whole job).
 * generate(auth, body) -> { ok, b64, revised } | { ok:false, kind, message, retryAfterMs }.
 * Returns { ok:true, b64, revised, account, notes } | { ok:false, message, notes, cancelled? }.
 */
export async function generateWithAccounts({
  accounts, store, body, model, threshold = 90, generate, readAuth = (a) => a.auth, retries = 2,
  cooldownMs = 10 * 60_000, sleep = defaultSleep, isCancelled = () => false, onProgress = () => {}, tried = new Set(),
}) {
  const notes = []
  const local = new Set() // overloaded on this image: do not pick again for it
  const why = new Map() // name -> last reason, to explain 'tried' accounts
  let lastErr = ''
  for (;;) {
    if (isCancelled()) return { ok: false, cancelled: true, message: 'cancelled', notes }
    const { usable, blocked } = rankAccounts(accounts, store.read(), { threshold, exclude: [...tried, ...local], model })
    const acct = usable[0]
    if (!acct) {
      const reasons = blocked.map((b) => `${b.account.name}: ${b.reason === 'tried' ? (why.get(b.account.name) || 'tried') : b.reason}`).join('; ') || 'no accounts'
      return { ok: false, message: `No account could make image (${reasons}). ${lastErr}`.trim(), notes }
    }
    const auth = readAuth(acct)
    if (!auth) { tried.add(acct.name); why.set(acct.name, 'no usable auth.json'); notes.push(`${acct.name}: no usable auth.json`); continue }
    let r
    for (let t = 1; t <= retries; t++) {
      onProgress(acct, t)
      r = await generate(auth, body)
      if (r.ok || r.kind !== 'overload') break
      if (t < retries) await sleep(6_000)
    }
    if (r.ok) {
      store.update((s) => { clearErrorsOnSuccess(s, acct.name) })
      return { ok: true, b64: r.b64, revised: r.revised, account: acct.name, notes }
    }
    if (r.kind === 'overload') {
      store.update((s) => { markCapacity(s, acct.name, model, Date.now() + cooldownMs, r.message) })
      local.add(acct.name)
      lastErr = `${acct.name}: ${r.message}`
      why.set(acct.name, `overload (${r.message})`)
      notes.push(`${acct.name} 过载，换号`)
    } else if (r.kind === 'auth' || r.kind === 'quota') {
      tried.add(acct.name)
      lastErr = `${acct.name}: ${r.message}`
      why.set(acct.name, `${r.kind} (${r.message})`)
      notes.push(lastErr)
      store.update((s) => {
        if (r.kind === 'auth') markAuth(s, acct.name, r.message)
        else markQuota(s, acct.name, Date.now() + (r.retryAfterMs || 60 * 60_000), r.message)
      })
    } else {
      // moderation / bad request: another account would not help
      return { ok: false, message: r.message, notes }
    }
  }
}
