/**
 * Audit suite 3 — fault injection: retries, permanent failures, protocol lies.
 *
 * Cases: #8 5xx per-chunk (transient + permanent + resume recovery),
 * truncated chunk bodies, wrong Content-Range (silent corruption), cancel
 * during retry, probe blocked by 5xx, single-stream failure + resume.
 *
 * Run: node tests/audit/03-faults.mjs
 */
import {
  fs,
  path,
  KiB,
  sha,
  randomData,
  newEngine,
  makeTmpRoot,
  viewOf,
  waitFor,
  waitStatus,
  waitTerminal,
  startServer,
  startSuite,
  cleanup,
  describeFile,
  listDir,
  truncatedBody,
  assert,
  sleep,
} from './helpers.mjs'

const root = await makeTmpRoot('faults')
const suite = startSuite('03-faults (retry / failure / protocol lies)')

function shaOf(file) {
  return sha(fs.readFileSync(file))
}

function respond500(res, noteStatus) {
  noteStatus(500)
  res.writeHead(500, { 'content-type': 'text/plain' })
  res.end('injected upstream error')
}

/* 8.1 transient 500 on one chunk -> auto retry succeeds -------------------- */
await suite.run('8.1', 'transient 500 on one chunk (2 attempts): auto-retry then exact file', async () => {
  const data = randomData(1 * KiB * KiB)
  let attempts = 0
  const fixture = await startServer({
    data,
    onRange: (start, end, res, ctx) => {
      if (start === 512 * KiB) {
        attempts += 1
        if (attempts <= 2) {
          respond500(res, ctx.noteStatus)
          return true
        }
      }
      return false
    },
  })
  const dir = path.join(root, 'transient-500')
  const { engine } = newEngine(dir, { connections: 4 })
  try {
    const task = engine.add({ url: fixture.url, connections: 4 })
    const view = await waitTerminal(engine, task.id, { timeout: 30000 })
    assert.equal(view.status, 'completed', `transient-500: status=${view.status} error=${JSON.stringify(view.error)}`)
    assert.equal(shaOf(view.path), sha(data), `transient-500: SHA256 mismatch got=${shaOf(view.path)} want=${sha(data)}`)
    assert.ok(!fs.existsSync(`${view.path}.part`), 'transient-500: .part left behind')
    assert.ok(attempts >= 2, `transient-500: injected failures were not retried (attempts=${attempts})`)
    return `retried ${attempts}x then completed; sha=${sha(data).slice(0, 16)}…`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 8.2 permanent 500 on one chunk -> explicit failed, then resume recovers -- */
await suite.run('8.2', 'permanent 500 on one chunk: explicit failed (no false success), resume later completes', async () => {
  const data = randomData(1 * KiB * KiB)
  let inject = true
  let attempts = 0
  const fixture = await startServer({
    data,
    onRange: (start, end, res, ctx) => {
      if (inject && start === 512 * KiB) {
        attempts += 1
        respond500(res, ctx.noteStatus)
        return true
      }
      return false
    },
  })
  const dir = path.join(root, 'permanent-500')
  const { engine } = newEngine(dir, { connections: 4 })
  try {
    const task = engine.add({ url: fixture.url, connections: 4 })
    const failed = await waitTerminal(engine, task.id, { timeout: 30000 })
    assert.equal(
      failed.status,
      'failed',
      `permanent-500: expected failed, got ${failed.status} (error=${JSON.stringify(failed.error)})`,
    )
    assert.ok(failed.error, 'permanent-500: failed task has no error')
    assert.ok(/500/.test(failed.error), `permanent-500: error does not mention HTTP 500: ${JSON.stringify(failed.error)}`)
    assert.ok(failed.path && !fs.existsSync(failed.path), `permanent-500: a "final" file exists despite failure: ${describeFile(failed.path)}`)
    const partPath = `${failed.path}.part`
    assert.ok(fs.existsSync(partPath), `permanent-500: partial file was not kept for resume (${describeFile(partPath)})`)
    assert.ok(attempts >= 3, `permanent-500: expected 3 retry attempts, server saw ${attempts}`)
    // repair upstream and resume; the engine must recover, not fake success.
    inject = false
    engine.resume(task.id)
    const done = await waitStatus(engine, task.id, 'completed', { timeout: 30000 })
    assert.equal(shaOf(done.path), sha(data), `permanent-500: resumed file SHA256 mismatch got=${shaOf(done.path)} want=${sha(data)}`)
    assert.ok(!fs.existsSync(partPath), 'permanent-500: .part left after recovery')
    return `failed after ${attempts} attempts; resume recovered sha=${sha(data).slice(0, 16)}…`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 8.3 truncated chunk body (length mismatch) -> failed, no partial rename --- */
await suite.run('8.3', 'chunk body shorter than requested (server lies): retries then failed, no corrupt final', async () => {
  const data = randomData(1 * KiB * KiB)
  const fixture = await startServer({
    data,
    onRange: (start, end, res, ctx) => {
      if (start === 512 * KiB) {
        const expected = end - start + 1
        const half = Math.floor(expected / 2)
        truncatedBody(
          res,
          206,
          {
            'content-type': 'application/octet-stream',
            'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${data.length}`,
          },
          data.subarray(start, start + half),
          half,
          ctx.noteStatus,
        )
        return true
      }
      return false
    },
  })
  const dir = path.join(root, 'short-chunk')
  const { engine } = newEngine(dir, { connections: 4 })
  try {
    const task = engine.add({ url: fixture.url, connections: 4 })
    const view = await waitTerminal(engine, task.id, { timeout: 30000 })
    /* Fixed engine continues inside the chunk from the bytes already written,
       so a lying server may still converge. Accept that only with an exact hash;
       a failed task must have no final file and must keep its .part. */
    if (view.status === 'completed') {
      assert.equal(shaOf(view.path), sha(data), 'short-chunk: completed file corrupt')
      return 'recovered by resuming inside the chunk (hash verified)'
    }
    assert.equal(view.status, 'failed', `short-chunk: expected failed/completed, got ${view.status} error=${JSON.stringify(view.error)}`)
    assert.ok(!fs.existsSync(view.path), `short-chunk: corrupt final file exists: ${describeFile(view.path)}`)
    const partPath = `${view.path}.part`
    assert.ok(fs.existsSync(partPath), `short-chunk: .part missing after failure (${describeFile(partPath)})`)
    return `failed cleanly: ${JSON.stringify(view.error)}; part kept ${fs.statSync(partPath).size}B`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 8.4 206 with wrong Content-Range / wrong bytes -> silently corrupts ------- */
await suite.run('8.4', '206 Content-Range points at wrong offset: engine must not write it as success', async () => {
  const data = randomData(1 * KiB * KiB)
  let mismatchedResponses = 0
  const fixture = await startServer({
    data,
    onRange: (start, end, res, ctx) => {
      if (start > 0) {
        mismatchedResponses += 1
        const length = end - start + 1
        // Protocol violation: 206 whose Content-Range starts at 0 but is written
        // by the engine at `start`. A validator must reject this.
        res.writeHead(206, {
          'content-type': 'application/octet-stream',
          'accept-ranges': 'bytes',
          'content-range': `bytes 0-${length - 1}/${data.length}`,
          'content-length': String(length),
        })
        res.end(data.subarray(0, length))
        return true
      }
      return false
    },
  })
  const dir = path.join(root, 'wrong-range')
  const { engine } = newEngine(dir, { connections: 4 })
  try {
    const task = engine.add({ url: fixture.url, connections: 4 })
    const view = await waitTerminal(engine, task.id, { timeout: 30000 })
    const onDisk = view.path && fs.existsSync(view.path) ? shaOf(view.path) : 'missing'
    assert.equal(
      view.status,
      'failed',
      `wrong-range: engine reported ${view.status} but bytes came from the wrong offset (mismatchedResponses=${mismatchedResponses}); ` +
        `final=${describeFile(view.path)} got=${onDisk} want=${sha(data)}`,
    )
    assert.ok(!view.path || !fs.existsSync(view.path), `wrong-range: corrupt final file kept at ${view.path}; got=${onDisk} want=${sha(data)}`)
    return 'rejected mismatched 206'
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 8.5 cancel while a chunk is in retry backoff ----------------------------- */
await suite.run('8.5', 'cancel while a chunk is retrying: canceled cleanly, .part removed, no refetch', async () => {
  const data = randomData(1 * KiB * KiB)
  let attempts = 0
  const fixture = await startServer({
    data,
    onRange: (start, end, res, ctx) => {
      if (start === 512 * KiB) {
        attempts += 1
        respond500(res, ctx.noteStatus)
        return true
      }
      return false
    },
  })
  const dir = path.join(root, 'cancel-in-retry')
  const { engine } = newEngine(dir, { connections: 4 })
  try {
    const task = engine.add({ url: fixture.url, connections: 4 })
    const started = Date.now()
    await waitFor(() => attempts >= 1, { label: 'first 500 on failing chunk', timeout: 15000 })
    const progress = viewOf(engine, task.id)
    assert.ok(progress?.path, 'cancel-in-retry: no filePath assigned yet')
    engine.cancel(task.id)
    const canceled = await waitStatus(engine, task.id, 'canceled', { timeout: 15000 })
    const partPath = `${canceled.path}.part`
    await waitFor(() => !fs.existsSync(partPath), { label: `.part removal ${partPath}`, timeout: 8000 })
    await sleep(300) // ensure no late writer re-creates the part file
    assert.ok(!fs.existsSync(partPath), `cancel-in-retry: .part re-appeared after cancel (${describeFile(partPath)})`)
    assert.ok(!fs.existsSync(canceled.path), `cancel-in-retry: final file exists after cancel: ${describeFile(canceled.path)}`)
    return `canceled after ${Date.now() - started}ms, part removed`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 8.6 probe blocked (HEAD/range 5xx) but plain GET works ------------------- */
await suite.run('8.6', 'HEAD and Range probe blocked with 500, plain GET works: download still succeeds', async () => {
  const data = randomData(600_000)
  const fixture = await startServer({
    data,
    advertiseRanges: false,
    onRequest: (req, res, ctx) => {
      if (req.method === 'HEAD' || req.headers.range) {
        respond500(res, ctx.noteStatus)
        return true
      }
      return false
    },
  })
  const dir = path.join(root, 'probe-blocked')
  const { engine } = newEngine(dir)
  try {
    const task = engine.add({ url: fixture.url })
    const view = await waitTerminal(engine, task.id, { timeout: 30000 })
    assert.equal(view.status, 'completed', `probe-blocked: status=${view.status} error=${JSON.stringify(view.error)}`)
    assert.equal(shaOf(view.path), sha(data), `probe-blocked: SHA256 mismatch got=${shaOf(view.path)} want=${sha(data)}`)
    return `size=${data.length} sha=${sha(data).slice(0, 16)}…`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 8.7 single-stream interruption: automatic retry of the stream ---------- */
await suite.run('8.7', 'single-stream interrupted mid-body: auto-retries the resource and completes with exact file', async () => {
  const data = randomData(800_000)
  let streamAttempts = 0
  const fixture = await startServer({
    data,
    ignoreRange: true,
    advertiseRanges: false,
    onRequest: (req, res) => {
      if (req.method === 'GET' && !req.headers.range) {
        streamAttempts += 1
        if (streamAttempts === 1) {
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(data.length) })
          res.write(data.subarray(0, Math.floor(data.length / 2)))
          setTimeout(() => {
            try { res.destroy() } catch { /* ignore */ }
          }, 20)
          return true
        }
      }
      return false
    },
  })
  const dir = path.join(root, 'stream-interrupted')
  const { engine } = newEngine(dir)
  try {
    const task = engine.add({ url: fixture.url })
    const done = await waitTerminal(engine, task.id, { timeout: 30000 })
    assert.equal(done.status, 'completed', `stream-interrupted: expected auto-retry to complete, got ${done.status}`)
    assert.ok(streamAttempts >= 2, `stream-interrupted: expected a retry, saw ${streamAttempts} stream attempt(s)`)
    assert.equal(shaOf(done.path), sha(data), `stream-interrupted: file SHA256 mismatch got=${shaOf(done.path)} want=${sha(data)}`)
    return `auto-retried (${streamAttempts} attempts), sha=${sha(data).slice(0, 16)}…`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 8.8 retried partial bytes must not be double-counted in progress --------- */
await suite.run('8.8', 'failed task progress must not inflate to 100% after retrying partial bodies', async () => {
  const data = randomData(1 * KiB * KiB)
  const fixture = await startServer({
    data,
    onRange: (start, end, res, ctx) => {
      if (start === 512 * KiB) {
        const expected = end - start + 1
        const half = Math.floor(expected / 2)
        truncatedBody(
          res,
          206,
          {
            'content-type': 'application/octet-stream',
            'accept-ranges': 'bytes',
            'content-range': `bytes ${start}-${end}/${data.length}`,
          },
          data.subarray(start, start + half),
          half,
          ctx.noteStatus,
        )
        return true
      }
      return false
    },
  })
  const dir = path.join(root, 'progress-inflation')
  const { engine } = newEngine(dir, { connections: 4 })
  try {
    const task = engine.add({ url: fixture.url, connections: 4 })
    const view = await waitTerminal(engine, task.id, { timeout: 30000 })
    if (view.status === 'completed') {
      assert.equal(shaOf(view.path), sha(data), 'progress-inflation: completed file corrupt')
      assert.equal(view.percent, 100, `progress-inflation: completed task percent=${view.percent}`)
      return 'recovered inside the chunk (hash verified)'
    }
    assert.equal(view.status, 'failed', `progress-inflation: expected failed/completed, got ${view.status}`)
    assert.ok(
      view.done < view.total,
      `progress-inflation: failed task reports done=${view.done} total=${view.total} (percent=${view.percent}%) — ` +
        'retried partial bytes were counted more than once (task.done += slice.length in every retry attempt)',
    )
    return `failed at ${view.done}/${view.total} (${view.percent}%)`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

suite.finish()
await cleanup(root)
