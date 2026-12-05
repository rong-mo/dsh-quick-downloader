/**
 * Audit suite 4 — extras: .part cleanup on task removal, retry(), and the
 * final-rename overwrite hazard (file appears at the target path mid-download).
 *
 * Run: node tests/audit/04-extras.mjs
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
  assert,
  sleep,
} from './helpers.mjs'

const root = await makeTmpRoot('extras')
const suite = startSuite('04-extras (.part cleanup / retry / overwrite race)')

function shaOf(file) {
  return sha(fs.readFileSync(file))
}

function respond500(res, noteStatus) {
  noteStatus(500)
  res.writeHead(500, { 'content-type': 'text/plain' })
  res.end('injected upstream error')
}

/** Fixture whose chunk at 512 KiB always fails until `inject` is turned off. */
async function failingChunkFixture(data, state) {
  return startServer({
    data,
    onRange: (start, end, res, ctx) => {
      if (state.inject && start === 512 * KiB) {
        state.attempts += 1
        respond500(res, ctx.noteStatus)
        return true
      }
      return false
    },
  })
}

/* 13.1 clearFinished() after a failed task must not orphan the .part -------- */
await suite.run('13.1', 'clearFinished() after failed task: orphaned .part must be removed', async () => {
  const data = randomData(1 * KiB * KiB)
  const state = { inject: true, attempts: 0 }
  const fixture = await failingChunkFixture(data, state)
  const dir = path.join(root, 'clear-failed')
  const { engine } = newEngine(dir, { connections: 4 })
  try {
    const task = engine.add({ url: fixture.url, connections: 4 })
    const failed = await waitTerminal(engine, task.id, { timeout: 30000 })
    assert.equal(failed.status, 'failed', `precondition: expected failed, got ${failed.status}`)
    const partPath = `${failed.path}.part`
    assert.ok(fs.existsSync(partPath), `precondition: expected .part to exist (${describeFile(partPath)})`)
    const partSize = fs.statSync(partPath).size
    engine.clearFinished()
    await sleep(200)
    assert.equal(engine.snapshot().tasks.length, 0, 'clearFinished: task record still present')
    assert.ok(
      !fs.existsSync(partPath),
      `clearFinished: orphaned .part left on disk (${partSize} bytes): ${partPath}; dir=${JSON.stringify(listDir(dir))}`,
    )
    return 'removed task and .part'
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 13.2 remove() of a failed task does remove the .part (control) ----------- */
await suite.run('13.2', 'remove() of failed task: .part is removed (control case)', async () => {
  const data = randomData(1 * KiB * KiB)
  const state = { inject: true, attempts: 0 }
  const fixture = await failingChunkFixture(data, state)
  const dir = path.join(root, 'remove-failed')
  const { engine } = newEngine(dir, { connections: 4 })
  try {
    const task = engine.add({ url: fixture.url, connections: 4 })
    const failed = await waitTerminal(engine, task.id, { timeout: 30000 })
    assert.equal(failed.status, 'failed', `precondition: expected failed, got ${failed.status}`)
    const partPath = `${failed.path}.part`
    assert.ok(fs.existsSync(partPath), 'precondition: .part missing')
    engine.remove(task.id)
    await waitFor(() => !fs.existsSync(partPath), { label: '.part removal after remove()', timeout: 5000 })
    assert.equal(engine.snapshot().tasks.length, 0, 'remove: task record still present')
    return '.part removed'
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 13.3 retry() of a failed task recovers with correct hash ---------------- */
await suite.run('13.3', 'retry() after failed task: resets and completes with exact hash', async () => {
  const data = randomData(1 * KiB * KiB)
  const state = { inject: true, attempts: 0 }
  const fixture = await failingChunkFixture(data, state)
  const dir = path.join(root, 'retry-failed')
  const { engine } = newEngine(dir, { connections: 4 })
  try {
    const task = engine.add({ url: fixture.url, connections: 4 })
    const failed = await waitTerminal(engine, task.id, { timeout: 30000 })
    assert.equal(failed.status, 'failed', 'precondition: expected failed')
    state.inject = false
    engine.retry(task.id)
    const done = await waitStatus(engine, task.id, 'completed', { timeout: 30000 })
    assert.equal(shaOf(done.path), sha(data), `retry: SHA256 mismatch got=${shaOf(done.path)} want=${sha(data)}`)
    assert.ok(!fs.existsSync(`${done.path}.part`), 'retry: .part left behind')
    return `retried; sha=${sha(data).slice(0, 16)}…`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 13.4 target path created while downloading: final rename overwrites it -- */
await suite.run('13.4', 'file created at target path during download: must not be silently overwritten', async () => {
  const data = randomData(2 * KiB * KiB)
  const fixture = await startServer({ data, throttle: 8, step: 16 * KiB, disposition: 'attachment; filename="race-target.bin"' })
  const dir = path.join(root, 'late-overwrite')
  const { engine } = newEngine(dir, { connections: 4 })
  try {
    const task = engine.add({ url: fixture.url, connections: 4 })
    const downloading = await waitFor(() => {
      const view = viewOf(engine, task.id)
      return view && view.status === 'downloading' && view.path && view.done > 32 * KiB && view.done < view.total ? view : null
    }, { label: 'download in progress with assigned path' })
    // Simulate another writer creating the same target path while the engine runs.
    fs.writeFileSync(downloading.path, 'PRECIOUS-USER-DATA')
    const done = await waitStatus(engine, task.id, 'completed', { timeout: 30000 })
    assert.equal(fs.readFileSync(downloading.path, 'utf8'), 'PRECIOUS-USER-DATA',
      `late-overwrite: file at the originally reserved path was replaced (${downloading.path})`)
    assert.notEqual(path.resolve(done.path), path.resolve(downloading.path),
      `late-overwrite: engine reused the occupied path ${done.path}`)
    assert.equal(shaOf(done.path), sha(data), 'late-overwrite: renamed file is not the download')
    return `preserved ${path.basename(downloading.path)}, wrote ${path.basename(done.path)}`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 13.5 clearFinished() of completed task keeps the final file (control) --- */
await suite.run('13.5', 'clearFinished() of completed task: final file must stay', async () => {
  const data = randomData(200_000)
  const fixture = await startServer({ data, disposition: 'attachment; filename="keep-me.bin"' })
  const dir = path.join(root, 'clear-completed')
  const { engine } = newEngine(dir)
  try {
    const task = engine.add({ url: fixture.url })
    const done = await waitStatus(engine, task.id, 'completed')
    engine.clearFinished()
    assert.equal(engine.snapshot().tasks.length, 0, 'clearFinished: completed task record still present')
    assert.ok(fs.existsSync(done.path), `clearFinished: final file deleted ${done.path}`)
    assert.equal(shaOf(done.path), sha(data), 'clearFinished: final file changed')
    return 'record cleared, file kept'
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 13.6 same filename but sequential: uniquePath must rename (control) ------ */
await suite.run('13.6', 'same filename added sequentially: second gets a new name (control)', async () => {
  const dataA = randomData(300_000)
  const dataB = randomData(300_000)
  const fixtureA = await startServer({ data: dataA, disposition: 'attachment; filename="seq-name.bin"' })
  const fixtureB = await startServer({ data: dataB, disposition: 'attachment; filename="seq-name.bin"' })
  const dir = path.join(root, 'sequential-same-name')
  const { engine } = newEngine(dir, { maxTasks: 1 })
  try {
    const taskA = engine.add({ url: fixtureA.url })
    const doneA = await waitStatus(engine, taskA.id, 'completed', { timeout: 30000 })
    const taskB = engine.add({ url: fixtureB.url })
    const doneB = await waitStatus(engine, taskB.id, 'completed', { timeout: 30000 })
    assert.notEqual(path.resolve(doneA.path), path.resolve(doneB.path), 'sequential: same target path reused')
    assert.equal(shaOf(doneA.path), sha(dataA), 'sequential: first file corrupted')
    assert.equal(shaOf(doneB.path), sha(dataB), `sequential: second file corrupted (got=${shaOf(doneB.path)} want=${sha(dataB)})`)
    return `names=${path.basename(doneA.path)} / ${path.basename(doneB.path)}`
  } finally {
    engine.dispose()
    await fixtureA.close()
    await fixtureB.close()
  }
})

suite.finish()
await cleanup(root)
