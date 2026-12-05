/**
 * Registry-source tests, run with `node tests/source.test.mjs`.
 *
 * Covers the three modes, the auto probe (timing, unreachable and cached
 * choices), and the small normalization helpers the settings page relies on.
 */
import assert from 'node:assert/strict'
import {
  registryOrder, probeRegistry, normalizeSource, normalizeToggle,
  normalizeRegistryUrl, registryLabel, resetRegistryProbeCache,
  OFFICIAL_REGISTRY, MIRROR_REGISTRY,
} from '../source.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const official = 'https://official.example.test'
const mirror = 'https://mirror.example.test'

function fakeFetch(options = {}) {
  const delays = options.delays || {}
  const fail = new Set(options.fail || [])
  const calls = []
  const impl = async (url) => {
    const registry = String(url).replace(/\/-\/ping$/, '')
    calls.push(registry)
    if (fail.has(registry)) throw new Error('unreachable')
    await sleep(delays[registry] ?? 0)
    return { ok: true, status: 200, text: async () => '{}' }
  }
  return { impl, calls }
}

/* 1. normalization */
assert.equal(normalizeSource('OFFICIAL'), 'official')
assert.equal(normalizeSource('mirror'), 'mirror')
assert.equal(normalizeSource('nonsense'), 'auto')
assert.equal(normalizeSource(undefined), 'auto')
assert.equal(normalizeToggle(undefined, true), true)
assert.equal(normalizeToggle('false', true), false)
assert.equal(normalizeToggle('0', true), false)
assert.equal(normalizeToggle('on', false), true)
assert.equal(normalizeToggle(true, false), true)
assert.equal(normalizeRegistryUrl('https://registry.example.test///'), 'https://registry.example.test')
assert.equal(normalizeRegistryUrl('file:///x', 'fallback'), 'fallback')
assert.equal(registryLabel(OFFICIAL_REGISTRY), 'npm 官方源')
assert.equal(registryLabel(MIRROR_REGISTRY), 'npmmirror 镜像源')

/* 2. explicit modes never probe and never silently fall back */
resetRegistryProbeCache()
const { impl: neverUsed, calls: unusedCalls } = fakeFetch({ fail: [official, mirror] })
let order = await registryOrder({ source: 'official', official, mirror, fetchImpl: neverUsed })
assert.deepEqual(order.order, [official])
assert.equal(order.probe, null)
order = await registryOrder({ source: 'mirror', official, mirror, fetchImpl: neverUsed })
assert.deepEqual(order.order, [mirror])
assert.equal(unusedCalls.length, 0, 'explicit modes must not probe')

/* 3. auto prefers the faster registry */
resetRegistryProbeCache()
let fake = fakeFetch({ delays: { [official]: 60, [mirror]: 5 } })
order = await registryOrder({ source: 'auto', official, mirror, fetchImpl: fake.impl })
assert.equal(order.mode, 'auto')
assert.equal(order.chosen, mirror)
assert.deepEqual(order.order, [mirror, official])
assert.equal(order.probe.official.ok, true)
assert.equal(order.probe.mirror.ok, true)

resetRegistryProbeCache()
fake = fakeFetch({ delays: { [official]: 5, [mirror]: 60 } })
order = await registryOrder({ source: 'auto', official, mirror, fetchImpl: fake.impl })
assert.equal(order.chosen, official)

/* 4. auto falls back when one registry is unreachable */
resetRegistryProbeCache()
fake = fakeFetch({ delays: { [mirror]: 5 }, fail: [official] })
order = await registryOrder({ source: 'auto', official, mirror, fetchImpl: fake.impl })
assert.deepEqual(order.order, [mirror, official])
assert.equal(order.probe.official.ok, false)

resetRegistryProbeCache()
fake = fakeFetch({ delays: { [official]: 5 }, fail: [mirror] })
order = await registryOrder({ source: 'auto', official, mirror, fetchImpl: fake.impl })
assert.deepEqual(order.order, [official, mirror])
assert.equal(order.probe.mirror.ok, false)

/* 5. auto caches its choice for the TTL and probes again after it */
resetRegistryProbeCache()
fake = fakeFetch({ delays: { [official]: 5, [mirror]: 30 } })
let clock = 1000
const cached = await registryOrder({ source: 'auto', official, mirror, fetchImpl: fake.impl, clock: () => clock, cacheTtlMs: 5000 })
assert.equal(cached.chosen, official)
assert.equal(cached.cached, false)
assert.equal(fake.calls.length, 2)
const reused = await registryOrder({ source: 'auto', official, mirror, fetchImpl: fake.impl, clock: () => clock + 100, cacheTtlMs: 5000 })
assert.equal(reused.cached, true)
assert.deepEqual(reused.order, cached.order)
assert.equal(fake.calls.length, 2, 'a cached choice must not probe again')
clock += 6000
const reProbed = await registryOrder({ source: 'auto', official, mirror, fetchImpl: fake.impl, clock: () => clock, cacheTtlMs: 5000 })
assert.equal(reProbed.cached, false)
assert.equal(fake.calls.length, 4, 'an expired choice must probe again')

/* 6. a probe that times out is reported as unreachable, never thrown */
resetRegistryProbeCache()
const hanging = (url) => new Promise((resolve, reject) => {
  setTimeout(() => reject(new Error('the request timed out')), 30)
})
const timedOut = await probeRegistry(official, { fetchImpl: hanging, timeoutMs: 10 })
assert.equal(timedOut.ok, false)
assert.match(String(timedOut.error && timedOut.error.message), /timed out/i)

console.log('ok source: modes, auto probe, fallback order, cache TTL, probe timeout, normalization')
