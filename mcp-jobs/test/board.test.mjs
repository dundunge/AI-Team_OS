/**
 * 任务看板（board/server.mjs）、共用的任务扫描（job-roots.mjs）和步骤解析（job-steps.mjs）的离线测试。
 *   node --test mcp-jobs/test/board.test.mjs
 * 全在临时目录里造假任务，不碰真实任务目录。
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer, request } from 'node:http'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { handler, configure } from '../board/server.mjs'
import { listJobIds, projectOf } from '../job-roots.mjs'
import { steps } from '../job-steps.mjs'

const tmp = mkdtempSync(join(tmpdir(), 'board-test-'))
const root = join(tmp, '项目甲', 'tmp', 'ai-jobs')
const now = new Date().toISOString()
let base
let srv

function job(id, { args = {}, state = 'done', log, result, error } = {}) {
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'job.json'), JSON.stringify({ id, args }))
  writeFileSync(join(dir, 'status.json'), JSON.stringify({ id, bridge: id.split('-')[0], state, title: '', createdAt: now, startedAt: now, endedAt: state === 'running' ? undefined : now, progress: { lastActivityAt: now, note: 'image 1/2' }, error }))
  if (log !== undefined) writeFileSync(join(dir, 'stdout.log'), log)
  if (result) writeFileSync(join(dir, 'result.json'), JSON.stringify({ text: result, isError: state !== 'done' }))
  return dir
}
const L = (o) => `${JSON.stringify(o)}\n`

const img = join(tmp, 'out', 'pic_01.png')
let codexDir
before(async () => {
  mkdirSync(join(tmp, 'out'), { recursive: true })
  writeFileSync(img, Buffer.from('89504e470d0a1a0a', 'hex'))
  codexDir = job('codex-20261120-070000-aaaaaa', {
    state: 'running', args: { task: 'FIX9 修好超时', model: 'gpt-x', sandbox: 'read-only' },
    log: L({ type: 'item.completed', item: { type: 'agent_message', text: '先看代码' } })
      + L({ type: 'item.started', item: { type: 'command_execution', command: '/bin/zsh -lc "rg -n timeout"' } })
      + '{"type":"item.completed","item":{"type":"agent_mes', // 半行：还没写完
  })
  job('vertex-20261120-070100-bbbbbb', { args: { kind: 'image', prompt: '一只猫', acc: { account: 'someone@example.com' } }, result: `## Generated images (1)\n${img}\n` })
  job('gemimg-20261120-070200-cccccc', {
    args: { task: '石头地砖' },
    log: L({ event: 'init', init: { model: 'gemini-4-carbon-low' } })
      + L({ event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: { Path: '/a/b.md' } } } })
      + L({ event: 'step_update', step_update: { step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: '正在' } })
      + L({ event: 'step_update', step_update: { step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: '生成图片' } })
      + L({ event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: '\n' } })
      + L({ event: 'result', result: { status: 'SUCCESS', duration_seconds: 48.2, num_turns: 1 } }),
    result: '完成',
  })
  job('colab-20261120-070300-dddddd', { args: { action: 'trellis_status', batch: 'b1' }, log: '[07:03] 排队 2｜在跑 1\n\n[07:04] 排队 0｜在跑 0\n', result: 'ok' })
  job('dsh-20261120-070400-eeeeee', { state: 'failed', args: { task: '审计' }, error: 'boom', log: '' })
  mkdirSync(join(root, '_slots'), { recursive: true })
  mkdirSync(join(root, 'codex-notajob'), { recursive: true })
  configure({ roots: [root], discover: false })
  srv = createServer(handler)
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${srv.address().port}`
})
after(() => { srv?.close(); rmSync(tmp, { recursive: true, force: true }) })

const get = async (path, headers = {}) => { const r = await fetch(base + path, { headers }); return { status: r.status, headers: r.headers, json: r.headers.get('content-type')?.includes('json') ? await r.json() : null, body: r } }
const q = (o) => new URLSearchParams(o).toString()

test('job-roots：只认合规的任务目录名；<项目>/tmp/ai-jobs 显示成项目名', () => {
  assert.deepEqual(listJobIds(root).sort(), ['codex-20261120-070000-aaaaaa', 'colab-20261120-070300-dddddd', 'dsh-20261120-070400-eeeeee', 'gemimg-20261120-070200-cccccc', 'vertex-20261120-070100-bbbbbb'])
  assert.equal(projectOf(root), '项目甲')
  assert.equal(projectOf('/x/hongguo/work/ai-jobs'), 'hongguo')
})

test('列表：所有桥都在，包括以前菜单栏漏掉的 vertex；按开始时间倒序', async () => {
  const { json } = await get('/api/jobs')
  const by = Object.fromEntries(json.jobs.map((j) => [j.bridge, j]))
  assert.deepEqual(Object.keys(by).sort(), ['codex', 'colab', 'dsh', 'gemimg', 'vertex'])
  assert.equal(by.vertex.who, 'Vertex 生图')
  assert.equal(by.codex.ticket, 'FIX9')
  assert.equal(by.colab.title, 'batch=b1')
  assert.equal(by.dsh.error, 'boom')
})

test('列表没变时回 304', async () => {
  const a = await get('/api/jobs')
  const b = await get('/api/jobs', { 'if-none-match': a.headers.get('etag') })
  assert.equal(b.status, 304)
})

test('单个任务：步骤按字节偏移增量取，半行留到下次', async () => {
  const id = 'codex-20261120-070000-aaaaaa'
  const a = (await get(`/api/job?${q({ root, id, from: 0 })}`)).json
  assert.deepEqual(a.steps, [{ kind: 'say', text: '先看代码' }, { kind: 'tool', text: 'rg -n timeout' }])
  assert.equal(a.prompt, 'FIX9 修好超时')
  assert.ok(a.params.some(([k, v]) => k === 'sandbox' && v === 'read-only'))
  assert.equal(a.final, undefined, '在跑的任务不给结果')
  appendFileSync(join(codexDir, 'stdout.log'), 'sage","text":"改好了"}}\n')
  const b = (await get(`/api/job?${q({ root, id, from: a.offset })}`)).json
  assert.deepEqual(b.steps, [{ kind: 'say', text: '改好了' }])
  const c = (await get(`/api/job?${q({ root, id, from: b.offset })}`)).json
  assert.deepEqual(c.steps, [])
})

test('agy 流出来的小段拼成一句；colab 纯文本一行一步', async () => {
  const g = (await get(`/api/job?${q({ root, id: 'gemimg-20261120-070200-cccccc', from: 0 })}`)).json
  assert.deepEqual(g.steps.map((s) => [s.kind, s.text]), [['turn', '开始（gemini-4-carbon-low）'], ['tool', 'read_file /a/b.md'], ['say', '正在生成图片\n'], ['end', '结束：SUCCESS，48 秒，1 轮']])
  const c = (await get(`/api/job?${q({ root, id: 'colab-20261120-070300-dddddd', from: 0 })}`)).json
  assert.deepEqual(c.steps, [{ kind: 'log', text: '[07:03] 排队 2｜在跑 1' }, { kind: 'log', text: '[07:04] 排队 0｜在跑 0' }])
})

test('没有逐步日志的桥（vertex）：给结果和媒体；账号对象不外露', async () => {
  const v = (await get(`/api/job?${q({ root, id: 'vertex-20261120-070100-bbbbbb', from: 0 })}`)).json
  assert.equal(v.hasLog, false)
  assert.deepEqual(v.media, [{ path: img, kind: 'image' }])
  assert.ok(!JSON.stringify(v).includes('someone@example.com'))
})

test('失败的任务带错误输出末尾', async () => {
  const d = (await get(`/api/job?${q({ root, id: 'dsh-20261120-070400-eeeeee', from: 0 })}`)).json
  assert.equal(d.job.state, 'failed')
  assert.equal(typeof d.logTail, 'string')
})

test('文件：只给结果里点名的媒体；别的文件、不认识的目录、坏任务名一律 404', async () => {
  const id = 'vertex-20261120-070100-bbbbbb'
  const ok = await get(`/file?${q({ root, id, path: img })}`)
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('content-type'), 'image/png')
  assert.equal((await get(`/file?${q({ root, id, path: join(root, id, 'job.json') })}`)).status, 404)
  assert.equal((await get(`/file?${q({ root: tmp, id, path: img })}`)).status, 404)
  assert.equal((await get(`/file?${q({ root, id: '../x', path: img })}`)).status, 404)
  assert.equal((await get(`/api/job?${q({ root, id: 'codex-notajob' })}`)).status, 404)
  const part = await get(`/file?${q({ root, id, path: img })}`, { range: 'bytes=2-' })
  assert.equal(part.status, 206)
  assert.equal(Buffer.from(await part.body.arrayBuffer()).length, 6)
})

test('只认本机 Host；在访达打开要带自定义头', async () => {
  const status = await new Promise((resolve) => {
    const u = new URL(base)
    request({ host: u.hostname, port: u.port, path: '/api/jobs', headers: { host: 'evil.example' } }, (r) => { r.resume(); resolve(r.statusCode) }).end()
  })
  assert.equal(status, 403)
  const r = await fetch(`${base}/api/reveal?${q({ root, id: 'vertex-20261120-070100-bbbbbb' })}`, { method: 'POST' })
  assert.equal(r.status, 403)
})

test('job-steps：老格式解析不变（codex / claude / dsh），agy 小段带 part', () => {
  assert.deepEqual(steps('codex', JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: 2 } })), [{ kind: 'fail', text: '退出码 2' }])
  assert.deepEqual(steps('claude', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', name: 'Read', input: { file_path: '/a' } }] } })), [{ kind: 'say', text: 'hi' }, { kind: 'tool', text: 'Read /a' }])
  assert.deepEqual(steps('dsh', JSON.stringify({ type: 'status', phase: 'turn_start', turn: 3 })), [{ kind: 'turn', text: '第 3 轮开始' }])
  assert.deepEqual(steps('gemini', JSON.stringify({ event: 'step_update', step_update: { step_index: 7, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'x' } })), [{ kind: 'say', text: 'x', part: 'agy-7' }])
  assert.deepEqual(steps('codex', 'not json'), [])
})

test('watch.mjs：用共用解析后照常逐步打印，agy 的小段不逐段刷屏', () => {
  const watch = fileURLToPath(new URL('../watch.mjs', import.meta.url))
  let out = ''
  try { out = execFileSync(process.execPath, [watch, '--jobs-dir', root, '--all', '--from-start'], { timeout: 2500, encoding: 'utf8' }) } catch (e) { out = String(e.stdout || '') }
  assert.match(out, /⚙ rg -n timeout/)
  assert.match(out, /💬 改好了/)
  assert.match(out, /⚙ read_file \/a\/b\.md/)
  assert.match(out, /· \[07:03\] 排队 2｜在跑 1/)
  assert.doesNotMatch(out, /正在/)
})
