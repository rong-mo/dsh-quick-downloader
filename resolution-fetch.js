/** Fetch-compatible transport for file discovery: device CA trust + proxy/VPN. */
import { spawn } from 'node:child_process'
import { DownloadError, errorFromUnknown } from './errors.js'
import { resolveProxy, caEnv, proxyEnv } from './network.js'
import { caBundlePath } from './trust.js'

const HEADER_LIMIT = 64 * 1024

export function createResolutionFetch(getSettings, options = {}) {
  const nativeFetch = options.fetchImpl || globalThis.fetch
  const resolveProxyImpl = options.resolveProxyImpl || resolveProxy
  return async (url, request = {}) => {
    request.signal?.throwIfAborted()
    const settings = typeof getSettings === 'function' ? getSettings() : {}
    const route = await resolveProxyImpl(settings, { timeoutMs: 350 })
    // A timed-out caller may have abandoned discovery while port probes ran.
    request.signal?.throwIfAborted()
    if (!route.proxy) return nativeFetch(url, request)
    return curlFetch(url, request, {
      proxy: route.proxy,
      caBundle: settings.trustCa === false ? '' : caBundlePath(),
      spawnImpl: options.spawnImpl,
      timeoutMs: options.timeoutMs,
    })
  }
}

/** Stream curl's FINAL response instead of downloading a file just to list it. */
export function curlFetch(rawUrl, request = {}, options = {}) {
  const parsed = new URL(rawUrl)
  if (!['http:', 'https:'].includes(parsed.protocol)) return Promise.reject(new DownloadError('BAD_URL'))
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 12000
  const method = request.method || 'GET'
  if (!['GET', 'HEAD'].includes(method)) return Promise.reject(new DownloadError('BAD_ACTION', { action: method }))
  const args = ['--silent', '--show-error', '--no-buffer', '--location', '--include', '--suppress-connect-headers',
    '--proto', '=http,https', '--proto-redir', '=http,https', '--max-redirs', '10',
    '--connect-timeout', String(Math.max(1, Math.ceil(timeoutMs / 1000))),
    '--max-time', String(Math.max(1, Math.ceil(timeoutMs / 1000)))]
  if (method === 'HEAD') args.push('--head')
  if (options.proxy) args.push('--proxy', options.proxy, '--noproxy', '')
  if (options.caBundle) args.push('--cacert', options.caBundle)
  for (const [name, value] of new Headers(request.headers || {})) args.push('--header', name + ': ' + value)
  args.push(parsed.href)

  return new Promise((resolve, reject) => {
    let child
    let headerBytes = Buffer.alloc(0)
    let currentUrl = parsed.href
    let bodyController
    let responseReady = false
    let done = false
    let stderr = ''
    let timer
    const signal = request.signal
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const kill = () => {
      try { child?.kill('SIGKILL') } catch { /* already gone */ }
      child?.stdout?.destroy()
      child?.stderr?.destroy()
    }
    const fail = error => {
      if (done) return
      done = true
      cleanup()
      kill()
      if (responseReady) {
        try { bodyController?.error(error) } catch { /* canceled body */ }
      } else reject(error)
    }
    const onAbort = () => fail(signal.reason || new DOMException('Aborted', 'AbortError'))
    const emit = chunk => {
      if (!chunk.length || !bodyController || done) return
      bodyController.enqueue(new Uint8Array(chunk))
      if (bodyController.desiredSize <= 0) child.stdout.pause()
    }
    const openResponse = (status, headers) => {
      const body = method === 'HEAD' || status === 204 || status === 304 ? null : new ReadableStream({
        start(controller) { bodyController = controller },
        pull() { child?.stdout?.resume() },
        cancel() {
          if (done) return
          done = true
          cleanup()
          kill()
        },
      })
      const response = new Response(body, { status, headers })
      Object.defineProperty(response, 'url', { value: currentUrl })
      Object.defineProperty(response, 'redirected', { value: currentUrl !== parsed.href })
      responseReady = true
      resolve(response)
    }
    const onData = chunk => {
      if (done) return
      if (responseReady) { emit(chunk); return }
      headerBytes = Buffer.concat([headerBytes, chunk])
      while (!responseReady && !done) {
        let split = headerBytes.indexOf('\r\n\r\n')
        let separator = 4
        if (split < 0) { split = headerBytes.indexOf('\n\n'); separator = 2 }
        if (split < 0) {
          if (headerBytes.length > HEADER_LIMIT) fail(new DownloadError('NETWORK', {}, 'HTTP headers are too large'))
          return
        }
        if (split > HEADER_LIMIT) { fail(new DownloadError('NETWORK', {}, 'HTTP headers are too large')); return }
        const lines = headerBytes.subarray(0, split).toString('latin1').split(/\r?\n/)
        headerBytes = headerBytes.subarray(split + separator)
        const match = /^HTTP\/\S+\s+(\d{3})/.exec(lines.shift() || '')
        if (!match) { fail(new DownloadError('NETWORK', {}, 'Invalid proxy response headers')); return }
        const status = Number(match[1])
        const headers = new Headers()
        for (const line of lines) {
          const at = line.indexOf(':')
          if (at > 0) headers.append(line.slice(0, at).trim(), line.slice(at + 1).trim())
        }
        if (status >= 100 && status < 200) continue
        if ([301, 302, 303, 307, 308].includes(status) && headers.get('location')) {
          try { currentUrl = new URL(headers.get('location'), currentUrl).href } catch {
            fail(new DownloadError('BAD_URL')); return
          }
          continue
        }
        try { openResponse(status, headers) } catch (error) { fail(errorFromUnknown(error)); return }
        const firstBody = headerBytes
        headerBytes = Buffer.alloc(0)
        emit(firstBody)
      }
    }
    try {
      signal?.throwIfAborted()
      child = (options.spawnImpl || spawn)('curl', args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: caEnv(options.caBundle, proxyEnv(options.proxy)),
      })
    } catch (error) { reject(errorFromUnknown(error)); return }
    child.stdout.on('data', chunk => {
      try { onData(chunk) } catch (error) { fail(errorFromUnknown(error)) }
    })
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-1200) })
    child.on('error', error => fail(errorFromUnknown(error)))
    child.on('close', code => {
      if (done) return
      if (code !== 0) {
        const error = code === 28
          ? new DownloadError('RESOLVE_TIMEOUT', { seconds: Math.ceil(timeoutMs / 1000) })
          : errorFromUnknown(new Error(stderr || 'Proxy request failed'))
        fail(error)
        return
      }
      if (!responseReady) { fail(new DownloadError('NETWORK', {}, stderr || 'No HTTP response')); return }
      done = true
      cleanup()
      bodyController?.close()
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => fail(new DownloadError('RESOLVE_TIMEOUT', { seconds: Math.ceil(timeoutMs / 1000) })), timeoutMs)
    if (signal?.aborted) onAbort()
  })
}
