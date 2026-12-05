/**
 * dsh-quick-downloader — find a way out when GitHub is unreachable.
 *
 * The device may already have a VPN or a local proxy client (Clash, v2ray,
 * Surge…). Before telling the user "cannot reach GitHub", the installer asks
 * this module for a route:
 *
 *   1. proxy environment variables (HTTP_PROXY / HTTPS_PROXY / ALL_PROXY);
 *   2. the usual local proxy ports of common clients, verified with a real
 *      CONNECT (HTTP) or SOCKS5 handshake against api.github.com:443;
 *   3. an active VPN interface (tun, ppp, wg, utun …), which means plain
 *      traffic already goes through the tunnel.
 *
 * Nothing here changes system settings: a discovered proxy is only handed to
 * our own curl/git child processes, so it cannot break other apps.
 */
import net from 'node:net'
import os from 'node:os'

export const PROXY_MODES = ['auto', 'off', 'manual']
export const DEFAULT_PROXY_MODE = 'auto'

/** Ports local proxy clients usually listen on (Clash, v2rayN, Surge, …). */
const COMMON_PORTS = [7890, 7891, 7892, 7893, 1080, 1081, 10808, 10809, 8889, 8118, 8080, 6152, 20171, 20172,
  /* Clash Verge / SteamTools / v2ray random high ports seen on this device */
  8787, 8868, 8888, 26501, 18255]
const TEST_HOST = 'api.github.com'
const TEST_PORT = 443
const DEFAULT_TIMEOUT_MS = 1200
const VPN_INTERFACE = /^(?:tun|tap|ppp|wg|utun|ipsec|clash|vpn|zt|tailscale|nebula)/i

/** Normalize `host:port`, `http://…`, `socks5://…` into a proxy URL, or ''. */
export function normalizeProxy(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) return ''
  const withScheme = /^[a-z0-9+.-]+:\/\//i.test(text) ? text : `http://${text}`
  try {
    const url = new URL(withScheme)
    const scheme = url.protocol.replace(':', '').toLowerCase()
    if (!['http', 'https', 'socks', 'socks5', 'socks5h'].includes(scheme)) return ''
    if (!url.hostname || !url.port) return ''
    return `${scheme === 'socks' ? 'socks5' : scheme}://${url.hostname}:${url.port}`
  } catch {
    return ''
  }
}

export function normalizeProxyMode(value) {
  const text = String(value ?? '').trim().toLowerCase()
  return PROXY_MODES.includes(text) ? text : DEFAULT_PROXY_MODE
}

/** Environment variables that describe a proxy, in priority order. */
function envProxies() {
  const found = []
  const push = (raw, source) => {
    const proxy = normalizeProxy(raw)
    if (proxy && !found.some((row) => row.url === proxy)) found.push({ url: proxy, source })
  }
  for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    if (process.env[name]) push(process.env[name], name)
  }
  return found
}

function socketProbe(host, port, timeoutMs, onConnect) {
  return new Promise((resolve) => {
    let settled = false
    let socket
    /* `socket.setTimeout` only fires while connected: a SYN that is silently
       dropped (a port in a half-open state) would hang here forever, and the
       whole proxy scan with it. A hard deadline is the only reliable bound. */
    const deadline = setTimeout(() => finish(false), timeoutMs)
    if (typeof deadline.unref === 'function') deadline.unref()
    const finish = (ok) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      try { socket?.destroy() } catch { /* ignore */ }
      resolve(ok)
    }
    try {
      socket = net.connect({ host, port })
    } catch {
      finish(false)
      return
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.on('error', () => finish(false))
    socket.on('close', () => finish(false))
    socket.on('connect', () => onConnect(socket, finish))
  })
}

