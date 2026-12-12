#!/usr/bin/env node
/**
 * Single-Source Skills Sync (`skills/` -> `packages/control-plane/skills/`).
 *
 * Keeps the runtime package copy inside `@corevelos/control-plane` byte-identical
 * to the canonical top-level `skills/` directory.
 *
 * Usage:
 *   node scripts/sync-skills.mjs          # mirror canonical skills -> packages/control-plane/skills
 *   node scripts/sync-skills.mjs --check  # fail nonzero if any file differs or is stale
 */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SOURCE = join(ROOT, 'skills')
const TARGET = join(ROOT, 'packages/control-plane/skills')

function collectFiles(root, prefix = '') {
  const map = new Map()
  if (!existsSync(root)) return map
  const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(root, entry.name)
    if (entry.isDirectory()) {
      for (const [k, v] of collectFiles(full, rel)) map.set(k, v)
    } else if (entry.isFile()) {
      const bytes = readFileSync(full)
      const mode = statSync(full).mode
      const digest = createHash('sha256').update(bytes).digest('hex')
      map.set(rel, { full, bytes, mode, digest })
    }
  }
  return map
}

const checkOnly = process.argv.includes('--check')
if (!existsSync(SOURCE)) {
  console.error(`Canonical skills directory missing: ${SOURCE}`)
  process.exit(1)
}

const srcFiles = collectFiles(SOURCE)
const dstFiles = collectFiles(TARGET)

if (checkOnly) {
  const diffs = []
  for (const [rel, src] of srcFiles) {
    const dst = dstFiles.get(rel)
    if (!dst) diffs.push(`missing in packages/control-plane/skills: ${rel}`)
    else if (dst.digest !== src.digest) diffs.push(`content drift: ${rel}`)
  }
  for (const rel of dstFiles.keys()) {
    if (!srcFiles.has(rel)) diffs.push(`stale file in packages/control-plane/skills: ${rel}`)
  }
  if (diffs.length > 0) {
    console.error('Skills sync check FAILED (run `pnpm run sync:skills`):\n' + diffs.map((d) => `  - ${d}`).join('\n'))
    process.exit(1)
  }
  console.log(`Skills sync check PASSED: ${srcFiles.size} files byte-identical between skills/ and packages/control-plane/skills/.`)
  process.exit(0)
}

rmSync(TARGET, { recursive: true, force: true })
mkdirSync(TARGET, { recursive: true })
for (const [rel, src] of srcFiles) {
  const out = join(TARGET, rel)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, src.bytes)
  if ((src.mode & 0o111) !== 0) chmodSync(out, 0o755)
}
console.log(`Synced ${srcFiles.size} canonical skill files -> packages/control-plane/skills/.`)
