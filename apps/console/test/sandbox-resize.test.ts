import assert from 'node:assert/strict'
import { test } from 'node:test'

import { coreIntents } from '@corevelos/console-core/lib/actions/core-intents'
import { coreQueryKeys } from '@corevelos/console-core/lib/api/core-keys'
import {
  initialResizeValues,
  validateResizeValues,
} from '@corevelos/console-core/lib/sandbox-resize'

test('sandbox resize starts from the current allocation without inventing one', () => {
  assert.deepEqual(initialResizeValues({ cpuCount: 2, memoryMB: 2048 }), {
    cpu: '2',
    memory: '2048',
  })
  assert.deepEqual(initialResizeValues({}), { cpu: '', memory: '' })
})

test('sandbox resize validation sends only changed dimensions in API units', () => {
  const current = { cpuCount: 2, memoryMB: 2048 }
  assert.deepEqual(validateResizeValues(current, { cpu: '4', memory: '2048' }), {
    body: { cpu: 4000 },
    errors: {},
  })
  assert.deepEqual(validateResizeValues(current, { cpu: '2', memory: '2304' }), {
    body: { memory: 2304 },
    errors: {},
  })
  assert.deepEqual(validateResizeValues(current, { cpu: '4', memory: '2304' }), {
    body: { cpu: 4000, memory: 2304 },
    errors: {},
  })
  assert.deepEqual(validateResizeValues({}, { cpu: '2', memory: '' }), {
    body: { cpu: 2000 },
    errors: {},
  })
})

test('sandbox resize refuses scale-down, unaligned memory and no-ops', () => {
  const current = { cpuCount: 2, memoryMB: 2048 }
  const shrunkCpu = validateResizeValues(current, { cpu: '1', memory: '2048' })
  assert.ok(shrunkCpu.errors.cpu)
  assert.equal(shrunkCpu.body, undefined)

  const shrunkMemory = validateResizeValues(current, { cpu: '2', memory: '1920' })
  assert.ok(shrunkMemory.errors.memory)
  assert.equal(shrunkMemory.body, undefined)

  const fractionalCpu = validateResizeValues(current, { cpu: '2.5', memory: '2048' })
  assert.ok(fractionalCpu.errors.cpu)
  assert.equal(fractionalCpu.body, undefined)

  const unalignedMemory = validateResizeValues(current, { cpu: '2', memory: '2300' })
  assert.ok(unalignedMemory.errors.memory)
  assert.equal(unalignedMemory.body, undefined)

  const unchanged = validateResizeValues(current, { cpu: '2', memory: '2048' })
  assert.ok(unchanged.errors.form)
  assert.equal(unchanged.body, undefined)

  const empty = validateResizeValues(current, { cpu: '', memory: '' })
  assert.ok(empty.errors.form)
  assert.equal(empty.body, undefined)
})

test('sandbox resize enforces the contract bounds', () => {
  const tooMuchCpu = validateResizeValues(
    { cpuCount: 2, memoryMB: 2048 },
    { cpu: '65', memory: '2048' },
  )
  assert.ok(tooMuchCpu.errors.cpu)
  assert.equal(tooMuchCpu.body, undefined)

  const tooMuchMemory = validateResizeValues(
    { cpuCount: 2, memoryMB: 2048 },
    { cpu: '2', memory: '262272' },
  )
  assert.ok(tooMuchMemory.errors.memory)
  assert.equal(tooMuchMemory.body, undefined)
})

test('sandbox.resize intent validates targets and invalidates every sandbox cache', () => {
  const intent = coreIntents['sandbox.resize']
  assert.equal(
    intent.input.safeParse({ sandboxId: 'sbx_resize', cpu: 4000, memory: 2304 }).success,
    true,
  )
  assert.equal(intent.input.safeParse({ sandboxId: 'sbx_resize' }).success, false)
  assert.equal(intent.input.safeParse({ sandboxId: 'sbx_resize', cpu: 1500 }).success, false)
  assert.equal(intent.input.safeParse({ sandboxId: 'sbx_resize', memory: 100 }).success, false)

  const parsed = intent.input.parse({ sandboxId: 'sbx_resize', cpu: 4000, memory: 2304 })
  assert.deepEqual(intent.invalidates(parsed), [
    coreQueryKeys.sandboxes.listAll,
    coreQueryKeys.sandboxes.summary,
    coreQueryKeys.sandboxes.groupsAll,
    coreQueryKeys.sandboxes.detail('sbx_resize'),
  ])
})
