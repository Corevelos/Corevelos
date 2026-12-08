import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  basename,
  dirname,
  formatBytes,
  formatDuration,
  formatMiB,
  joinPath,
  msUntil,
  truncateId,
} from '@corevelos/console-core/lib/format'

/**
 * The formatters, which every panel in the console reads through.
 *
 * These are asserted on exactly because they are the last step before a number
 * reaches an operator's eyes: a unit slip here is a wrong figure everywhere at once.
 * The separator between number and unit is a non-breaking space on purpose — a wrapped
 * "512" and "MiB" on different lines is unreadable — so the tests spell ` `
 * rather than a plain space, which is also what keeps someone from "tidying" it away.
 */

const NBSP = ' '

test('formatBytes climbs units and drops the fraction above 100', () => {
  assert.equal(formatBytes(0), `0${NBSP}B`)
  assert.equal(formatBytes(1023), `1023${NBSP}B`)
  assert.equal(formatBytes(1024), `1.0${NBSP}KiB`)
  assert.equal(formatBytes(1536), `1.5${NBSP}KiB`)
  assert.equal(formatBytes(1024 * 1024), `1.0${NBSP}MiB`)
  assert.equal(formatBytes(200 * 1024 * 1024), `200${NBSP}MiB`)
  assert.equal(formatBytes(1024 ** 4 * 5), `5.0${NBSP}TiB`)
})

test('formatBytes refuses to invent a figure it was not given', () => {
  assert.equal(formatBytes(-1), '—')
  assert.equal(formatBytes(Number.NaN), '—')
  assert.equal(formatMiB(undefined), '—')
  assert.equal(formatMiB(512), `512${NBSP}MiB`)
})

test('formatDuration switches scale at a second, a minute and an hour', () => {
  assert.equal(formatDuration(0), `0${NBSP}ms`)
  assert.equal(formatDuration(999), `999${NBSP}ms`)
  assert.equal(formatDuration(1_500), `1.5${NBSP}s`)
  assert.equal(formatDuration(45_000), `45${NBSP}s`)
  assert.equal(formatDuration(65_000), `1${NBSP}m 05${NBSP}s`)
  assert.equal(formatDuration(3_600_000), `1${NBSP}h 00${NBSP}m`)
  assert.equal(formatDuration(-1), '—')
})

test('msUntil never counts below zero, so a passed deadline reads as expired', () => {
  const now = Date.parse('2026-01-01T00:00:00.000Z')
  assert.equal(msUntil('2026-01-01T00:00:30.000Z', now), 30_000)
  assert.equal(msUntil('2025-12-31T23:00:00.000Z', now), 0)
  assert.equal(msUntil(undefined, now), null)
  assert.equal(msUntil('not a date', now), null)
})

test('truncateId keeps both ends, and leaves a short id alone', () => {
  assert.equal(truncateId('sbx-short'), 'sbx-short')
  assert.equal(truncateId('sbx-0123456789abcdef'), 'sbx-012345…cdef')
})

test('guest paths join and split without producing a double slash', () => {
  assert.equal(joinPath('/home/user', 'file.txt'), '/home/user/file.txt')
  assert.equal(joinPath('/home/user/', '/file.txt'), '/home/user/file.txt')
  assert.equal(joinPath('home', 'user'), '/home/user')
  assert.equal(basename('/home/user/file.txt'), 'file.txt')
  assert.equal(basename('/home/user/'), 'user')
  assert.equal(dirname('/home/user/file.txt'), '/home/user')
  assert.equal(dirname('/file'), '/')
  assert.equal(dirname('/'), '/')
})
