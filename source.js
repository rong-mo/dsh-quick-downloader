/**
 * dsh-quick-downloader — which npm registry a download should ask first.
 *
 * Three modes, chosen in the settings page:
 *   official — npm's own registry only.
 *   mirror   — npmmirror only (faster in mainland China).
 *   auto     — send one test packet to both, ask the faster one first and the
 *              other as fallback.
 *
 * The test packet is a plain HTTPS `/-/ping`. Both links get their packet at
 * the same time, and the answer is judged by one rule rather than by a fixed
 * stopwatch:
 *
 *   the baseline is the SLOWEST packet that came back;
 *   a packet still missing more than 5 s after that baseline counts as lost
 *   — it is aborted and reported as unreachable instead of stalling the check.
 *
 * A lost packet therefore never hangs an install: the 5 s window is measured
 * from real answers, not from a guess.
 */

export const OFFICIAL_REGISTRY = 'https://registry.npmjs.org'
export const MIRROR_REGISTRY = 'https://registry.npmmirror.com'
export const SOURCE_MODES = ['official', 'mirror', 'auto']
export const DEFAULT_SOURCE = 'auto'

const PROBE_PATH = '/-/ping'
/** Hard per-packet deadline: the loss rule normally decides long before this. */
const PROBE_TIMEOUT_MS = 10000
/** A packet still missing this long after the slowest answer is lost. */
export const LOSS_WINDOW_MS = 5000
const CACHE_TTL_MS = 5 * 60 * 1000

/** Cached auto choice: `official|mirror` → order plus probe facts. */
const probeCache = new Map()

/** Strip trailing slashes so callers can append `/<package>`. */
export function normalizeRegistryUrl(value, fallback = '') {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!/^https?:\/\//i.test(text)) return fallback
  return text.replace(/\/+$/, '')
}

/** Read a source mode, falling back to `auto` for anything unknown. */
export function normalizeSource(value) {
  const text = String(value ?? '').trim().toLowerCase()
  return SOURCE_MODES.includes(text) ? text : DEFAULT_SOURCE
}

/** A boolean setting where only an explicit `false`/`0`/`off` turns it off. */
export function normalizeToggle(value, fallback = true) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  const text = String(value).trim().toLowerCase()
  if (['false', '0', 'off', 'no', 'disabled'].includes(text)) return false
  if (['true', '1', 'on', 'yes', 'enabled'].includes(text)) return true
  return fallback
}

/** Human label for a registry URL, used by the settings page. */
export function registryLabel(registry) {
  const normalized = normalizeRegistryUrl(registry)
  if (normalized === OFFICIAL_REGISTRY) return 'npm 官方源'
  if (normalized === MIRROR_REGISTRY) return 'npmmirror 镜像源'
  return normalized || '未知源'
}

/**
 * Measure how quickly one registry answers its test packet.
 * Never throws: an unreachable registry is `{ ok: false, ms }`.
 */
export async function probeRegistry(registry, options = {}) {
  const base = normalizeRegistryUrl(registry)
  if (!base) return { ok: false, ms: 0, status: 0, lost: false }
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : PROBE_TIMEOUT_MS
  const started = Date.now()
  try {
    const response = await fetchImpl(`${base}${PROBE_PATH}`, {
      headers: { accept: 'application/json', 'user-agent': 'dsh-quick-downloader' },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
    })
    const ms = Date.now() - started
    try { await response.text() } catch { /* body is irrelevant, only reachability is */ }
    return { ok: response.ok === true, ms, status: response.status, lost: false }
  } catch (error) {
    return { ok: false, ms: Date.now() - started, status: 0, lost: false, error }
  }
}

/**
 * Send one test packet to every link at once and judge the answers.
 *
 * Every link gets exactly one packet, fired simultaneously. The baseline is
 * the slowest packet that came back; a packet still missing
 * `baseline + lossWindowMs` is declared lost and aborted, so one dead link
 * cannot hold the whole check hostage.
 *
 * @param registries - the links to test, in display order.
 * @param options - `fetchImpl`, `timeoutMs` (per-packet cap),
 *   `lossWindowMs` (default 5 s) and `onSettle(index, packet)`.
 * @returns one packet per link, in the same order. Never rejects.
 */
