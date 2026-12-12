#!/usr/bin/env node
/**
 * OSS Boundary & Hygiene Enforcement Script
 *
 * Scans the open-source packages and shells (`packages/contract`,
 * `packages/control-plane`, `packages/console-core`, `apps/oss-api`,
 * `apps/oss-console`) to verify ZERO imports or hardcoded references to
 * Cloud-only SaaS infrastructure (WorkOS, Creem, Cloudflare Access/AI Gateway,
 * billing wallets, Cloud contract, private admin panel, or internal repo URLs).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

const OSS_DIRS = [
  'packages/contract',
  'packages/control-plane',
  'packages/console-core',
  'apps/api',
  'apps/console',
  'templates',
  'skills',
]

const TEXT_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.sql', '.css', '.html', '.md', '.yaml', '.yml', '.c', '.py'])
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '.tanstack', '.turbo'])

const FORBIDDEN_PATTERNS = [
  { name: 'cloud-contract import', re: /@corevelos\/cloud-contract/ },
  { name: 'WorkOS SDK import', re: /@workos-inc\// },
  { name: 'WorkOS / AuthKit reference', re: /\b(workos|authkit)\b/i },
  { name: 'Creem payments reference', re: /\bcreem\b/i },
  { name: 'Cloudflare Access header/env', re: /\b(cf[_-]access|CF_ACCESS_)/i },
  { name: 'Cloudflare AI Gateway', re: /cloudflare[_-]ai/i },
  { name: 'billing_wallets SQL table', re: /\bbilling_wallet/i },
  { name: 'prepaid billing reference', re: /\bprepaid_/i },
  { name: 'private admin domain', re: /admin\.corevelos\.com/i },
  { name: 'cross-boundary private app import', re: /['"](?:\.\.\/)+apps\/(?:admin)\// },
]

// Explicit narrow allowlist for documented historical/protocol compatibility comments or pure test negative assertions
const ALLOW_LINE = (relPath, line) => {
  // OSS integration test explicitly asserts Cloud tables & routes are absent/404
  if (relPath === 'apps/api/test/ossControlPlane.test.ts') return true
  if (relPath === 'apps/console/test/oss-console.test.ts') return true
  // Docblock comments explaining "zero WorkOS" / "no WorkOS" / "never Cloud"
  if (/^\s*(\*|\/\/|--)/.test(line) && /(zero|without|never|no|not|exclude|omits|free of|instead of)\b/i.test(line)) return true
  // Neutral protocol compatibility error message or comment for legacy `workos` OAuth hint
  return false
}

const violations = []

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      walk(full)
      continue
    }
    if (!TEXT_EXTS.has(extname(entry))) continue
    const rel = relative(ROOT, full)
    const content = readFileSync(full, 'utf8')
    const lines = content.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (ALLOW_LINE(rel, line)) continue
      for (const rule of FORBIDDEN_PATTERNS) {
        if (rule.re.test(line)) {
          violations.push({ file: rel, line: i + 1, rule: rule.name, snippet: line.trim().slice(0, 140) })
        }
      }
    }
  }
}

for (const dir of OSS_DIRS) {
  const full = join(ROOT, dir)
  if (existsSync(full)) walk(full)
}

if (violations.length > 0) {
  console.error(`OSS boundary check FAILED with ${violations.length} violation(s):\n`)
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line} [${v.rule}]`)
    console.error(`    ${v.snippet}`)
  }
  process.exit(1)
}

console.log(`OSS boundary check PASSED (${OSS_DIRS.join(', ')}) — 0 forbidden Cloud references found.`)
