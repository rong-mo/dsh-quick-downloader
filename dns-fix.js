/**
 * dsh-quick-downloader — repair DNS-poisoned download hosts.
 *
 * On some networks (this device included) raw.githubusercontent.com resolves to
 * 0.0.0.0, so every "download this file from a repository" link fails with a
 * bare connect error while github.com itself answers fine. Asking a public
 * DNS-over-HTTPS resolver for the real A records and pinning one address for
 * that host recovers the download without touching system DNS or other apps.
 *
 * Only provably broken hosts are touched: a host that resolves and connects
 * normally is never redirected, and a pin that stops answering is dropped.
 */
import dns from 'node:dns'

const DOH_ENDPOINTS = [
  'https://dns.alidns.com/resolve?name={host}&type=1',
  'https://doh.pub/dns-query?name={host}&type=A',
]
const POISONED = new Set(['0.0.0.0', '127.0.0.1', '::', '::1'])
/** Hosts seen poisoned in the wild; other hosts are repaired on demand too. */
export const WATCHED_HOSTS = /^(?:raw\.githubusercontent\.com|objects\.githubusercontent\.com|codeload\.github\.com|avatars\.githubusercontent\.com|github-releases\.githubusercontent\.com|gist\.githubusercontent\.com)$/i

const pinned = new Map()
let installed = false
let realLookup = null

export function isPoisoned(address) { return POISONED.has(String(address || '')) }
export function watchedHost(host) { return WATCHED_HOSTS.test(String(host || '')) }
export function pinnedHosts() { return [...pinned.entries()] }

/** Ask public DoH resolvers for real A records of one host. Never throws. */
export async function lookupOverDoH(host, { timeoutMs = 4000, fetchImpl = fetch } = {}) {
  for (const template of DOH_ENDPOINTS) {
    try {
      const response = await fetchImpl(template.replace('{host}', encodeURIComponent(host)), {
        headers: { accept: 'application/dns-json' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) continue
      const body = await response.json()
      const answers = Array.isArray(body && body.Answer) ? body.Answer : []
      const addresses = answers
        .filter((row) => row && row.type === 1 && /^\d+\.\d+\.\d+\.\d+$/.test(String(row.data || '')))
        .map((row) => String(row.data))
        .filter((address) => !isPoisoned(address))
      if (addresses.length) return [...new Set(addresses)]
    } catch { /* try the next resolver */ }
  }
  return []
}

/**
 * Raw-content fallbacks for a repository file whose CDN host is unusable.
 * Both answer with the file bytes and honour Range requests, so the engine can
 * keep downloading in parallel instead of degrading to one stream.
 */
export function rawFallbacks(host, pathname) {
  if (!/^raw\.githubusercontent\.com$/i.test(String(host || ''))) return []
  const match = /^\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/.exec(String(pathname || ''))
  if (!match) return []
  const [, owner, repo, rawRef, rest] = match
  /* The ref may arrive percent-encoded (a branch named feature/foo); decode it
     once before re-encoding so the query carries exactly one layer of escaping. */
  let ref = rawRef
  try { ref = decodeURIComponent(rawRef) } catch { /* keep the raw value */ }
  const encoded = rest.split('/').map(encodeURIComponent).join('/')
  return [
    'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo) +
      '/contents/' + encoded + '?ref=' + encodeURIComponent(ref),
  ]
}

/** A proxy mirror prefix that serves the same raw file (this device: ~2 KB/s). */
export const RAW_MIRROR = 'https://ghfast.top/'

/** Redirect only hosts we have pinned to the real A record we found. */
export function installDnsPin() {
  if (installed) return
  try {
    realLookup = dns.lookup
    dns.lookup = function patchedLookup(hostname, options, callback) {
      let opts = options
      let done = callback
      if (typeof opts === 'function') { done = opts; opts = {} }
      const address = pinned.get(String(hostname || '').toLowerCase())
      if (!address) return realLookup.call(dns, hostname, opts, done)
      if (opts && opts.all) return process.nextTick(() => done(null, [{ address, family: 4 }]))
      return process.nextTick(() => done(null, address, 4))
    }
    installed = true
  } catch { /* no dns support: keep the plain path */ }
}

/** Resolve a host the ordinary way; returns every address or []. */
function systemLookup(host) {
  return new Promise((resolve) => {
    try {
      (realLookup || dns.lookup).call(dns, host, { all: true }, (error, rows) => resolve(error ? [] : (rows || [])))
    } catch { resolve([]) }
  })
}

/**
 * Make sure one host is usable. `test` performs a real request and reports
 * whether it worked; the repair only runs after that failed AND the system
 * resolver looks poisoned, so a healthy host never pays for a DoH round trip.
 * @returns `{ ok, pinned, addresses }`
 */
export async function ensureReachable(host, { test, timeoutMs = 6000, fetchImpl = fetch } = {}) {
  const name = String(host || '').toLowerCase()
  if (!name) return { ok: false, pinned: false, addresses: [] }
  const probe = typeof test === 'function' ? test : null
  if (pinned.has(name)) {
    if (!probe || await probe().catch(() => false)) return { ok: true, pinned: true, addresses: [pinned.get(name)] }
    pinned.delete(name)
  }
  if (!probe || await probe().catch(() => false)) return { ok: true, pinned: false, addresses: [] }
  const addresses = await systemLookup(name)
  const suspicious = addresses.length === 0 || addresses.every((row) => isPoisoned(row.address))
  if (!suspicious) return { ok: false, pinned: false, addresses: addresses.map((row) => row.address) }
  const real = await lookupOverDoH(name, { timeoutMs, fetchImpl })
  for (const address of real) {
    pinned.set(name, address)
    installDnsPin()
    if (!probe || await probe().catch(() => false)) return { ok: true, pinned: true, addresses: [address] }
    pinned.delete(name)
  }
  return { ok: false, pinned: false, addresses: [] }
}

/** Forget every pin (tests, or a network change). */
export function resetDnsPin() {
  pinned.clear()
}
