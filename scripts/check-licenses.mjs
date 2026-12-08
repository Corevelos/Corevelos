#!/usr/bin/env node
import { execSync } from 'node:child_process'

const raw = execSync('pnpm licenses list --prod --json', { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 })
const data = JSON.parse(raw)
const blocked = Object.keys(data).filter(
  (expr) => /\b(a?gpl|sspl|unlicensed|unknown)\b/i.test(expr) && !/apache-2\.0/i.test(expr),
)
if (blocked.length > 0) {
  console.error('Blocked runtime dependency licenses:', blocked)
  process.exit(1)
}
console.log('License check PASSED:', Object.keys(data).length, 'compatible production license expressions.')
