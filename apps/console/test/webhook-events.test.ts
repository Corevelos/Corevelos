import assert from 'node:assert/strict'
import { test } from 'node:test'

import { WEBHOOK_EVENT_TYPES } from '@corevelos/contract'

import {
  WEBHOOK_EVENT_DESCRIPTIONS,
  WEBHOOK_EVENT_LABELS,
  deliveryStatusMeta,
  webhookEventLabel,
} from '@corevelos/console-core/lib/webhook-events'

/**
 * The webhook vocabulary the UI renders from — every event type the contract
 * names has a human label and a description, and every delivery status maps to
 * exactly one badge variant plus a hint. A new event type added to the contract
 * without a label here would render as `undefined` in the create dialog, which
 * is exactly the drift this suite exists to catch at the boundary.
 */

test('every contract event type has a human label', () => {
  for (const type of WEBHOOK_EVENT_TYPES) {
    const label = WEBHOOK_EVENT_LABELS[type]
    assert.ok(typeof label === 'string' && label.length > 0, `${type} has no label`)
    // A label names the transition; it is not the wire spelling restated.
    assert.ok(!label.includes('.'), `${type}'s label should be words, not the wire type`)
  }
  assert.equal(Object.keys(WEBHOOK_EVENT_LABELS).length, WEBHOOK_EVENT_TYPES.length)
})

test('every contract event type has a picker description', () => {
  for (const type of WEBHOOK_EVENT_TYPES) {
    const description = WEBHOOK_EVENT_DESCRIPTIONS[type]
    assert.ok(typeof description === 'string' && description.length > 0, `${type} has no description`)
  }
  assert.equal(Object.keys(WEBHOOK_EVENT_DESCRIPTIONS).length, WEBHOOK_EVENT_TYPES.length)
})

test('webhookEventLabel covers the whole contract enum and nothing else', () => {
  for (const type of WEBHOOK_EVENT_TYPES) {
    assert.equal(webhookEventLabel(type), WEBHOOK_EVENT_LABELS[type])
  }
})

test('delivery status meta pairs a badge variant with a hint, never colour alone', () => {
  const variants = new Set(['running', 'paused', 'error'])
  for (const status of ['pending', 'delivered', 'failed'] as const) {
    const meta = deliveryStatusMeta(status)
    assert.ok(variants.has(meta.variant), `${status} maps to an unknown badge variant`)
    assert.ok(meta.hint.length > 20, `${status}'s hint is too short to explain anything`)
  }
  // The three states stay distinguishable — two statuses sharing a variant
  // would make the deliveries table lie.
  const used = new Set(
    (['pending', 'delivered', 'failed'] as const).map((status) => deliveryStatusMeta(status).variant),
  )
  assert.equal(used.size, 3)
})

test('the failed hint names the attempt budget, because a silent give-up is the worst outcome', () => {
  assert.match(deliveryStatusMeta('failed').hint, /six attempts/i)
})