export async function probeBattle(registries, options = {}) {
  const links = Array.isArray(registries) ? registries.slice() : []
  if (links.length === 0) return []
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : PROBE_TIMEOUT_MS
  const lossWindowMs = Number.isFinite(options.lossWindowMs) && options.lossWindowMs >= 0 ? options.lossWindowMs : LOSS_WINDOW_MS
  const onSettle = typeof options.onSettle === 'function' ? options.onSettle : () => {}
  const started = Date.now()
  const settled = new Array(links.length).fill(null)
  const lostWaiters = new Array(links.length).fill(null)
  const controllers = new Array(links.length).fill(null)
  let baselineMs = 0
  let pending = links.length
  let resolveAll = null
  const allSettled = new Promise((resolve) => { resolveAll = resolve })

  const finish = (index, packet) => {
    if (settled[index]) return
    settled[index] = packet
    pending -= 1
    if (packet && packet.ok === true && packet.ms > baselineMs) baselineMs = packet.ms
    if (pending === 0) resolveAll()
    onSettle(index, packet)
  }

  const run = async (index) => {
    const controller = new AbortController()
    controllers[index] = controller
    const base = normalizeRegistryUrl(links[index])
    const packetStarted = Date.now()
    if (!base) {
      finish(index, { ok: false, ms: 0, status: 0, lost: false })
      return
    }
    let abandoned
    const abandonSignal = new Promise((resolve) => { abandoned = resolve })
    lostWaiters[index] = abandoned
    const ask = (async () => {
      try {
        const response = await fetchImpl(`${base}${PROBE_PATH}`, {
          headers: { accept: 'application/json', 'user-agent': 'dsh-quick-downloader' },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
          redirect: 'follow',
        })
        const ms = Date.now() - packetStarted
        try { await response.text() } catch { /* only reachability matters */ }
        finish(index, { ok: response.ok === true, ms, status: response.status, lost: controller.signal.aborted })
      } catch (error) {
        finish(index, { ok: false, ms: Date.now() - packetStarted, status: 0, lost: controller.signal.aborted, error })
      }
    })()
    /* A packet declared lost is abandoned here: a connection that ignores the
       abort must not keep this call (and the check behind it) waiting. */
    await Promise.race([ask, abandonSignal])
  }

  /* The judge: once a packet has come back, anything still missing five
     seconds behind it is lost — abort it instead of waiting for the cap. */
  const ticker = setInterval(() => {
    if (baselineMs <= 0) return
    const elapsed = Date.now() - started
    if (elapsed <= baselineMs + lossWindowMs) return
    for (let index = 0; index < links.length; index += 1) {
      if (settled[index]) continue
      try { controllers[index]?.abort() } catch { /* already gone */ }
      finish(index, { ok: false, ms: elapsed, status: 0, lost: true })
      try { lostWaiters[index]?.() } catch { /* ignore */ }
    }
  }, 100)

  const running = links.map((_, index) => run(index))
  await allSettled
  clearInterval(ticker)
  await Promise.allSettled(running)
  return settled
}

function probeFacts(probe) {
  const packet = probe || {}
  return { ok: packet.ok === true, ms: packet.ms || 0, status: packet.status || 0, lost: packet.lost === true }
}

function cachedResult(entry) {
  return {
    mode: entry.mode,
    order: [...entry.order],
    chosen: entry.order[0],
    probe: entry.probe,
    cached: true,
  }
}

/** Order by the judged packets: every link that answered before the lost ones, fastest first. */
function orderOf(official, mirror, probes) {
  const entries = [
    { registry: official, packet: probes[0] || { ok: false, ms: 0 } },
    { registry: mirror, packet: probes[1] || { ok: false, ms: 0 } },
  ]
  entries.sort((left, right) => {
    if (left.packet.ok !== right.packet.ok) return left.packet.ok ? -1 : 1
    return (left.packet.ms || 0) - (right.packet.ms || 0)
  })
  return entries.map((entry) => entry.registry)
}

/**
 * The registries to ask, in order.
 * `official`/`mirror` are single-registry choices (no silent fallback);
 * `auto` tests both links and asks the faster one first, the other second.
 *
 * With `firstAnswer`, the call returns as soon as the first link answers
 * ("the winner is known, keep testing in the background"): that is what makes
 * a check feel instant instead of waiting for the slowest link. The returned
 * `settled` promise carries the final order and fills the cache.
 *
 * @returns {{ mode: string, order: string[], chosen: string, probe: object|null }}
 */
export async function registryOrder(options = {}) {
  const mode = normalizeSource(options.source)
  const official = normalizeRegistryUrl(options.official, OFFICIAL_REGISTRY)
  const mirror = normalizeRegistryUrl(options.mirror, MIRROR_REGISTRY)
  if (mode === 'official') return { mode, order: [official], chosen: official, probe: null }
  if (mode === 'mirror') return { mode, order: [mirror], chosen: mirror, probe: null }
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : PROBE_TIMEOUT_MS
  const ttl = Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs >= 0 ? options.cacheTtlMs : CACHE_TTL_MS
  const clock = typeof options.clock === 'function' ? options.clock : Date.now
  const key = `${official}|${mirror}`
  const now = clock()
  const cached = probeCache.get(key)
  if (cached && cached.expiresAt > now) return cachedResult(cached)

  let notify = null
  const firstAnswer = new Promise((resolve) => { notify = resolve })
  const battle = probeBattle([official, mirror], {
    fetchImpl,
    timeoutMs,
    lossWindowMs: options.lossWindowMs,
    onSettle: (index, packet) => { if (packet && packet.ok === true) notify(index) },
  })

  if (options.firstAnswer === true) {
    /* Return the moment one link answers, but never before we know something
       did: the finished battle still fills the cache and refines the order. */
    const winner = await Promise.race([
      firstAnswer,
      battle.then(() => -1),
    ])
    const settledOrder = battle.then((probes) => {
      const order = orderOf(official, mirror, probes)
      const result = { mode, order, chosen: order[0], probe: { official: probeFacts(probes[0]), mirror: probeFacts(probes[1]) }, cached: false }
      if (ttl > 0) probeCache.set(key, { ...result, expiresAt: clock() + ttl })
      return result
    })
    if (winner === -1) {
      const finished = await settledOrder
      return finished
    }
    const order = winner === 0 ? [official, mirror] : [mirror, official]
    if (typeof settledOrder.catch === 'function') settledOrder.catch(() => {})
    return { mode, order, chosen: order[0], probe: null, cached: false, pending: true, settled: settledOrder }
  }

  const probes = await battle
  const order = orderOf(official, mirror, probes)
  const result = {
    mode,
    order,
    chosen: order[0],
    probe: { official: probeFacts(probes[0]), mirror: probeFacts(probes[1]) },
    cached: false,
  }
  if (ttl > 0) probeCache.set(key, { ...result, expiresAt: now + ttl })
  return result
}

export function resetRegistryProbeCache() {
  probeCache.clear()
}