/**
 * Shared fixtures for the INDEPENDENT adversarial audit of engine.js.
 *
 * Read-only with respect to engine.js: nothing in tests/audit/ modifies the
 * engine or the author's tests. Fixture servers are real local HTTP servers on
 * 127.0.0.1 with fault injection (range-ignoring, redirect, 5xx, truncation,
 * wrong Content-Range, chunked).
 */
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import { DownloaderEngine, checksumOfFileSync } from '../../engine.js'

export { fs, fsp, path, os, crypto, assert, DownloaderEngine, checksumOfFileSync }

export const KiB = 1024
export const MiB = 1024 * 1024

export function sha(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

export function randomData(size) {
  return crypto.randomBytes(size)
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export async function waitFor(predicate, { timeout = 20000, interval = 20, label = 'condition' } = {}) {
  const started = Date.now()
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() - started > timeout) throw new Error(`timeout after ${timeout}ms waiting for ${label}`)
    await sleep(interval)
  }
}

export function viewOf(engine, id) {
  return engine.snapshot().tasks.find((task) => task.id === id) || null
}

export async function waitStatus(engine, id, wanted, opts = {}) {
  const wantedSet = new Set(typeof wanted === 'string' ? [wanted] : wanted)
  return waitFor(() => {
    const view = viewOf(engine, id)
    return view && wantedSet.has(view.status) ? view : null
  }, { label: `status ${[...wantedSet].join('|')} of task ${id}`, ...opts })
}

/** Wait until the task reaches completed / failed / canceled / paused. */
export async function waitTerminal(engine, id, opts = {}) {
  return waitFor(() => {
    const view = viewOf(engine, id)
    return view && ['completed', 'failed', 'canceled', 'paused'].includes(view.status) ? view : null
  }, { label: `terminal status of task ${id}`, ...opts })
}

export async function waitDoneAtLeast(engine, id, bytes, opts = {}) {
  return waitFor(() => {
    const view = viewOf(engine, id)
    return view && view.done >= bytes ? view : null
  }, { label: `done >= ${bytes} of task ${id}`, ...opts })
}

/* ------------------------------------------------------------------ engines */

/**
 * Create an engine whose state/settings files live inside `directory` so each
 * case is fully isolated under os.tmpdir().
 */
export function newEngine(directory, options = {}) {
  fs.mkdirSync(directory, { recursive: true })
  const warnings = []
  const engine = new DownloaderEngine({
    dir: options.dir ?? directory,
    connections: options.connections ?? 8,
    maxTasks: options.maxTasks ?? 2,
    userAgent: 'dsh-quick-downloader-audit/1.0',
    stateFile: options.stateFile ?? path.join(directory, 'state.json'),
    settingsFile: options.settingsFile ?? path.join(directory, 'settings.json'),
    logger: { warn: (message) => warnings.push(String(message)), info() {} },
  })
  return { engine, warnings }
}

export async function makeTmpRoot(label) {
  return fsp.mkdtemp(path.join(os.tmpdir(), `dsh-dl-audit-${label}-`))
}

export async function hashOf(file) {
  return checksumOfFileSync(file)
}

/** plain description of a file used in failure messages */
export function describeFile(file) {
  try {
    const stat = fs.statSync(file)
    return `exists=true size=${stat.size} sha256=${stat.isFile() ? checksumOfFileSync(file) : 'n/a'}`
  } catch {
    return 'exists=false'
  }
}

export function listDir(dir) {
  try {
    return fs.readdirSync(dir).sort()
  } catch {
    return []
  }
}

/* --------------------------------------------------------- fixture servers */

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return server.address().port
}

function closeHttpServer(server) {
  return new Promise((resolve) => {
    try {
      server.closeAllConnections?.()
    } catch { /* ignore */ }
    try {
      server.close(() => resolve())
    } catch {
      resolve()
    }
  })
}

async function writeSlow(res, buffer, { throttle = 0, step = 16 * KiB } = {}) {
  if (res.destroyed) return
  if (!throttle) {
    res.end(buffer)
    return
  }
  for (let offset = 0; offset < buffer.length; offset += step) {
    if (res.destroyed) return
    res.write(buffer.subarray(offset, Math.min(buffer.length, offset + step)))
    await sleep(throttle)
  }
  if (!res.destroyed) res.end()
}

/**
 * Standard range-capable fixture.
 *
 * options:
 *   data / size            payload (default 256 KiB random)
 *   path                   URL path (default '/file.bin')
 *   disposition            Content-Disposition value
 *   contentType
 *   advertiseRanges        send `accept-ranges: bytes` on HEAD/206 (default true)
 *   ignoreRange            answer every GET with 200 + full body (range ignored)
 *   chunked                answer full-body 200 without content-length
 *   headNoLength           HEAD without content-length (chunked style)
 *   throttle / step        slow body writes (pause tests)
 *   onRequest(req,res,ctx) return true when handled
 *   onRange(start,end,res,ctx) return true when handled; fault injection
 */
