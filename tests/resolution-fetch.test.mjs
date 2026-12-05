import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { createResolutionFetch, curlFetch } from '../resolution-fetch.js'

const server = http.createServer((req, res) => {
  if (req.url === '/redirect') {
    res.writeHead(302, { location: '/body' }); res.end(); return
  }
  if (req.url === '/slow') { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('waiting'); return }
  if (req.url === '/missing') { res.writeHead(404); res.end('missing'); return }
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': '17' })
  if (req.method === 'HEAD') { res.end(); return }
  res.end('{"files":[1,2,3]}')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = 'http://127.0.0.1:' + server.address().port
try {
  const direct = createResolutionFetch(() => ({ proxyMode: 'off' }), { resolveProxyImpl: async () => ({ proxy: null }) })
  assert.deepEqual(await (await direct(base + '/body')).json(), { files: [1, 2, 3] })
  const streamed = await curlFetch(base + '/body')
  assert.equal(streamed.headers.get('content-type'), 'application/json')
  assert.deepEqual(await streamed.json(), { files: [1, 2, 3] })
  const redirected = await curlFetch(base + '/redirect')
  assert.equal(redirected.url, base + '/body', 'resolved direct links use the effective URL')
  assert.equal(redirected.redirected, true)
  assert.deepEqual(await redirected.json(), { files: [1, 2, 3] })
  const missing = await curlFetch(base + '/missing')
  assert.equal(missing.status, 404, 'HTTP error bodies/statuses are returned to the resolver')
  assert.equal(await missing.text(), 'missing')
  const head = await curlFetch(base + '/body', { method: 'HEAD' })
  assert.equal(head.body, null)
  assert.equal(head.headers.get('content-length'), '17')
  const slow = await curlFetch(base + '/slow', {}, { timeoutMs: 400 })
  await assert.rejects(() => slow.text(), error => error.code === 'RESOLVE_TIMEOUT')
  const abort = new AbortController()
  const cancelable = await curlFetch(base + '/slow', { signal: abort.signal })
  abort.abort()
  await assert.rejects(() => cancelable.text(), error => error.name === 'AbortError')
  const cancelBody = await curlFetch(base + '/slow')
  await cancelBody.body.cancel()

  // Use the local server as a real HTTP proxy: an absolute request target proves
  // --proxy was applied, rather than bypassed by inherited NO_PROXY settings.
  let proxyTarget = ''
  const proxy = http.createServer((req, res) => {
    proxyTarget = req.url
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('proxied')
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  try {
    const transport = createResolutionFetch(() => ({ trustCa: false }), {
      resolveProxyImpl: async () => ({ proxy: 'http://127.0.0.1:' + proxy.address().port }),
      fetchImpl: async () => { throw new Error('must not silently bypass a configured proxy') },
    })
    const viaProxy = await transport('http://example.test/a.bin')
    assert.equal(await viaProxy.text(), 'proxied')
    assert.equal(proxyTarget, 'http://example.test/a.bin')
  } finally { proxy.closeAllConnections(); await new Promise(resolve => proxy.close(resolve)) }
  console.log('ok resolution fetch: native/curl streams, effective redirect URL, HTTP errors, HEAD, deadline, abort/cancel, actual proxy routing')
} finally {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}
