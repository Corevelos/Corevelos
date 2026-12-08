#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const parentWorkspace = resolve(repoRoot, '../pnpm-workspace.yaml')

if (existsSync(parentWorkspace) && process.env.ALLOW_NESTED_INSTALL !== '1') {
  console.error(
    'Refusing nested pnpm install: this checkout is mounted as a submodule inside a parent workspace.\n' +
      'Run "pnpm install" from the parent repository root instead (or set ALLOW_NESTED_INSTALL=1).',
  )
  process.exit(1)
}
