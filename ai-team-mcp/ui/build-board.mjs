#!/usr/bin/env node
/**
 * Build `ai-team-mcp/board-app.html`: HTML shell + inlined board.css + mcp-ext-apps-sdk.js + board.js.
 * Zero dependencies and zero external resources (Antigravity MCP Apps run under CSP `default-src 'none'`).
 *
 *   node ai-team-mcp/ui/build-board.mjs [--out <path>]
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const HERE = dirname(fileURLToPath(import.meta.url))
const outIdx = process.argv.indexOf('--out')
const OUT = outIdx > 0 && process.argv[outIdx + 1] ? resolve(process.argv[outIdx + 1]) : join(HERE, '..', 'board-app.html')

const read = (name) => readFileSync(join(HERE, name), 'utf8')
const css = read('board.css')
const sdk = read('mcp-ext-apps-sdk.js')
const app = read('board.js')

function fail(msg) {
  console.error(`build-board: ${msg}`)
  process.exit(1)
}

// Syntax check both scripts before inlining.
for (const [name, code] of [['mcp-ext-apps-sdk.js', sdk], ['board.js', app]]) {
  try { new vm.Script(code, { filename: name }) } catch (e) { fail(`${name}: ${e.message}`) }
}
if (!/window\.__MCP_EXT_APPS__\s*=/.test(sdk)) fail('mcp-ext-apps-sdk.js does not expose window.__MCP_EXT_APPS__')

// Inline safety: a literal `</script` or `</style` would end the element early.
const inlineJs = (code) => code.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--')
if (/<\/style/i.test(css)) fail('board.css contains "</style"')

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>AI Team 协同看板</title>
<style>
${css}
</style>
</head>
<body>
<div id="app"></div>
<script>
${inlineJs(sdk)}
</script>
<script>
${inlineJs(app)}
</script>
</body>
</html>
`

// No external resources allowed.
const external = /<(?:script|link|img|iframe)\b[^>]*\b(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i.exec(html)
  || /@import\s+(?:url\()?["']?(?:https?:)?\/\//i.exec(css)
  || /url\(\s*["']?(?:https?:)?\/\//i.exec(css)
if (external) fail(`external resource found: ${external[0].slice(0, 120)}`)

writeFileSync(OUT, html)
console.log(`build-board: wrote ${OUT} (${(html.length / 1024).toFixed(0)} KB; sdk ${(sdk.length / 1024).toFixed(0)} KB, board.js ${(app.length / 1024).toFixed(0)} KB, css ${(css.length / 1024).toFixed(0)} KB)`)
