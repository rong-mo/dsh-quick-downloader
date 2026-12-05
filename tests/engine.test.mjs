/**
 * Engine tests, run with `node tests/engine.test.mjs`.
 *
 * The fixture servers are real HTTP servers: one honours Range (segmented
 * path), one ignores it (single-stream fallback), one is slow (pause/resume).
 */
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import { DownloaderEngine, probe, checksumOfFileSync } from '../engine.js'

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-quick-downloader-test-'))

function sha(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

async function startServer(options = {}) {
  const data = options.data || crypto.randomBytes(options.size ?? 4 * 1024 * 1024)
  const throttle = options.throttle ?? 0
  const ignoreRange = options.ignoreRange ?? false
  const disposition = options.disposition
  let requests = 0
  let rangeRequests = 0
  const server = http.createServer(async (req, res) => {
    requests += 1
    const headers = { 'content-type': 'application/octet-stream' }
    if (disposition) headers['content-disposition'] = disposition
    if (ignoreRange) {
      headers['content-length'] = String(data.length)
      res.writeHead(200, headers)
      if (req.method === 'HEAD') { res.end(); return }
      await writeSlow(res, data, throttle)
      return
    }
    headers['accept-ranges'] = 'bytes'
    const range = req.headers.range
    if (range) rangeRequests += 1
    if (!range || req.method === 'HEAD') {
      headers['content-length'] = String(data.length)
      res.writeHead(200, headers)
      if (req.method === 'HEAD') { res.end(); return }
      await writeSlow(res, data, throttle)
      return
    }
    const match = /bytes=(\d+)-(\d*)/.exec(range)
    assert.ok(match, `bad range ${range}`)
    const start = Number(match[1])
    const end = match[2] ? Number(match[2]) : data.length - 1
    const slice = data.subarray(start, Math.min(data.length - 1, end) + 1)
    headers['content-range'] = `bytes ${start}-${start + slice.length - 1}/${data.length}`
    headers['content-length'] = String(slice.length)
    res.writeHead(206, headers)
    await writeSlow(res, slice, throttle)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}/file.bin`,
    data,
    server,
    stats: () => ({ requests, rangeRequests }),
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

async function writeSlow(res, buffer, throttle) {
  if (!throttle) {
    res.end(buffer)
    return
  }
  const step = 64 * 1024
  for (let offset = 0; offset < buffer.length; offset += step) {
    if (res.destroyed) return
    res.write(buffer.subarray(offset, offset + step))
    await new Promise((resolve) => setTimeout(resolve, throttle))
  }
  res.end()
}

async function waitFor(predicate, { timeout = 30000, label = 'condition' } = {}) {
  const started = Date.now()
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() - started > timeout) throw new Error(`timeout waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

function newEngine(dir, options = {}) {
  return new DownloaderEngine({
    dir,
    connections: options.connections ?? 8,
    maxTasks: options.maxTasks ?? 2,
    stateFile: path.join(dir, 'state.json'),
    settingsFile: path.join(dir, 'settings.json'),
  })
}

/* ------------------------------------------------------------ 1. segmented */
{
  const fixture = await startServer({ size: 6 * 1024 * 1024 })
  const dir = path.join(tmpRoot, 'segmented')
  const engine = newEngine(dir)
  const task = engine.add({ url: fixture.url, connections: 8 })
  assert.ok(['queued', 'downloading'].includes(task.status))
  const done = await waitFor(() => {
    const view = engine.snapshot().tasks.find((row) => row.id === task.id)
    return view && view.status === 'completed' ? view : null
  }, { label: 'segmented completion' })
  assert.equal(done.total, fixture.data.length)
  assert.equal(done.done, fixture.data.length)
  const file = path.join(dir, 'file.bin')
  assert.ok(fs.existsSync(file), 'final file exists')
  assert.equal(checksumOfFileSync(file), sha(fixture.data), 'content matches')
  assert.ok(fixture.stats().rangeRequests >= 2, `multiple range requests (${fixture.stats().rangeRequests})`)
  assert.ok(!fs.existsSync(`${file}.part`), 'part file renamed away')
  engine.dispose()
  await fixture.close()
  console.log('ok 1 segmented download')
}

/* ------------------------------------------------------- 2. no range server */
{
  const fixture = await startServer({ size: 2 * 1024 * 1024, ignoreRange: true, disposition: 'attachment; filename="report-2026.pdf"' })
  const dir = path.join(tmpRoot, 'no-range')
  const engine = newEngine(dir)
  const info = await probe(fixture.url)
  assert.equal(info.ranges, false)
  assert.equal(info.size, fixture.data.length)
  assert.equal(info.filename, 'report-2026.pdf')
  const task = engine.add({ url: fixture.url })
  const done = await waitFor(() => {
    const view = engine.snapshot().tasks.find((row) => row.id === task.id)
    return view && view.status === 'completed' ? view : null
  }, { label: 'single stream completion' })
  assert.equal(done.filename, 'report-2026.pdf')
  assert.equal(checksumOfFileSync(path.join(dir, 'report-2026.pdf')), sha(fixture.data))
  engine.dispose()
  await fixture.close()
  console.log('ok 2 single-stream fallback + content-disposition name')
}

/* ---------------------------------------------------------- 3. pause resume */
{
  const fixture = await startServer({ size: 1.5 * 1024 * 1024, throttle: 20 })
  const dir = path.join(tmpRoot, 'pause')
  const engine = newEngine(dir, { connections: 4 })
  const task = engine.add({ url: fixture.url, connections: 4 })
  await waitFor(() => {
    const view = engine.snapshot().tasks.find((row) => row.id === task.id)
    return view && view.status === 'downloading' && view.done > 0 ? view : null
  }, { label: 'download started' })
  engine.pause(task.id)
  const paused = await waitFor(() => {
    const view = engine.snapshot().tasks.find((row) => row.id === task.id)
    return view && view.status === 'paused' ? view : null
  }, { label: 'paused' })
  assert.ok(paused.done < paused.total, 'paused before completion')
  const progressAtPause = paused.done
  engine.resume(task.id)
  const done = await waitFor(() => {
    const view = engine.snapshot().tasks.find((row) => row.id === task.id)
    return view && view.status === 'completed' ? view : null
  }, { label: 'resume completion' })
  assert.equal(done.done, fixture.data.length)
  assert.equal(checksumOfFileSync(path.join(dir, 'file.bin')), sha(fixture.data))
  assert.ok(progressAtPause > 0, 'resume kept earlier chunks')
  engine.dispose()
  await fixture.close()
  console.log('ok 3 pause / resume')
}

/* ------------------------------------------------------------------ 4. queue */
{
  const first = await startServer({ size: 1024 * 1024, throttle: 25 })
  const second = await startServer({ size: 512 * 1024 })
  const dir = path.join(tmpRoot, 'queue')
  const engine = newEngine(dir, { maxTasks: 1 })
  const a = engine.add({ url: first.url })
  const b = engine.add({ url: second.url })
  await waitFor(() => engine.snapshot().tasks.find((row) => row.id === a.id)?.status === 'downloading', { label: 'first downloading' })
  const secondView = engine.snapshot().tasks.find((row) => row.id === b.id)
  assert.equal(secondView.status, 'queued', 'second task waits for the queue')
  await waitFor(() => engine.snapshot().tasks.find((row) => row.id === a.id)?.status === 'completed', { label: 'first completed' })
  const secondDone = await waitFor(() => {
    const view = engine.snapshot().tasks.find((row) => row.id === b.id)
    return view && view.status === 'completed' ? view : null
  }, { label: 'second completed' })
  assert.equal(checksumOfFileSync(secondDone.path), sha(second.data))
  engine.dispose()
  await first.close()
  await second.close()
  console.log('ok 4 maxTasks queue')
}

/* -------------------------------------------------------------- 5. settings */
{
  const dir = path.join(tmpRoot, 'settings')
  const engine = newEngine(dir, { connections: 4, maxTasks: 1 })
  engine.updateSettings({ connections: 32, maxTasks: 3, dir: path.join(dir, 'custom') })
  assert.equal(engine.snapshot().connections, 32)
  assert.equal(engine.snapshot().maxTasks, 3)
  assert.ok(fs.existsSync(path.join(dir, 'settings.json')), 'settings persisted')
  engine.dispose()
  const reopened = newEngine(dir)
  assert.equal(reopened.snapshot().connections, 32, 'settings reloaded from settings.json')
  reopened.dispose()
  console.log('ok 5 settings persistence')
}

await fsp.rm(tmpRoot, { recursive: true, force: true })
console.log('\nall engine tests passed')
