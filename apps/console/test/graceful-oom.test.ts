import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ApiError, describeError } from '@corevelos/console-core/lib/api/errors'

test('console describeError hides raw OOM, host memory, and scheduler 130597 details gracefully', () => {
  const cases: Array<unknown> = [
    new ApiError({
      status: 503,
      code: 'cluster_at_capacity',
      message: 'There is temporarily not enough memory to start this sandbox.',
      details: { reason: 'memory_pressure', retryable: true },
      retryAfterMs: 3000,
    }),
    new ApiError({
      status: 503,
      code: 'cluster_at_capacity',
      message: 'CubeMaster reports "no more resource" (130597)',
      details: { reason: 'placement', retryable: true },
      retryAfterMs: 5000,
    }),
    new ApiError({
      status: 502,
      code: 'upstream_error',
      message: 'kvm startup failed: Cannot allocate memory (ENOMEM)',
    }),
    new ApiError({
      status: 503,
      code: 'upstream_unavailable',
      message: 'container terminated: out of memory (OOM-kill)',
    }),
    new Error('Out of memory while creating sandbox'),
  ]

  for (const err of cases) {
    const view = describeError(err)
    const combined = `${view.title} ${view.hint ?? ''}`
    assert.doesNotMatch(
      combined,
      /oom|out of memory|low on memory|not enough memory|cannot allocate|enomem|130597|no more resource/i,
      `Raw OOM/memory wording leaked to console: "${combined}"`,
    )
    assert.ok(view.title.length > 0)
  }
})