/** Verify an HTTP proxy with a real CONNECT to GitHub's API host. */
export function testHttpProxy(host, port, options = {}) {
  const timeoutMs = Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS
  return socketProbe(host, port, timeoutMs, (socket, finish) => {
    const target = `${TEST_HOST}:${TEST_PORT}`
    let buffer = ''
    socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Connection: keep-alive\r\n\r\n`)
    socket.on('data', (chunk) => {
      buffer += String(chunk)
      if (buffer.includes('\r\n')) finish(/^HTTP\/1\.[01] 200\b/.test(buffer))
    })
  })
}

/** Verify a SOCKS5 proxy by opening a CONNECT tunnel to GitHub's API host. */
export function testSocks5Proxy(host, port, options = {}) {
  const timeoutMs = Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS
  return socketProbe(host, port, timeoutMs, (socket, finish) => {
    let stage = 0
    socket.write(Buffer.from([0x05, 0x01, 0x00]))
    socket.on('data', (chunk) => {
      if (stage === 0) {
        if (chunk[0] !== 0x05 || chunk[1] !== 0x00) {
          finish(false)
          return
        }
        const name = Buffer.from(TEST_HOST)
        const request = Buffer.concat([
          Buffer.from([0x05, 0x01, 0x00, 0x03, name.length]),
          name,
          Buffer.from([(TEST_PORT >> 8) & 0xff, TEST_PORT & 0xff]),
        ])
        stage = 1
        socket.write(request)
        return
      }
      finish(chunk[0] === 0x05 && chunk[1] === 0x00)
    })
  })
}

/** Probe one host:port as HTTP first, then SOCKS5 (Clash's mixed port serves both). */
async function probeEndpoint(host, port, options = {}) {
  const timeoutMs = Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS
  const started = Date.now()
  if (await testHttpProxy(host, port, { timeoutMs })) {
    return { url: `http://${host}:${port}`, kind: 'http', ms: Date.now() - started }
  }
  const socksStarted = Date.now()
  if (await testSocks5Proxy(host, port, { timeoutMs })) {
    return { url: `socks5://${host}:${port}`, kind: 'socks5', ms: Date.now() - socksStarted }
  }
  return null
}

/** Interfaces that look like a VPN tunnel and are up. */
export function vpnInterfaces() {
  const names = []
  try {
    for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
      if (!VPN_INTERFACE.test(name)) continue
      if (!Array.isArray(addresses) || addresses.length === 0) continue
      names.push(name)
    }
  } catch { /* no interfaces: no VPN */ }
  return names
}

/** Every proxy we can find and verify, fastest first. Never throws. */
export async function detectProxies(options = {}) {
  const timeoutMs = Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS
  const discovered = []
  for (const entry of envProxies()) {
    const parsed = new URL(entry.url)
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
    const socksLike = /^socks/.test(parsed.protocol.replace(':', ''))
    const started = Date.now()
    const ok = socksLike
      ? await testSocks5Proxy(parsed.hostname, port, { timeoutMs })
      : await testHttpProxy(parsed.hostname, port, { timeoutMs })
    if (ok) discovered.push({ ...entry, kind: socksLike ? 'socks5' : 'http', ms: Date.now() - started })
  }
  const ports = Array.isArray(options.ports) && options.ports.length ? options.ports : COMMON_PORTS
  const scanned = await Promise.all(ports.map((port) => probeEndpoint('127.0.0.1', port, { timeoutMs })))
  for (const hit of scanned) {
    if (!hit) continue
    if (!discovered.some((row) => row.url === hit.url)) discovered.push({ ...hit, source: 'local-port' })
  }
  discovered.sort((a, b) => a.ms - b.ms)
  return discovered
}

/** Short-lived cache so a page refresh does not re-probe every port. */
let cache = { key: '', at: 0, value: null }

/** Forget the cached probe (settings changed, or a retry should re-detect). */
export function resetProxyCache() {
  cache = { key: '', at: 0, value: null }
}

/**
 * Pick the proxy to use for GitHub work.
 *
 * @param settings - `{proxyMode, proxy}` from the downloader settings; a
 *   manual proxy is used as-is (no verification, the user asked for it).
 * @returns `{proxy, source, candidates, vpn, checked}` — `proxy` may be null.
 */
