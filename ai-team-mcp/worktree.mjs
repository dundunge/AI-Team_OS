/**
 * Workspace snapshot, git worktree isolation, changedFiles extraction,
 * and cross-vendor lineage guard for ai-team-mcp.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { readJson, writeJsonAtomic } from '../mcp-jobs/jobs.mjs'

export const SEAT_FAMILY = {
  claude: 'claude',
  codex: 'gpt',
  astra: 'gpt',
  grok: 'grok',
  dsh: 'deepseek',
}

export const PREFIX_FAMILY = {
  claude: 'claude',
  codex: 'gpt',
  grok: 'grok',
  dsh: 'deepseek',
  gemini: 'gemini',
  gemaudit: 'gemini',
}

const SKIP_WALK_DIRS = new Set(['.git', 'node_modules', 'tmp', '.next', 'dist', 'build', '.turbo'])

function runGit(cwd, args, timeout = 15_000) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  })
}

export function resolveGitRepo(cwd) {
  try {
    const top = runGit(cwd, ['rev-parse', '--show-toplevel']).trim()
    if (!top) return null
    const head = runGit(top, ['rev-parse', '--verify', 'HEAD']).trim()
    if (!head) return null
    const rel = relative(top, resolve(cwd))
    return { repoRoot: top, head, subPath: rel && !rel.startsWith('..') ? rel : '' }
  } catch {
    return null
  }
}

function parsePorcelainZ(raw, jobsRoot, repoRoot) {
  const map = new Map()
  const parts = String(raw || '').split('\0')
  const relJobs = jobsRoot ? relative(repoRoot, jobsRoot) : ''
  const ignorePrefix = relJobs && !relJobs.startsWith('..') ? `${relJobs}/` : ''

  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]
    if (!entry || entry.length < 4) continue
    const xy = entry.slice(0, 2)
    let filePath = entry.slice(3)
    if (xy[0] === 'R' || xy[0] === 'C') {
      // In porcelain v1 -z, rename/copy is "XY new\0old\0"
      i += 1
    }
    if (!filePath) continue
    if (ignorePrefix && (filePath === relJobs || filePath.startsWith(ignorePrefix))) continue
    if (filePath === 'tmp/ai-jobs' || filePath.startsWith('tmp/ai-jobs/')) continue
    const full = join(repoRoot, filePath)
    let sig = `${xy}:gone`
    try {
      const st = statSync(full)
      sig = `${xy}:${st.size}:${Math.round(st.mtimeMs)}`
    } catch {}
    map.set(filePath, { xy, sig })
  }
  return map
}

function walkFlatSnapshot(root, jobsRoot, limit = 3000) {
  const map = new Map()
  const walk = (dir) => {
    if (map.size >= limit) return
    let names
    try { names = readdirSync(dir) } catch { return }
    for (const n of names) {
      if (map.size >= limit) return
      if (SKIP_WALK_DIRS.has(n)) continue
      const full = join(dir, n)
      if (jobsRoot && (full === jobsRoot || full.startsWith(`${jobsRoot}/`))) continue
      let st
      try { st = statSync(full) } catch { continue }
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) {
        const rel = relative(root, full)
        map.set(rel, { xy: 'M ', sig: `F:${st.size}:${Math.round(st.mtimeMs)}` })
      }
    }
  }
  walk(root)
  return map
}

export function captureWorkspaceSnapshot(cwd, jobsRoot) {
  const repo = resolveGitRepo(cwd)
  if (repo) {
    try {
      const raw = runGit(repo.repoRoot, ['status', '--porcelain=v1', '-uall', '-z'])
      return { kind: 'git', root: repo.repoRoot, entries: parsePorcelainZ(raw, jobsRoot, repo.repoRoot) }
    } catch {}
  }
  return { kind: 'fs', root: resolve(cwd), entries: walkFlatSnapshot(resolve(cwd), jobsRoot) }
}

function classifyXy(xy) {
  if (xy === '??' || xy.includes('A')) return 'added'
  if (xy.includes('D')) return 'deleted'
  if (xy.includes('R')) return 'renamed'
  return 'modified'
}

export function diffWorkspaceSnapshots(before, after, toolReported = [], baseRoot = '') {
  const changed = new Map()
  if (before && after && before.root === after.root) {
    for (const [path, cur] of after.entries.entries()) {
      const prev = before.entries.get(path)
      if (!prev) changed.set(path, classifyXy(cur.xy))
      else if (prev.sig !== cur.sig) changed.set(path, classifyXy(cur.xy))
    }
    for (const [path] of before.entries.entries()) {
      if (!after.entries.has(path)) {
        const full = join(after.root, path)
        if (!existsSync(full)) changed.set(path, 'deleted')
      }
    }
  }
  const rootForRel = after?.root || before?.root || baseRoot
  for (const rawPath of toolReported) {
    if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.startsWith('(')) continue
    const rel = rootForRel && rawPath.startsWith('/') ? relative(rootForRel, rawPath) : rawPath
    const clean = rel && !rel.startsWith('..') ? rel : rawPath
    if (clean === 'tmp/ai-jobs' || clean.startsWith('tmp/ai-jobs/')) continue
    if (!changed.has(clean)) changed.set(clean, existsSync(rawPath) ? 'modified' : 'changed')
  }
  return [...changed.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, status]) => ({ path, status }))
}

export function createIsolatedWorktree({ cwd, jobId, jobsRoot }) {
  const repo = resolveGitRepo(cwd)
  if (!repo) {
    throw new Error(`mode "worktree" requires a git repository with at least one commit: ${cwd}`)
  }
  const wtBase = join(jobsRoot, '_worktrees')
  mkdirSync(wtBase, { recursive: true })
  const wtRoot = join(wtBase, jobId)
  if (existsSync(wtRoot)) rmSync(wtRoot, { recursive: true, force: true })
  runGit(repo.repoRoot, ['worktree', 'add', '--detach', wtRoot, repo.head], 30_000)
  const effectiveCwd = repo.subPath ? join(wtRoot, repo.subPath) : wtRoot
  return {
    repoRoot: repo.repoRoot,
    baseHead: repo.head,
    worktreeRoot: wtRoot,
    effectiveCwd,
  }
}

export function finalizeIsolatedWorktree(wt, jobDir, toolReported = []) {
  const raw = runGit(wt.worktreeRoot, ['status', '--porcelain=v1', '-uall', '-z'])
  const entries = parsePorcelainZ(raw, '', wt.worktreeRoot)
  const changedFiles = diffWorkspaceSnapshots(
    { kind: 'git', root: wt.worktreeRoot, entries: new Map() },
    { kind: 'git', root: wt.worktreeRoot, entries },
    toolReported,
    wt.worktreeRoot,
  )
  if (!changedFiles.length) {
    removeIsolatedWorktree(wt.repoRoot, wt.worktreeRoot)
    return { changedFiles: [], worktreeKept: false, worktreeRoot: null, effectiveCwd: null, patchPath: null }
  }
  let patchPath = null
  try {
    const diff = runGit(wt.worktreeRoot, ['diff', '--binary', wt.baseHead], 30_000)
    if (diff.trim()) {
      patchPath = join(jobDir, 'changes.patch')
      writeFileSync(patchPath, diff)
    }
  } catch {}
  return {
    changedFiles,
    worktreeKept: true,
    worktreeRoot: wt.worktreeRoot,
    effectiveCwd: wt.effectiveCwd,
    patchPath,
  }
}

export function removeIsolatedWorktree(repoRoot, wtRoot) {
  if (!wtRoot) return
  try {
    if (repoRoot && existsSync(repoRoot)) {
      runGit(repoRoot, ['worktree', 'remove', '--force', wtRoot], 15_000)
      return
    }
  } catch {}
  try { rmSync(wtRoot, { recursive: true, force: true }) } catch {}
  try { if (repoRoot && existsSync(repoRoot)) runGit(repoRoot, ['worktree', 'prune'], 10_000) } catch {}
}

/**
 * Normalize audit target job IDs (`auditOfJobId` string or `auditOfJobIds` string[]).
 */
