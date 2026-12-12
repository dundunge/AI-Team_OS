/**
 * Direct image generation through the ChatGPT-login Responses endpoint (the one `codex exec` itself uses).
 * There is no image-only endpoint for ChatGPT logins (api.openai.com/v1/images needs an API key), so this
 * forces the `image_generation` tool: one request in, one PNG out, no agent loop, no shell, no file tools.
 * Only reads auth.json; never refreshes or rewrites tokens.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, extname, basename } from 'node:path'

export const RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses'
export const DEFAULT_MODEL = 'gpt-6.1-terra'
export const SIZES = ['auto', '1024x1024', '1024x1536', '1536x1024']
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }

export function readAuth(home) {
  let j
  try { j = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8')) } catch { return null }
  const t = j?.tokens
  if (!t?.access_token) return null
  return { token: t.access_token, accountId: t.account_id || '' }
}

export function buildBody({ prompt, size, model, quality, background, imagePaths = [] }) {
  const content = [{ type: 'input_text', text: prompt }]
  for (const p of imagePaths) {
    const mime = MIME[extname(p).toLowerCase()] || 'image/png'
    content.push({ type: 'input_image', image_url: `data:${mime};base64,${readFileSync(p).toString('base64')}` })
  }
  const tool = { type: 'image_generation', output_format: 'png' }
  if (size && size !== 'auto') tool.size = size
  if (quality) tool.quality = quality
  if (background) tool.background = background
  return {
    model: model || DEFAULT_MODEL,
    instructions: 'Call the image_generation tool exactly once. Use the user text as the prompt unchanged, and attached images as references. Do not answer in text.',
    input: [{ type: 'message', role: 'user', content }],
    tools: [tool],
    tool_choice: { type: 'image_generation' },
    stream: true,
    store: false,
  }
}

/** Feed SSE text; returns {b64, revised, error}. Exported for tests. */
export function parseSse(text) {
  let b64 = '', revised = '', error = null
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue
    let d
    try { d = JSON.parse(line.slice(5)) } catch { continue }
    const it = d.item
    if (it?.type === 'image_generation_call' && it.result) { b64 = it.result; revised = it.revised_prompt || '' }
    if (d.type === 'error' || d.type === 'response.failed') {
      const e = d.error || d.response?.error || {}
      error = { code: e.code || e.type || 'error', message: String(e.message || 'failed').slice(0, 300) }
    }
  }
  return { b64, revised, error }
}

/** One image. Returns {ok, b64, revised} or {ok:false, kind:'auth'|'quota'|'overload'|'bad'|'other', message, retryAfterMs}. */
export async function generateOne(auth, body, { fetchImpl = fetch, url = RESPONSES_URL, timeoutMs = 600_000 } = {}) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, {
      method: 'POST', signal: ctl.signal, body: JSON.stringify(body),
      headers: {
        Authorization: `Bearer ${auth.token}`, ...(auth.accountId ? { 'chatgpt-account-id': auth.accountId } : {}),
        'Content-Type': 'application/json', Accept: 'text/event-stream', originator: 'codex_cli_rs', 'User-Agent': 'codex_cli_rs/0.166',
      },
    })
    if (res.status === 401 || res.status === 403) return { ok: false, kind: 'auth', message: `HTTP ${res.status} (token expired or revoked; open codex with that account once to refresh)` }
    if (res.status === 429) return { ok: false, kind: 'quota', message: 'HTTP 429 (usage limit)', retryAfterMs: Number(res.headers.get('retry-after') || 0) * 1000 }
    if (!res.ok) return { ok: false, kind: res.status >= 500 ? 'overload' : 'bad', message: `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}` }
    const r = parseSse(await res.text())
    if (r.b64) return { ok: true, b64: r.b64, revised: r.revised }
    if (r.error) {
      const c = r.error.code
      const kind = /overload|unavailable|capacity/.test(c) ? 'overload' : /usage|quota|rate/.test(c) ? 'quota' : /moderation|safety|policy|content/.test(c) ? 'bad' : 'other'
      return { ok: false, kind, message: `${c}: ${r.error.message}` }
    }
    return { ok: false, kind: 'other', message: 'response had no image' }
  } catch (err) {
    return { ok: false, kind: 'overload', message: err?.name === 'AbortError' ? 'timeout' : `request failed: ${err?.message || err}` }
  } finally { clearTimeout(timer) }
}

export function savePng(dir, base, index, b64) {
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `${base}_${String(index).padStart(2, '0')}.png`)
  writeFileSync(path, Buffer.from(b64, 'base64'))
  return path
}

export const safeBase = (s) => (basename(String(s || 'image')).replace(/\.png$/i, '').replace(/[^\w.\-一-龥]+/g, '_').slice(0, 60) || 'image')
