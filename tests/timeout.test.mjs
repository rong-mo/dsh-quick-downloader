/**
 * Timeout tests, run with `node tests/timeout.test.mjs`.
 *
 * A server that accepts the connection but never answers exercises the
 * "connecting" phase, the per-segment timeout retry, and the final
 * LINK_UNSTABLE failure. Also checks that the timeout settings persist.
 */
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import { DownloaderEngine } from '../engine.js'

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-qd-timeout-'))
const settingsFile = path.join(tmpRoot, 'settings.json')
const stateFile = path.join(tmpRoot, 'tasks.json')
const engine = new DownloaderEngine({
  dir: path.join(tmpRoot, 'downloads'),
  connections: 2,
  maxTasks: 1,
  timeoutSeconds: 1,
  timeoutRetries: 2,
  settingsFile,
  stateFile,
})

/* Accepts the socket and never writes a byte: every request times out. */
const server = http.createServer(() => { /* intentionally no response */ })
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const url = `http://127.0.0.1:${server.address().port}/slow.bin`

try {
  const task = engine.add({ url })
  const first = engine.snapshot().tasks.find((row) => row.id === task.id)
  assert.equal(first.status, 'downloading')
  assert.equal(first.phase, 'connecting', `expected connecting phase, got ${first.phase}`)

  /* The retry notice must appear at least once while timeouts repeat. */
  let sawRetry = false
  const deadline = Date.now() + 20000
  let final = null
  while (Date.now() < deadline) {
    const current = engine.snapshot().tasks.find((row) => row.id === task.id)
    if (current && current.retry && current.retry.kind === 'timeout') sawRetry = true
    if (current && ['failed', 'completed', 'canceled'].includes(current.status)) {
      final = current
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 60))
  }

  assert.ok(final, 'task never reached a terminal state')
  assert.equal(final.status, 'failed', `expected failed, got ${final.status}`)
  assert.equal(final.errorCode, 'LINK_UNSTABLE', `expected LINK_UNSTABLE, got ${final.errorCode}`)
  assert.match(final.error, /不稳定/)
  assert.equal(final.phase, '')
  assert.ok(sawRetry, 'timeout retry state was never observable')

  /* Timeout settings round-trip through settings.json. */
  const updated = engine.updateSettings({ timeoutSeconds: 7, timeoutRetries: 4 })
  assert.equal(updated.timeoutSeconds, 7)
  assert.equal(updated.timeoutRetries, 4)
  const reloaded = new DownloaderEngine({
    dir: path.join(tmpRoot, 'downloads'),
    settingsFile,
    stateFile: path.join(tmpRoot, 'tasks-reload.json'),
    timeoutSeconds: 1,
    timeoutRetries: 1,
  })
  try {
    assert.equal(reloaded.settings.timeoutSeconds, 7)
    assert.equal(reloaded.settings.timeoutRetries, 4)
  } finally {
    reloaded.dispose()
  }

  /* Real-time speed must be visible while bytes are flowing. */
  const payload = Buffer.alloc(2 * 1024 * 1024, 9)
  const speedServer = http.createServer((req, res) => {
    const range = req.headers.range
    if (!range) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(payload.length), 'accept-ranges': 'bytes' })
      res.end(payload)
      return
    }
    const match = /bytes=(\d+)-(\d*)/.exec(range)
    const start = Number(match[1])
    const end = match[2] ? Number(match[2]) : payload.length - 1
    const slice = payload.subarray(start, end + 1)
    res.writeHead(206, {
      'content-type': 'application/octet-stream',
      'content-range': `bytes ${start}-${start + slice.length - 1}/${payload.length}`,
      'content-length': String(slice.length),
    })
    let offset = 0
    const timer = setInterval(() => {
      if (offset >= slice.length) {
        clearInterval(timer)
        res.end()
        return
      }
      res.write(slice.subarray(offset, offset + 65536))
      offset += 65536
    }, 120)
  })
  await new Promise((resolve) => speedServer.listen(0, '127.0.0.1', resolve))
  try {
    const speedTask = engine.add({ url: `http://127.0.0.1:${speedServer.address().port}/speed.bin` })
    await new Promise((resolve) => setTimeout(resolve, 1400))
    const running = engine.snapshot().tasks.find((row) => row.id === speedTask.id)
    assert.ok(running.status === 'downloading', `speed test finished too early: ${running.status}`)
    assert.ok(running.speed > 0, `expected a live speed, got ${running.speed}`)
    assert.equal(running.phase, 'downloading')
    const done = await engine.waitFor(speedTask.id, { timeoutMs: 20000 })
    assert.equal(done.status, 'completed')
    assert.equal(fs.statSync(done.path).size, payload.length)
  } finally {
    speedServer.closeAllConnections?.()
    await new Promise((resolve) => speedServer.close(resolve))
  }

  /* The badge bug: after a timeout retry succeeds, the task must read
     "downloading" again, not stay stuck on "retrying" forever. */
  const retryPayload = Buffer.alloc(1024 * 1024, 7)
  let retryHits = 0
  const retryServer = http.createServer((req, res) => {
    const range = req.headers.range
    if (!range) {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(retryPayload.length), 'accept-ranges': 'bytes' })
      res.end(retryPayload)
      return
    }
    retryHits += 1
    /* #1 is the probe's ranged GET; #2 is the first real chunk, and that is
       the one that must stall so the watchdog fires mid-download. */
    if (retryHits === 2) {
      /* The first attempt connects and then stalls: the watchdog times out. */
      res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': `bytes 0-${retryPayload.length - 1}/${retryPayload.length}`, 'content-length': String(retryPayload.length) })
      return
    }
    const match = /bytes=(\d+)-(\d*)/.exec(range)
    const start = Number(match[1])
    const end = match[2] ? Number(match[2]) : retryPayload.length - 1
    const slice = retryPayload.subarray(start, end + 1)
    res.writeHead(206, {
      'content-type': 'application/octet-stream',
      'content-range': `bytes ${start}-${start + slice.length - 1}/${retryPayload.length}`,
      'content-length': String(slice.length),
    })
    let offset = 0
    const timer = setInterval(() => {
      if (offset >= slice.length) {
        clearInterval(timer)
        res.end()
        return
      }
      res.write(slice.subarray(offset, offset + 65536))
      offset += 65536
    }, 60)
  })
  await new Promise((resolve) => retryServer.listen(0, '127.0.0.1', resolve))
  const retryEngine = new DownloaderEngine({
    dir: path.join(tmpRoot, 'downloads'),
    settingsFile: path.join(tmpRoot, 'settings-retry.json'),
    stateFile: path.join(tmpRoot, 'tasks-retry.json'),
    timeoutSeconds: 1,
    timeoutRetries: 5,
    connections: 1,
  })
  try {
    const task = retryEngine.add({ url: `http://127.0.0.1:${retryServer.address().port}/retry.bin`, connections: 1 })
    let sawRetrying = false
    let sawRecovered = false
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const row = retryEngine.snapshot().tasks.find((item) => item.id === task.id)
      if (row && row.status === 'downloading' && row.phase === 'retrying') sawRetrying = true
      if (sawRetrying && row && row.status === 'downloading' && row.phase === 'downloading') {
        sawRecovered = true
        break
      }
      if (row && row.status === 'completed') break
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    assert.ok(sawRetrying, 'the test must actually observe a retrying phase')
    assert.ok(sawRecovered, 'after a successful reconnect the phase must return to downloading, not stay retrying')
    const final = await retryEngine.waitFor(task.id, { timeoutMs: 30000 })
    assert.equal(final.status, 'completed')
    assert.equal(fs.statSync(final.path).size, retryPayload.length)
  } finally {
    retryEngine.dispose()
    retryServer.closeAllConnections?.()
    await new Promise((resolve) => retryServer.close(resolve))
  }

  console.log('ok timeout: connecting phase, retry notice, LINK_UNSTABLE, live speed, retry recovery, persisted settings')
} finally {
  engine.dispose()
  server.closeAllConnections?.()
  await new Promise((resolve) => server.close(resolve))
  await fsp.rm(tmpRoot, { recursive: true, force: true })
}
