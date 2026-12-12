/**
 * Relay image requests: an OpenAI-compatible relay's standard image endpoints, model gpt-image-*.
 * With reference images: POST <url>/images/edits (multipart, one `image[]` field per image).
 * Without: POST <url>/images/generations (JSON). One request makes all n images.
 * The key is only read from a file and never put into any returned text (scrubKey + accounts.mjs scrub).
 */
import { readFileSync } from 'node:fs'
import { extname, basename } from 'node:path'
import { scrub } from './accounts.mjs'

export const RELAY_MODEL = 'gpt-image-2'
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }

/**
 * Config from env. URL and key file have no defaults: both must be set explicitly
 * (CODEXIMG_RELAY_URL, CODEXIMG_RELAY_KEY_FILE), so nothing is ever sent to a third party by default.
 */
export function relayConfig(env = process.env) {
  return {
    url: (env.CODEXIMG_RELAY_URL || '').trim().replace(/\/+$/, ''),
    keyFile: (env.CODEXIMG_RELAY_KEY_FILE || '').trim(),
    model: env.CODEXIMG_RELAY_MODEL || RELAY_MODEL,
  }
}

export function readKey(file) {
  try { return readFileSync(file, 'utf8').trim() || null } catch { return null }
}

/** Caller's model only when it is a gpt-image-* model; otherwise the relay default. */
export const pickModel = (asked, fallback) => (typeof asked === 'string' && /^gpt-image-/.test(asked) ? asked : fallback)

/** Removes the literal key and anything token-shaped. */
export function scrubKey(text, key) {
  let t = String(text ?? '')
  if (key) {
    t = t.split(key).join('[token]')
    const body = key.replace(/^[a-z]{2,4}-/i, '')   // the part after "sk-", in case a server echoes it alone
    if (body.length >= 16 && body !== key) t = t.split(body).join('[token]')
  }
  return scrub(t)
}

/** Builds { url, init } for one request; exported for tests. */
export function buildRequest({ prompt, n = 1, size, quality, background, imagePaths = [] }, { url, model, key }) {
  const headers = { Authorization: `Bearer ${key}` }
  if (imagePaths.length) {
    const form = new FormData()
    form.append('model', model)
    form.append('prompt', prompt)
    for (const p of imagePaths) {
      const type = MIME[extname(p).toLowerCase()] || 'image/png'
      form.append('image[]', new Blob([readFileSync(p)], { type }), basename(p))
    }
    form.append('n', String(n))
    if (size) form.append('size', size)
    if (quality) form.append('quality', quality)
    if (background) form.append('background', background)
    return { url: `${url}/images/edits`, init: { method: 'POST', headers, body: form } }
  }
  const body = { model, prompt, n }
  if (size) body.size = size
  if (quality) body.quality = quality
  if (background) body.background = background
  return { url: `${url}/images/generations`, init: { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) } }
}

/** HTTP status -> kind, same buckets as imagegen.mjs generateOne. */
export function classify(status, text = '') {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'quota'
  if (status === 400 || status === 404) return 'bad'
  if (status >= 500 || /No available compatible accounts/i.test(text)) return 'overload'
  return 'bad'
}

/**
 * All n images in one request. Returns {ok:true, b64s:[...], usage} or
 * {ok:false, kind:'auth'|'quota'|'overload'|'bad'|'other', message}. Messages are scrubbed.
 */
export async function generateRelay(args, { url, model, key }, { fetchImpl = fetch, timeoutMs = 600_000, signal } = {}) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  const onAbort = () => ctl.abort()
  signal?.addEventListener('abort', onAbort)
  try {
    const req = buildRequest(args, { url, model, key })
    const res = await fetchImpl(req.url, { ...req.init, signal: ctl.signal })
    const text = await res.text()
    if (!res.ok) return { ok: false, kind: classify(res.status, text), message: scrubKey(`HTTP ${res.status}: ${text.slice(0, 300)}`, key) }
    let j
    try { j = JSON.parse(text) } catch { return { ok: false, kind: 'other', message: scrubKey(`not JSON: ${text.slice(0, 200)}`, key) } }
    const b64s = (Array.isArray(j?.data) ? j.data : []).map((d) => d?.b64_json).filter(Boolean)
    if (b64s.length) return { ok: true, b64s, usage: j.usage || null }
    const em = String(j?.error?.message || 'response had no image')
    return { ok: false, kind: /No available compatible accounts/i.test(em) ? 'overload' : 'other', message: scrubKey(em.slice(0, 300), key) }
  } catch (err) {
    return { ok: false, kind: 'overload', message: err?.name === 'AbortError' ? 'timeout' : scrubKey(`request failed: ${err?.message || err}`, key) }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}