export function normalizeAuditTargets(raw) {
  const list = []
  if (typeof raw?.auditOfJobId === 'string' && raw.auditOfJobId.trim()) {
    list.push(raw.auditOfJobId.trim())
  }
  if (Array.isArray(raw?.auditOfJobIds)) {
    for (const id of raw.auditOfJobIds) {
      if (typeof id === 'string' && id.trim()) list.push(id.trim())
    }
  }
  return [...new Set(list)]
}

/**
 * Read author families of a prior job from <jobsRoot>/<id>/lineage.json, falling back to job prefix.
 */
export function resolveJobFamilies(jobsRoot, jobId) {
  const dir = join(jobsRoot, jobId)
  const lineage = readJson(join(dir, 'lineage.json'))
  if (lineage && Array.isArray(lineage.families) && lineage.families.length) {
    return { exists: true, families: lineage.families, seat: lineage.seat || null, complete: lineage.complete !== false }
  }
  if (lineage && typeof lineage.authorFamily === 'string') {
    return { exists: true, families: [lineage.authorFamily], seat: lineage.seat || null, complete: true }
  }
  const st = readJson(join(dir, 'status.json'))
  const prefix = String(jobId).split('-')[0]
  const inferred = PREFIX_FAMILY[prefix] || 'unknown'
  return { exists: Boolean(st), families: [inferred], seat: prefix, complete: Boolean(st) }
}

