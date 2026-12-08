import type { Project } from '@corevelos/contract'
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { resolveActiveProject } from '@corevelos/console-core/features/workspace/workspace-state'

/**
 * Which project is active, resolved against what the caller can actually see.
 *
 * The stored choice is a per-viewer localStorage value, so it can outlive the
 * project it names — archived, deleted, or access revoked between reloads. The
 * resolver's whole job is to degrade that stale pointer to the workspace default
 * instead of to nothing, and to hold `null` only while the list is still loading.
 * These are the branches the top-bar switcher and the fleet filter both lean on.
 */

/** A project with only the fields the resolver reads; the rest is filler. */
function project(fields: {
  id: string
  isDefault?: boolean
  archivedAt?: string | null
}): Project {
  return {
    id: fields.id,
    workspaceKind: 'organization',
    workspaceId: 'org_1',
    slug: fields.id,
    name: fields.id,
    isDefault: fields.isDefault ?? false,
    limits: { maxConcurrentSandboxes: null, monthlySpendCapMicros: null },
    archivedAt: fields.archivedAt ?? null,
    createdAt: '2026-01-01T00:00:00.000Z',
  } as unknown as Project
}

const def = project({ id: 'proj_default', isDefault: true })
const alpha = project({ id: 'proj_alpha' })
const beta = project({ id: 'proj_beta' })

test('an empty list resolves to null — the list has not loaded yet', () => {
  assert.equal(resolveActiveProject('proj_alpha', []), null)
  assert.equal(resolveActiveProject(undefined, []), null)
})

test('the stored choice wins while it points at a live project', () => {
  assert.equal(resolveActiveProject('proj_alpha', [def, alpha, beta])?.id, 'proj_alpha')
})

test('a stored id that names no live project falls back to the default', () => {
  assert.equal(resolveActiveProject('proj_gone', [def, alpha, beta])?.id, 'proj_default')
})

test('a stored choice that has been archived degrades to the default', () => {
  const archivedAlpha = project({ id: 'proj_alpha', archivedAt: '2026-02-01T00:00:00.000Z' })
  assert.equal(resolveActiveProject('proj_alpha', [def, archivedAlpha, beta])?.id, 'proj_default')
})

test('with no stored choice the default project is active', () => {
  assert.equal(resolveActiveProject(undefined, [alpha, def, beta])?.id, 'proj_default')
})

test('with neither a stored choice nor a default, the first live project is active', () => {
  assert.equal(resolveActiveProject(undefined, [alpha, beta])?.id, 'proj_alpha')
})

test('an all-archived workspace still resolves rather than returning null', () => {
  const archivedDef = project({
    id: 'proj_default',
    isDefault: true,
    archivedAt: '2026-02-01T00:00:00.000Z',
  })
  const archivedAlpha = project({ id: 'proj_alpha', archivedAt: '2026-02-01T00:00:00.000Z' })
  assert.equal(resolveActiveProject('proj_alpha', [archivedDef, archivedAlpha])?.id, 'proj_alpha')
})
