/**
 * The source probe's loss rule, and the per-link packet rule of a download.
 *
 * One test packet is a coin toss: a single lost first ranged GET reports a
 * latency far below reality, and the derived watchdog then trips on every
 * connection. Both places therefore send one packet per link and judge them
 * together:
 *
 *   baseline = the SLOWEST packet that came back;
 *   a packet still missing baseline + 5 s is lost — abandoned, never awaited.
 *
 * Run: node tests/probe-loss.test.mjs
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { probeBattle, registryOrder, resetRegistryProbeCache, LOSS_WINDOW_MS } from '../source.js'
import { probeLinks } from '../engine.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const jsonHeaders = { 'content-type': 'application/json' }

function answerAfter(delay, fail = false) {
  return async () => {
    if (fail) throw new Error('unreachable')
    await sleep(delay)
    return { ok: true, status: 200, text: async () => '{}', body: { cancel: async () => {} } }
  }
}

/* 1. the default window is the five seconds that were asked for. */
assert.equal(LOSS_WINDOW_MS, 5000)

/* 2. both packets answered: the baseline is the slower one and nothing is lost. */
{
  const battle = await probeBattle(['https://slow.test', 'https://fast.test'], {
    fetchImpl: async (url) => (String(url).includes('slow') ? answerAfter(120)() : answerAfter(5)()),
    lossWindowMs: 200,
  })
  assert.equal(battle[0].ok && battle[1].ok, true)
  assert.equal(battle[0].lost, false)
  assert.equal(battle[1].lost, false)
}

/* 3. one link never answers: it is declared lost just past the baseline window
      instead of holding the check for the hard cap. */
{
  const started = Date.now()
  const battle = await probeBattle(['https://answer.test', 'https://dead.test'], {
    fetchImpl: async (url) => {
      if (String(url).includes('dead')) return new Promise(() => {})  // never settles
      return answerAfter(40)()
    },
    lossWindowMs: 150,
    timeoutMs: 30000,
  })
  const elapsed = Date.now() - started
  assert.equal(battle[0].ok, true, 'the answering packet is not lost')
  assert.equal(battle[1].ok, false)
  assert.equal(battle[1].lost, true, 'the silent packet is declared lost')
  assert.ok(elapsed < 3000, `the loss rule must fire well before the hard cap, took ${elapsed} ms`)
}

/* 4. auto source order puts answered links first, fastest first, and says so. */
{
  resetRegistryProbeCache()
  const order = await registryOrder({
    source: 'auto',
    official: 'https://answer.test',
    mirror: 'https://dead.test',
    fetchImpl: async (url) => {
      if (String(url).includes('dead')) return new Promise(() => {})
      return answerAfter(20)()
    },
    lossWindowMs: 150,
    cacheTtlMs: 0,
  })
  assert.deepEqual(order.order, ['https://answer.test', 'https://dead.test'])
  assert.equal(order.probe.mirror.lost, true, 'the lost packet is reported as lost')
}

/* 5. firstAnswer returns as soon as one link answers, then settles the rest. */
{
  resetRegistryProbeCache()
  const started = Date.now()
  const order = await registryOrder({
    source: 'auto',
    official: 'https://answer.test',
    mirror: 'https://dead.test',
    fetchImpl: async (url) => {
      if (String(url).includes('dead')) return new Promise(() => {})
      return answerAfter(25)()
    },
    lossWindowMs: 150,
    firstAnswer: true,
    cacheTtlMs: 0,
  })
  const elapsed = Date.now() - started
  assert.equal(order.pending, true)
  assert.deepEqual(order.order, ['https://answer.test', 'https://dead.test'])
  assert.ok(elapsed < 200, `the first answer must end the wait, took ${elapsed} ms`)
  const settled = await order.settled
  assert.equal(settled.probe.mirror.lost, true, 'the background battle still finishes')
}

/* 6. a download sends one packet per connection and keeps the slowest answer. */
{
  const hits = []
  const server = http.createServer((req, res) => {
    const range = req.headers.range || ''
    const match = /bytes=(\d+)-(\d+)/.exec(range)
    if (!match) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '4', 'accept-ranges': 'bytes' })
      res.end('abcd')
      return
    }
    hits.push(range)
    /* The first two packets are slow, the rest answer at once: the slowest
       answer is what the budget must be built on. */
    const delay = hits.length <= 2 ? 120 : 5
    setTimeout(() => {
      res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-0/4', 'content-length': '1' })
      res.end('a')
    }, delay)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${server.address().port}/x.bin`
    const battle = await probeLinks(url, { count: 4, lossWindowMs: 400, timeoutMs: 5000 })
    assert.equal(battle.answered, 4, 'every connection sent its own packet')
    assert.ok(battle.latencyMs >= 110, `the slowest answer is the baseline, got ${battle.latencyMs} ms`)
    assert.equal(battle.lost, 0)
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
}

/* 7. a silent link in a download is lost, and the rest still measure. */
{
  let seen = 0
  const server = http.createServer((req, res) => {
    seen += 1
    if (seen === 2) return                 // never answers
    res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-0/4', 'content-length': '1' })
    res.end('a')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${server.address().port}/y.bin`
    const battle = await probeLinks(url, { count: 3, lossWindowMs: 200, timeoutMs: 30000 })
    assert.equal(battle.lost, 1, 'the silent link is declared lost')
    assert.equal(battle.answered, 2, 'the other two answered')
    assert.ok(battle.latencyMs > 0)
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
}

console.log('ok probe-loss: per-link test packets, slowest-answer baseline, 5 s loss rule, first-answer shortcut')
