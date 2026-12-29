/**
 * Runtime-metering metrics engine: CPU-rate tracking and mapping into the public
 * `SandboxMetrics` contract. Route behavior against a CubeAPI double lives in the
 * API integration suites; these tests pin the arithmetic and unavailable semantics.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { CubeMeteringSandboxView } from '@corevelos/control-plane/services/cubeApiClient.js'
import {
  MeteringCpuRateTracker,
  buildSandboxMetrics,
  extractMeteringComputeSample,
  mapMeteringNetwork,
  meteringEffectiveCpuCores,
} from '@corevelos/control-plane/services/meteringMetrics.js'

const MiB = 1024 * 1024
const BASE = Date.parse('2026-01-01T00:00:00Z')
const iso = (offsetMs: number): string => new Date(BASE + offsetMs).toISOString()

function view(overrides: Partial<CubeMeteringSandboxView> = {}): CubeMeteringSandboxView {
  return {
    sandbox_id: 'sbx-1',
    state: 'running',
    allocated_cpu_milli: 2_000,
    allocated_memory_mb: 1_024,
    ...overrides,
  }
}

test('rate tracker forms rates over collected_at, carries duplicate samples, and resets safely', () => {
  const tracker = new MeteringCpuRateTracker({ ttlMs: 10_000 })
  assert.deepEqual(tracker.update('a', 'host', 0, 10_000_000_000), { cores: undefined, windowMs: 0 })
  assert.deepEqual(tracker.update('a', 'host', 2_000, 12_000_000_000), { cores: 1, windowMs: 2_000 })
  assert.deepEqual(tracker.update('a', 'host', 2_000, 12_000_000_000), { cores: 1, windowMs: 2_000 })
  assert.deepEqual(tracker.update('a', 'host', 3_000, 12_000_000_000), { cores: 0, windowMs: 1_000 })
  // Counter decrease: rebaseline, withhold rate.
  assert.deepEqual(tracker.update('a', 'host', 4_000, 3_000_000_000), { cores: undefined, windowMs: 0 })
  // Gap beyond TTL: rebaseline.
  assert.deepEqual(tracker.update('a', 'host', 20_000, 4_000_000_000), { cores: undefined, windowMs: 0 })
  // Epoch changes reset guest baselines even when the counter grows.
  tracker.update('a', 'guest-workload', 0, 10_000_000_000, '1:start')
  assert.deepEqual(tracker.update('a', 'guest-workload', 1_000, 20_000_000_000, '2:start'), { cores: undefined, windowMs: 0 })
  assert.deepEqual(tracker.update('a', 'guest-workload', 2_000, 21_000_000_000, '2:start'), { cores: 1, windowMs: 1_000 })
  tracker.forget('a')
  assert.deepEqual(tracker.update('a', 'host', 21_000, 5_000_000_000), { cores: undefined, windowMs: 0 })
})

test('host mapping uses allocation totals and reports unavailable instead of zeros', () => {
  const tracker = new MeteringCpuRateTracker()
  const host = {
    availability: 'available',
    collected_at: iso(0),
    cpu_usage_total_ns: 5_000_000_000,
    cpu_limit_millicores: 1_000,
    memory_current_bytes: 500 * MiB,
    memory_limit_bytes: 4 * 1024 * MiB,
  }
  const firstView = view({
    network: { sandbox_id: 'sbx-1', ingress_bytes: 100, egress_bytes: 200 },
    compute: { sandbox_id: 'sbx-1', state: 'running', host_sandbox: host },
  })
  const first = buildSandboxMetrics({
    sandboxId: 'sbx-1',
    source: 'host',
    view: firstView,
    cpuRates: tracker,
    startedAtMs: 1_000,
    nowMs: 1_005,
  })
  assert.equal(first.source, 'host')
  assert.equal(first.cpu.count, 2)
  assert.equal(first.cpu.usedPct, undefined)
  assert.equal(first.memory.totalMiB, 1024)
  assert.equal(first.memory.usedMiB, 500)
  assert.equal(first.memory.usedPct, 48.8)
  assert.equal(first.durationMs, 5)
  assert.deepEqual(first.network, { ingressBytes: 100, egressBytes: 200 })
  for (const name of ['disk', 'load', 'processCount', 'uptimeSeconds', 'cpu.usedPct']) {
    assert.ok(first.unavailable.includes(name), `expected ${name} unavailable`)
  }

  const second = buildSandboxMetrics({
    sandboxId: 'sbx-1',
    source: 'host',
    view: view({
      compute: {
        sandbox_id: 'sbx-1',
        state: 'running',
        host_sandbox: { ...host, collected_at: iso(2_000), cpu_usage_total_ns: 7_000_000_000 },
      },
    }),
    cpuRates: tracker,
    startedAtMs: 0,
    nowMs: 10,
  })
  assert.equal(second.cpu.usedPct, 50)
  assert.equal(second.sampleWindowMs, 2_000)

  const stale = buildSandboxMetrics({
    sandboxId: 'sbx-1',
    source: 'host',
    view: view({
      compute: {
        sandbox_id: 'sbx-1',
        state: 'running',
        host_sandbox: { ...host, availability: 'stale' },
      },
    }),
    cpuRates: tracker,
    startedAtMs: 0,
    nowMs: 0,
  })
  assert.equal(stale.cpu.usedPct, undefined)
  assert.equal(stale.memory.usedMiB, undefined)
  assert.ok(stale.unavailable.includes('cpu.usedPct'))
  assert.ok(stale.unavailable.includes('memory'))
  assert.ok(stale.unavailable.includes('network'))
})

test('guest-workload mapping prefers finite cgroup limits, preserves memory when cumulative CPU is pending', () => {
  const tracker = new MeteringCpuRateTracker()
  const guest = {
    container_id: 'sandbox',
    availability: 'available',
    cumulative_available: false,
    collected_at: iso(0),
    epoch_generation: 1,
    epoch_started_at: iso(0),
    cpu_usage_total_ns: 1_000_000_000,
    cpu_limit_millicores: 1_000,
    memory_current_bytes: 512 * MiB,
    memory_limit_bytes: 2_048 * MiB,
  }
  const pendingView = view({
    compute: { sandbox_id: 'sbx-1', state: 'running', guest_workload: guest },
  })
  const pending = buildSandboxMetrics({
    sandboxId: 'sbx-1',
    source: 'guest-workload',
    view: pendingView,
    cpuRates: tracker,
    startedAtMs: 0,
    nowMs: 0,
  })
  assert.equal(pending.source, 'guest-workload')
  assert.equal(pending.cpu.count, 2)
  assert.equal(pending.cpu.usedPct, undefined)
  assert.ok(pending.unavailable.includes('cpu.usedPct'))
  assert.equal(pending.memory.totalMiB, 2048)
  assert.equal(pending.memory.usedMiB, 512)
  assert.equal(pending.memory.usedPct, 25)
  assert.ok(pending.unavailable.includes('network'))

  const ready = buildSandboxMetrics({
    sandboxId: 'sbx-1',
    source: 'guest-workload',
    view: view({
      compute: {
        sandbox_id: 'sbx-1',
        state: 'running',
        guest_workload: { ...guest, cumulative_available: true, epoch_generation: 2, epoch_started_at: iso(1_000) },
      },
    }),
    cpuRates: tracker,
    startedAtMs: 0,
    nowMs: 0,
  })
  assert.equal(ready.cpu.usedPct, undefined)

  const unlimited = buildSandboxMetrics({
    sandboxId: 'sbx-1',
    source: 'guest-workload',
    view: view({
      compute: {
        sandbox_id: 'sbx-1',
        state: 'running',
        guest_workload: { ...guest, cumulative_available: true, memory_limit_unlimited: true },
      },
    }),
    cpuRates: tracker,
    startedAtMs: 0,
    nowMs: 0,
  })
  assert.equal(unlimited.memory.totalMiB, 1024)
})

test('network mapper rejects unattributed/foreign counters and maps every family', () => {
  assert.equal(mapMeteringNetwork(undefined, 'sbx-1'), undefined)
  assert.equal(mapMeteringNetwork({ sandbox_id: 'sbx-1', unattributed: true, ingress_bytes: 1 }, 'sbx-1'), undefined)
  assert.equal(mapMeteringNetwork({ sandbox_id: 'sbx-2', ingress_bytes: 1 }, 'sbx-1'), undefined)
  assert.deepEqual(
    mapMeteringNetwork(
      {
        sandbox_id: 'sbx-1',
        ingress_bytes: 1,
        ingress_packets: 2,
        ingress_drop_bytes: 3,
        ingress_drop_packets: 4,
        egress_bytes: 5,
        egress_packets: 6,
        egress_drop_bytes: 7,
        egress_drop_packets: 8,
        snat_alloc_failures: 9,
      },
      'sbx-1',
    ),
    {
      ingressBytes: 1,
      ingressPackets: 2,
      ingressDropBytes: 3,
      ingressDropPackets: 4,
      egressBytes: 5,
      egressPackets: 6,
      egressDropBytes: 7,
      egressDropPackets: 8,
      snatAllocationFailures: 9,
    },
  )
})

test('extractMeteringComputeSample and effective CPU cores honor guest epoch and finite limits', () => {
  const guestView = view({
    allocated_cpu_milli: 2_000,
    compute: {
      sandbox_id: 'sbx-1',
      guest_workload: {
        availability: 'available',
        cumulative_available: true,
        collected_at: iso(0),
        epoch_generation: 3,
        epoch_started_at: iso(500),
        cpu_usage_total_ns: 10,
        cpu_limit_millicores: 1_500,
        memory_current_bytes: 1,
      },
    },
  })
  const sample = extractMeteringComputeSample(guestView, 'guest-workload')
  assert.ok(sample)
  assert.equal(sample.epochKey, `3:${iso(500)}`)
  assert.equal(meteringEffectiveCpuCores(guestView, 'guest-workload', sample), 1.5)
  assert.equal(meteringEffectiveCpuCores(view(), 'host', undefined), 2)
  assert.equal(meteringEffectiveCpuCores(view({ allocated_cpu_milli: 0 }), 'guest-workload', sample), 1.5)
})
