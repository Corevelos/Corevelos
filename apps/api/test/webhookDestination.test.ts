import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  assertPublicAddress,
  assertWebhookUrlSyntax,
  UnsafeWebhookDestinationError,
} from '@corevelos/control-plane/webhooks/destination.js'

test('webhook SSRF validation accepts public dual-stack hosts and rejects private or mapped addresses', () => {
  for (const address of ['8.8.8.8', '1.1.1.1', '104.16.230.132', '178.63.67.106']) {
    assert.doesNotThrow(() => assertPublicAddress(address, 4, false), `${address} is public IPv4`)
  }
  for (const address of ['2606:4700:4700::1111', '2a01:4f8:121:114d::2']) {
    assert.doesNotThrow(() => assertPublicAddress(address, 6, false), `${address} is public IPv6`)
  }
  for (const [address, family] of [
    ['10.0.0.1', 4], ['100.64.0.1', 4], ['127.0.0.1', 4], ['169.254.1.1', 4],
    ['172.16.0.1', 4], ['192.168.1.1', 4], ['224.0.0.1', 4],
    ['::1', 6], ['fc00::1', 6], ['fe80::1', 6], ['::ffff:8.8.8.8', 6], ['64:ff9b::808:808', 6],
  ] as const) {
    assert.throws(() => assertPublicAddress(address, family, false), UnsafeWebhookDestinationError, `${address} must be blocked`)
  }
  assert.doesNotThrow(() => assertPublicAddress('10.0.0.1', 4, true), 'self-hosted private destinations may opt in')
  assert.equal(assertWebhookUrlSyntax('https://example.com/hook', false).hostname, 'example.com')
  assert.throws(() => assertWebhookUrlSyntax('http://example.com/hook', false), UnsafeWebhookDestinationError)
  assert.throws(() => assertWebhookUrlSyntax('https://user:pass@example.com/hook', false), UnsafeWebhookDestinationError)
})