export async function startServer(options = {}) {
  const data = options.data ?? crypto.randomBytes(options.size ?? 256 * KiB)
  const stats = {
    total: 0,
    heads: 0,
    rangeRequests: 0,
    ranges: [],
    statuses: {},
    concurrent: 0,
    maxConcurrent: 0,
    bodies: 0,
  }
  const noteStatus = (status) => {
    stats.statuses[status] = (stats.statuses[status] || 0) + 1
  }

  const server = http.createServer((req, res) => {
    stats.total += 1
    stats.concurrent += 1
    if (stats.concurrent > stats.maxConcurrent) stats.maxConcurrent = stats.concurrent
    let finished = false
    const done = () => {
      if (finished) return
      finished = true
      stats.concurrent -= 1
    }
    res.once('close', done)
    res.once('finish', done)

    const context = { data, stats, options }
    handle(req, res, context).catch(() => {
      try { res.destroy() } catch { /* ignore */ }
    })
  })

  async function handle(req, res, context) {
    const headers = { 'content-type': options.contentType || 'application/octet-stream' }
    if (options.disposition) headers['content-disposition'] = options.disposition
    if (options.advertiseRanges !== false) headers['accept-ranges'] = 'bytes'

    if (options.onRequest) {
      const handled = await options.onRequest(req, res, { ...context, headers, noteStatus })
      if (handled) return
    }

    if (req.method === 'HEAD') {
      stats.heads += 1
      noteStatus(200)
      if (options.headNoLength) {
        res.writeHead(200, headers)
        res.end()
        return
      }
      headers['content-length'] = String(data.length)
      res.writeHead(200, headers)
      res.end()
      return
    }

    const rangeHeader = req.headers.range
    const match = typeof rangeHeader === 'string' ? /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim()) : null

    if (!match || options.ignoreRange) {
      noteStatus(200)
      stats.bodies += 1
      if (options.chunked) {
        res.writeHead(200, headers)
      } else {
        headers['content-length'] = String(data.length)
        res.writeHead(200, headers)
      }
      await writeSlow(res, data, options)
      return
    }

    stats.rangeRequests += 1
    stats.ranges.push(rangeHeader)
    let start = Number(match[1])
    const endInput = match[2] === '' ? data.length - 1 : Number(match[2])

    if (options.onRange) {
      const handled = await options.onRange(start, endInput, res, {
        ...context,
        headers,
        noteStatus,
        stats,
        data,
      })
      if (handled) return
    }

    if (start >= data.length) {
      noteStatus(416)
      res.writeHead(416, { 'content-range': `bytes */${data.length}` })
      res.end()
      return
    }
    const end = Math.min(endInput, data.length - 1)
    const slice = data.subarray(start, end + 1)
    noteStatus(206)
    stats.bodies += 1
    headers['content-range'] = `bytes ${start}-${end}/${data.length}`
    headers['content-length'] = String(slice.length)
    res.writeHead(206, headers)
    await writeSlow(res, slice, options)
  }

  const port = await listen(server)
  return {
    url: `http://127.0.0.1:${port}${options.path || '/file.bin'}`,
    port,
    data,
    stats,
    server,
    close: () => closeHttpServer(server),
  }
}

/** Server that 302-redirects every request (HEAD included) to `targetUrl`. */
export async function startRedirectServer(targetUrl, options = {}) {
  const stats = { total: 0, methods: [], ranges: [] }
  const server = http.createServer((req, res) => {
    stats.total += 1
    stats.methods.push(req.method)
    stats.ranges.push(req.headers.range || null)
    if (options.onRequest && options.onRequest(req, res, stats)) return
    res.writeHead(302, { location: targetUrl })
    res.end()
  })
  const port = await listen(server)
  return {
    url: `http://127.0.0.1:${port}${options.path || '/redirect.bin'}`,
    port,
    stats,
    server,
    close: () => closeHttpServer(server),
  }
}

/** Respond with a body of exactly `length` bytes then destroy the socket. */
export function truncatedBody(res, status, headers, body, length, noteStatus) {
  noteStatus(status)
  headers['content-length'] = String(length)
  res.writeHead(status, headers)
  res.write(body.subarray(0, length))
  setTimeout(() => {
    try { res.destroy() } catch { /* ignore */ }
  }, 20)
}

/* --------------------------------------------------------- case collector */

export function startSuite(title) {
  const cases = []
  const startedAt = Date.now()
  console.log(`\n=== ${title} ===`)
  return {
    async run(id, description, fn) {
      const t0 = Date.now()
      try {
        const note = await fn()
        cases.push({ id, description, status: 'PASS', note: note ? String(note) : '', ms: Date.now() - t0 })
        console.log(`PASS ${id}  ${description}${note ? `  [${note}]` : ''}  (${Date.now() - t0}ms)`)
        return true
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const stack = error instanceof Error ? error.stack : ''
        cases.push({ id, description, status: 'FAIL', note: message, stack, ms: Date.now() - t0 })
        console.log(`FAIL ${id}  ${description}  (${Date.now() - t0}ms)`)
        for (const line of message.split('\n')) console.log(`      ↳ ${line}`)
        return false
      }
    },
    finish() {
      const failed = cases.filter((row) => row.status === 'FAIL')
      console.log(`\n--- ${title}: ${cases.length - failed.length}/${cases.length} passed, ${failed.length} failed (${Date.now() - startedAt}ms) ---`)
      console.log(`AUDIT_RESULT ${JSON.stringify({ suite: title, total: cases.length, passed: cases.length - failed.length, failed: failed.length })}`)
      process.exitCode = failed.length ? 1 : 0
      return cases
    },
  }
}

/** Cleanup helper for a whole directory; swallows errors. */
export async function cleanup(root) {
  await fsp.rm(root, { recursive: true, force: true })
}