function recommendedReviewersFor(families) {
  if (families.includes('gpt') || families.includes('unknown')) {
    return 'seat: "grok" (grok-4.7 xhigh) or seat: "claude" (mode: "read-only")'
  }
  if (families.includes('claude')) {
    return 'seat: "codex" (mode: "read-only" -> gpt-6.3-astra high, max for hard problems), seat: "grok" (grok-4.7 xhigh), or seat: "astra" (for milestone gates)'
  }
  if (families.includes('deepseek')) {
    return 'seat: "codex" (mode: "read-only" -> gpt-6.3-astra high, max for hard problems) or seat: "grok" (grok-4.7 xhigh)'
  }
  return 'a heterogeneous reviewer seat ("grok", "codex", or "claude")'
}

/**
 * Enforce heterogeneous cross-audit contract before spawning any CLI.
 * Returns an error string if violated, or null if allowed.
 */
export function checkCrossAuditGuard({ seat, mode, auditTargets, jobsRoot }) {
  if (!auditTargets.length) return null
  if (mode !== 'read-only') {
    return `audit tasks referencing auditOfJobId (${auditTargets.join(', ')}) must run in mode: "read-only" (got "${mode}").`
  }
  if (seat === 'dsh') {
    return 'seat "dsh" (deepseek-v4.1-flash) cannot be used as a code review/audit judge; use "codex", "grok", "claude", or "astra".'
  }
  const reviewerFamily = SEAT_FAMILY[seat]
  for (const targetId of auditTargets) {
    if (!/^[a-z]+-\d{8}-\d{6}-[0-9a-f]{6}$/.test(targetId)) {
      return `invalid auditOfJobId format: "${targetId}". Expected <prefix>-YYYYMMDD-HHMMSS-<hex6>.`
    }
    const info = resolveJobFamilies(jobsRoot, targetId)
    if (!info.exists) {
      return `auditOfJobId "${targetId}" was not found in ${jobsRoot}. Pass a valid completed writer job_id.`
    }
    if (info.families.includes(reviewerFamily)) {
      return `Same-family self-audit blocked: seat "${seat}" (family "${reviewerFamily}") cannot audit job "${targetId}" authored by family [${info.families.join(', ')}]. Use ${recommendedReviewersFor(info.families)} instead.`
    }
    if (reviewerFamily === 'gpt' && info.families.includes('unknown')) {
      return `Ambiguous-lineage audit blocked: job "${targetId}" has "unknown" lineage (may include GPT fallback), so GPT seat "${seat}" cannot audit it. Use seat: "grok" (grok-4.7 xhigh) or seat: "claude" (mode: "read-only").`
    }
  }
  return null
}

export function writeJobLineage(jobDir, data) {
  const path = join(jobDir, 'lineage.json')
  const existing = readJson(path) || {}
  const merged = {
    version: 2,
    complete: true,
    ...existing,
    ...data,
    updatedAt: new Date().toISOString(),
  }
  writeJsonAtomic(path, merged)
  return merged
}
