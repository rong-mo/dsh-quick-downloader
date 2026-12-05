import assert from 'node:assert/strict'
import { lookupOverDoH, rawFallbacks, ensureReachable, resetDnsPin, isPoisoned, watchedHost, pinnedHosts } from '../dns-fix.js'

/* 1. poisoned answers are recognised, healthy ones are not */
assert.equal(isPoisoned('0.0.0.0'), true)
assert.equal(isPoisoned('::'), true)
assert.equal(isPoisoned('185.199.108.133'), false)
assert.equal(watchedHost('raw.githubusercontent.com'), true)
assert.equal(watchedHost('registry.npmjs.org'), false)

/* 2. raw fallbacks are built only for a repository raw URL */
const list = rawFallbacks('raw.githubusercontent.com', '/lodash/lodash/main/package.json')
assert.equal(list.length, 1)
assert.match(list[0], /^https:\/\/api\.github\.com\/repos\/lodash\/lodash\/contents\/package\.json\?ref=main$/)
assert.equal(rawFallbacks('example.test', '/a/b').length, 0)
/* The ref segment arrives percent-encoded and is decoded before re-encoding,
   so a branch with a slash survives as one URL component. */
assert.match(rawFallbacks('raw.githubusercontent.com', '/o/r/feature%2Fx/dir/a b.js')[0], /ref=feature%2Fx$/)
assert.match(rawFallbacks('raw.githubusercontent.com', '/o/r/feature%2Fx/dir/a b.js')[0], /a%20b\.js/)

/* 3. DoH is only consulted after a real failure, and an injected resolver
   proves the parsing without touching the network */
resetDnsPin()
let asked = 0
const fakeFetch = async () => { asked += 1; return { ok: true, json: async () => ({ Answer: [{ type: 1, data: '185.199.108.133' }, { type: 1, data: '0.0.0.0' }] }) } }
const addresses = await lookupOverDoH('raw.githubusercontent.com', { fetchImpl: fakeFetch })
assert.deepEqual(addresses, ['185.199.108.133'], 'poisoned answers from DoH are dropped')
assert.equal(asked, 1)

/* 4. a host that already works never triggers a DoH lookup */
resetDnsPin()
let dohCalls = 0
const healthy = await ensureReachable('example.test', {
  test: async () => true,
  fetchImpl: async () => { dohCalls += 1; return { ok: false, json: async () => ({}) } },
})
assert.equal(healthy.ok, true)
assert.equal(dohCalls, 0, 'a healthy host must not pay for a resolver round trip')

/* 5. a failing host with no DoH answer reports failure instead of lying */
resetDnsPin()
const dead = await ensureReachable('definitely.invalid.test', {
  test: async () => false,
  fetchImpl: async () => ({ ok: false, json: async () => ({}) }),
})
assert.equal(dead.ok, false)
assert.equal(pinnedHosts().length, 0, 'nothing is pinned when no address worked')

/* 6. resetting drops every pin */
resetDnsPin()
assert.deepEqual(pinnedHosts(), [])
console.log('ok dns fix: poison detection, raw fallbacks, DoH parsing, no lookup for a healthy host, reset')