export async function resolveProxy(settings = {}, options = {}) {
  const mode = normalizeProxyMode(settings.proxyMode)
  const manual = normalizeProxy(settings.proxy)
  const vpn = vpnInterfaces()
  if (mode === 'off') return { proxy: null, source: 'off', candidates: [], vpn, checked: Date.now() }
  if (mode === 'manual') {
    return { proxy: manual || null, source: manual ? 'manual' : 'manual-empty', candidates: manual ? [{ url: manual, source: 'manual' }] : [], vpn, checked: Date.now() }
  }
  const ttl = Number.isFinite(options.cacheTtlMs) ? options.cacheTtlMs : 60_000
  const key = `auto|${(options.ports || []).join(',')}`
  const now = Date.now()
  if (ttl > 0 && cache.value && cache.key === key && now - cache.at < ttl) return { ...cache.value, cached: true }
  const candidates = await detectProxies(options)
  const value = {
    proxy: candidates.length ? candidates[0].url : null,
    /* No local proxy but a tunnel is up: traffic is already routed through the
       VPN, so "no proxy" is a real route, not a dead end. */
    source: candidates.length ? candidates[0].source || 'detected' : (vpn.length ? 'vpn' : 'none'),
    candidates,
    vpn,
    checked: Date.now(),
  }
  if (ttl > 0) cache = { key, at: now, value }
  return value
}

/** Child-process env that makes git/curl use one proxy. */
export function proxyEnv(proxy, base = process.env) {
  const env = { ...base }
  if (!proxy) return env
  env.http_proxy = proxy
  env.https_proxy = proxy
  env.HTTP_PROXY = proxy
  env.HTTPS_PROXY = proxy
  if (/^socks/i.test(proxy)) env.ALL_PROXY = proxy.replace(/^socks:/, 'socks5:')
  return env
}

/* ------------------------------------------------------------- downloads */

/**
 * Download a URL through one proxy with `curl`, which (unlike Node's fetch)
 * speaks HTTP/SOCKS proxies natively. `-C -` resumes, so this is a single
 * stream and no `Range` fan-out: it is the fallback route, not the fast one.
 *
 * @returns `{ok, path, status, bytes, error, timedOut}` — never throws.
 */
export async function fetchThroughProxy({ url, file, proxy, caBundle, timeoutMs = 5 * 60 * 1000, runProcessImpl, onProgress } = {}) {
  /* `runProcess` comes from the caller: installer.js imports this module, so
     importing it back here would be a cycle. */
  if (typeof runProcessImpl !== 'function') return { ok: false, status: 0, bytes: 0, error: 'NO_RUNNER' }
  const run = runProcessImpl
  const env = caEnv(caBundle, proxyEnv(proxy))
  const args = ['-sS', '-L', '--fail', '--connect-timeout', '20', '--max-time', String(Math.ceil(timeoutMs / 1000)), '-o', file]
  /* A VPN that decrypts HTTPS also breaks curl unless it trusts its CA. */
  if (caBundle) args.push('--cacert', caBundle)
  if (proxy) args.push('--proxy', proxy)
  args.push(url)
  const report = typeof onProgress === 'function' ? onProgress : () => {}
  report({ text: 'proxy' })
  const result = await run('curl', args, { timeoutMs, env })
  if (result.error && result.error.code === 'ENOENT') return { ok: false, status: 0, bytes: 0, error: 'CURL_MISSING' }
  if (result.timedOut) return { ok: false, status: 0, bytes: 0, error: 'TIMEOUT', timedOut: true }
  if (result.code !== 0) return { ok: false, status: 0, bytes: 0, error: tailText(result.stderr || result.stdout || `curl exited with ${result.code}`) }
  return { ok: true, path: file, status: 0, bytes: 0 }
}

function tailText(value, max = 400) {
  const text = String(value || '').trim().replace(/\s+/g, ' ')
  return text.length > max ? text.slice(-max) : text
}


/* ------------------------------------------------------- TLS trust for CLI */

/**
 * Environment for `git`/`curl` children so they verify against the device
 * store as well. A VPN that decrypts HTTPS breaks these two exactly like it
 * breaks Node, and the fix is the same CA bundle.
 */
export function caEnv(bundle, base = process.env) {
  const env = { ...base }
  if (bundle) {
    env.GIT_SSL_CAINFO = bundle
    env.SSL_CERT_FILE = bundle
    env.CURL_CA_BUNDLE = bundle
  }
  return env
}
