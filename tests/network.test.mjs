/**
 * Proxy discovery tests, run with `node tests/network.test.mjs`.
 *
 * Covers the parts that must never hang or lie: address normalization, an
 * HTTP CONNECT probe, a SOCKS5 handshake probe, the `off`/`manual` modes, the
 * short-lived cache, and VPN interface detection. Everything runs against
 * local stub servers, so no network is required.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import {
  normalizeProxy, normalizeProxyMode, testHttpProxy, testSocks5Proxy,
  resolveProxy, resetProxyCache, vpnInterfaces, proxyEnv,
} from '../network.js'

/* 1. normalization: scheme optional, sock→socks5, everything else refused */
assert.equal(normalizeProxy('127.0.0.1:7890'), 'http://127.0.0.1:7890')
assert.equal(normalizeProxy('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080')
assert.equal(normalizeProxy('socks://10.0.0.2:1080'), 'socks5://10.0.0.2:1080')
assert.equal(normalizeProxy('socks5h://10.0.0.2:1080'), 'socks5h://10.0.0.2:1080')
assert.equal(normalizeProxy('ftp://1.2.3.4:21'), '')
assert.equal(normalizeProxy('127.0.0.1'), '')
assert.equal(normalizeProxy(''), '')
assert.equal(normalizeProxyMode('manual'), 'manual')
assert.equal(normalizeProxyMode('nonsense'), 'auto')
assert.equal(normalizeProxyMode(undefined), 'auto')

/* 2. an HTTP proxy that answers CONNECT 200 is accepted; a silent one is not */
const httpProxy = http.createServer((req, res) => { res.writeHead(400); res.end() })
httpProxy.on('connect', (req, socket) => {
  socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
  socket.destroy()
})
await new Promise((resolve) => httpProxy.listen(0, '127.0.0.1', resolve))
const httpPort = httpProxy.address().port
assert.equal(await testHttpProxy('127.0.0.1', httpPort, { timeoutMs: 1500 }), true, 'CONNECT 200 must pass')

const deaf = net.createServer(() => {})
await new Promise((resolve) => deaf.listen(0, '127.0.0.1', resolve))
const deafPort = deaf.address().port
const started = Date.now()
assert.equal(await testHttpProxy('127.0.0.1', deafPort ?? 1, { timeoutMs: 400 }), false, 'a silent port must fail fast')
assert.ok(Date.now() - started < 3000, 'a silent port must not hang')
assert.equal(await testHttpProxy('127.0.0.1', 1, { timeoutMs: 300 }), false, 'a closed port must fail')

/* 3. a SOCKS5 proxy that accepts no-auth and CONNECT succeeds */
const socks = net.createServer((socket) => {
  socket.on('data', (chunk) => {
    if (chunk[0] === 0x05 && chunk[1] === 0x01) socket.write(Buffer.from([0x05, 0x00]))
    else socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
  })
})
await new Promise((resolve) => socks.listen(0, '127.0.0.1', resolve))
assert.equal(await testSocks5Proxy('127.0.0.1', socks.address().port, { timeoutMs: 1500 }), true, 'SOCKS5 CONNECT must pass')

/* 4. modes: off means no proxy, manual is used verbatim, auto is cached */
resetProxyCache()
const off = await resolveProxy({ proxyMode: 'off', proxy: '127.0.0.1:7890' })
assert.equal(off.proxy, null)
assert.equal(off.source, 'off')

const manual = await resolveProxy({ proxyMode: 'manual', proxy: '127.0.0.1:7890' })
assert.equal(manual.proxy, 'http://127.0.0.1:7890')
assert.equal(manual.source, 'manual')

const emptyManual = await resolveProxy({ proxyMode: 'manual', proxy: '' })
assert.equal(emptyManual.proxy, null)
assert.equal(emptyManual.source, 'manual-empty')

/* auto with an explicit port list: the stub HTTP proxy is found */
resetProxyCache()
const detected = await resolveProxy({ proxyMode: 'auto' }, { ports: [httpPort], timeoutMs: 800 })
assert.equal(detected.proxy, `http://127.0.0.1:${httpPort}`)
assert.equal(detected.candidates.length, 1)
const cached = await resolveProxy({ proxyMode: 'auto' }, { ports: [httpPort], timeoutMs: 800 })
assert.equal(cached.cached, true, 'a second lookup must reuse the probe result')

/* auto with nothing listening reports "none" instead of throwing */
resetProxyCache()
const nothing = await resolveProxy({ proxyMode: 'auto' }, { ports: [deafPort ?? 1, 2], timeoutMs: 300 })
assert.equal(nothing.proxy, null)
assert.ok(['none', 'vpn'].includes(nothing.source), 'no proxy is either none or a VPN')

/* 5. VPN interfaces: names only, never a throw */
assert.ok(Array.isArray(vpnInterfaces()))
for (const name of vpnInterfaces()) assert.equal(typeof name, 'string')

/* 6. child env carries the proxy in both cases (git/curl read either) */
const env = proxyEnv('http://127.0.0.1:7890', { PATH: '/bin' })
assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890')
assert.equal(env.https_proxy, 'http://127.0.0.1:7890')
assert.equal(env.PATH, '/bin')
assert.equal(proxyEnv('', { PATH: '/bin' }).HTTP_PROXY, undefined, 'no proxy means no env change')

httpProxy.close()
deaf.close()
socks.close()
console.log('ok network: normalization, CONNECT/SOCKS5 probes, off/manual/auto modes, cache, VPN list, child env')
