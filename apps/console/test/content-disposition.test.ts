import assert from 'node:assert/strict'
import { test } from 'node:test'

import { parseContentDispositionFilename } from '@corevelos/console-core/lib/api/content-disposition'

/**
 * The header that decides what a download is saved as.
 *
 * Worth pinning because this is the one place a server's string reaches the local
 * filesystem. Two failure modes are covered deliberately: a name carrying a path
 * separator, which on some platforms would write outside the downloads folder, and a
 * name carrying control characters, which can hide an extension from the user. Both
 * are refused rather than sanitised — a refusal falls back to the guest path, which
 * is a name the caller already trusts.
 */

test('the RFC 8187 form wins and is percent-decoded', () => {
  assert.equal(
    parseContentDispositionFilename(
      `attachment; filename="r_sum_.txt"; filename*=UTF-8''r%C3%A9sum%C3%A9.txt`,
    ),
    'résumé.txt',
  )
})

test('the plain form is used when there is no extended one', () => {
  assert.equal(parseContentDispositionFilename('attachment; filename="report.pdf"'), 'report.pdf')
  assert.equal(parseContentDispositionFilename('attachment; filename=report.pdf'), 'report.pdf')
})

test('a quoted name keeps its spaces and unescapes backslash pairs', () => {
  assert.equal(
    parseContentDispositionFilename('attachment; filename="quarterly report (v2).txt"'),
    'quarterly report (v2).txt',
  )
  assert.equal(parseContentDispositionFilename('attachment; filename="say \\"hi\\".txt"'), 'say "hi".txt')
})

test('a malformed extended value falls through to the plain one', () => {
  assert.equal(
    parseContentDispositionFilename(`attachment; filename="safe.txt"; filename*=UTF-8''bad%zz`),
    'safe.txt',
  )
})

test('a name with a path separator is refused, in either form', () => {
  assert.equal(parseContentDispositionFilename('attachment; filename="../../etc/passwd"'), undefined)
  assert.equal(
    parseContentDispositionFilename(`attachment; filename*=UTF-8''%2Fetc%2Fpasswd`),
    undefined,
  )
  assert.equal(parseContentDispositionFilename('attachment; filename="C:\\\\windows\\\\evil"'), undefined)
})

test('a name with control characters is refused', () => {
  const sneaky = `attachment; filename*=UTF-8''invoice.pdf%0A%09.exe`
  assert.equal(parseContentDispositionFilename(sneaky), undefined)
})

test('dot names, empty names and a missing header are all undefined', () => {
  assert.equal(parseContentDispositionFilename(null), undefined)
  assert.equal(parseContentDispositionFilename('attachment'), undefined)
  assert.equal(parseContentDispositionFilename('attachment; filename=""'), undefined)
  assert.equal(parseContentDispositionFilename('attachment; filename=".."'), undefined)
  assert.equal(parseContentDispositionFilename('attachment; filename="."'), undefined)
})

test('parameter names are matched case-insensitively', () => {
  assert.equal(parseContentDispositionFilename('attachment; FileName="a.bin"'), 'a.bin')
})
