import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const tmp = (p = 'mr-') => mkdtempSync(join(tmpdir(), p));

// 本地假 OpenAI 服务：handler(req, body, res)
export async function fakeServer(handler) {
  const reqs = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const parsed = body ? JSON.parse(body) : null;
    reqs.push({ url: req.url, headers: req.headers, body: parsed });
    handler(req, parsed, res);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  return { base, reqs, close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }) };
}

export function sse(res, events, { delay = 0, end = true } = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  let i = 0;
  const next = () => {
    if (i >= events.length) { if (end) res.end(); return; }
    const e = events[i++];
    res.write(typeof e === 'string' ? e : `data: ${JSON.stringify(e)}\n\n`);
    delay ? setTimeout(next, delay) : next();
  };
  next();
}

// 生成假的可执行脚本：把 argv / stdin / cwd / env 记到 record 文件里，然后执行 body
export function fakeCli(dir, name, body) {
  const file = join(dir, name);
  const record = join(dir, name + '.record.json');
  writeFileSync(file, `#!${process.execPath}
const fs = require('fs');
let stdin = '';
try { stdin = fs.readFileSync(0, 'utf8'); } catch {}
const argv = process.argv.slice(2);
const pf = argv.indexOf('--prompt-file');
const spf = argv.indexOf('--system-prompt-file');
const af = argv.indexOf('--agent');
const ci = argv.findIndex(a => a.startsWith('model_instructions_file='));
let instructionsFile = null;
if (ci >= 0) { try { const p = JSON.parse(argv[ci].slice('model_instructions_file='.length)); instructionsFile = fs.readFileSync(p, 'utf8'); } catch {} }
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({
  argv, stdin, cwd: process.cwd(), env: process.env,
  promptFile: pf >= 0 ? fs.readFileSync(argv[pf + 1], 'utf8') : null,
  systemFile: spf >= 0 ? fs.readFileSync(argv[spf + 1], 'utf8') : null,
  agentFile: af >= 0 ? fs.readFileSync(argv[af + 1], 'utf8') : null,
  instructionsFile,
}));
${body}
`);
  chmodSync(file, 0o755);
  return { file, record };
}

export const member = (over = {}) => ({ id: 'm', name: '测试成员', maxChars: 300, timeoutSec: 5, enabled: true, ...over });
