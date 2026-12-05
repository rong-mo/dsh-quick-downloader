/**
 * Error catalog tests, run with `node tests/errors.test.mjs`.
 *
 * Guards the promise that every layer reports a stable code and a human
 * sentence in both languages, instead of a bare "HTTP 404" or an errno.
 */
import assert from 'node:assert/strict'
import {
  ERROR_MESSAGES, DownloadError, describeError, errorFromUnknown, errorPayload,
  httpError, httpStatusToCode,
} from '../errors.js'

/* 1. both languages exist, and placeholders agree */
for (const [code, entry] of Object.entries(ERROR_MESSAGES)) {
  assert.equal(typeof entry.zh, 'string', `${code} has no zh text`)
  assert.equal(typeof entry.en, 'string', `${code} has no en text`)
  assert.ok(entry.zh.length > 4, `${code} zh text is too short`)
  assert.ok(entry.en.length > 4, `${code} en text is too short`)
  const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join(',')
  assert.equal(placeholders(entry.zh), placeholders(entry.en), `${code} placeholders differ between zh and en`)
}

/* 2. HTTP status mapping: readable text, never just the number */
assert.equal(httpStatusToCode(404), 'HTTP_404')
assert.equal(httpStatusToCode(500), 'HTTP_5XX')
assert.equal(httpStatusToCode(503), 'HTTP_5XX')
assert.equal(httpStatusToCode(418), 'HTTP_STATUS')
assert.match(describeError(httpError(404), 'zh'), /404/)
assert.match(describeError(httpError(404), 'zh'), /文件不存在/)
assert.match(describeError(httpError(404), 'en'), /does not exist/)
assert.match(describeError(httpError(502), 'en'), /502/)

/* 3. Node / fetch failures become explanations */
const cases = [
  [{ code: 'ENOTFOUND' }, 'DNS_NOT_FOUND'],
  [{ code: 'ECONNREFUSED' }, 'CONN_REFUSED'],
  [{ code: 'ECONNRESET' }, 'CONN_RESET'],
  [{ code: 'ETIMEDOUT' }, 'TIMEOUT'],
  [{ code: 'ENOSPC' }, 'NO_SPACE'],
  [{ code: 'EACCES' }, 'PERMISSION'],
  [{ code: 'EROFS' }, 'READ_ONLY'],
  [{ code: 'ENAMETOOLONG' }, 'NAME_TOO_LONG'],
]
for (const [cause, expected] of cases) {
  const failure = new TypeError('fetch failed')
  failure.cause = Object.assign(new Error(expected), cause)
  const coded = errorFromUnknown(failure)
  assert.equal(coded.code, expected, `expected ${expected}, got ${coded.code}`)
  assert.ok(!/^HTTP \d{3}$/.test(describeError(coded, 'zh')), 'must not render a bare status')
}
const unknown = errorFromUnknown(new Error('boom'))
assert.equal(unknown.code, 'UNKNOWN')
assert.match(describeError(unknown, 'zh'), /boom/)
assert.match(describeError(unknown, 'en'), /boom/)
assert.deepEqual(errorPayload(unknown).code, 'UNKNOWN')

/* 4. a cancellation stays an AbortError, not a user-facing failure */
const canceled = errorFromUnknown(Object.assign(new Error('aborted'), { name: 'AbortError' }))
assert.equal(canceled.name, 'AbortError')

/* 5. unknown codes are sanitized instead of inventing a catalog entry */
const bogus = new DownloadError('NOT_A_CODE', {}, 'detail')
assert.equal(bogus.code, 'UNKNOWN')
assert.equal(describeError(bogus, 'zh'), `下载失败：detail`)

console.log(`ok error catalog: ${Object.keys(ERROR_MESSAGES).length} codes, both languages, mapped errno/HTTP failures`)
