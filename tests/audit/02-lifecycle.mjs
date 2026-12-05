/**
 * Audit suite 2 — task lifecycle, queueing, collisions, restart persistence.
 *
 * Cases: #7 pause/resume/cancel, #9 maxTasks queue, #10 duplicate concurrent
 * add (same URL / same filename), #11 cross-engine restart persistence.
 *
 * Run: node tests/audit/02-lifecycle.mjs
 */
import {
  fs,
  fsp,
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

const root = await makeTmpRoot('lifecycle')
const suite = startSuite('02-lifecycle (pause/resume/cancel/queue/collision/restart)')

async function waitProgress(engine, id, minDone = 32 * KiB) {
  return waitFor(() => {
    const view = viewOf(engine, id)
    return view && view.status === 'downloading' && view.done >= minDone && view.done < view.total ? view : null
  }, { label: `progress >= ${minDone} on task ${id}`, interval: 10 })
}

async function waitFileGone(file, { timeout = 8000, label = 'file removal' } = {}) {
  return waitFor(() => !fs.existsSync(file), { timeout, label: `${label}: ${file}` })
}

function shaOf(file) {
  return sha(fs.readFileSync(file))
}

/* 7.1 pause keeps .part, resume finishes with correct hash ----------------- */
await suite.run('7.1', 'pause keeps .part and partial progress; resume yields exact SHA256', async () => {
  const data = randomData(2 * KiB * KiB)
  const fixture = await startServer({ data, throttle: 10, step: 16 * KiB })
  const dir = path.join(root, 'pause-resume')
  const { engine } = newEngine(dir, { connections: 4 })
  try {
    const task = engine.add({ url: fixture.url, connections: 4 })
    const downloading = await waitProgress(engine, task.id)
    engine.pause(task.id)
    const paused = await waitStatus(engine, task.id, 'paused')
    const partPath = `${paused.path}.part`
    assert.ok(paused.path, 'pause: task.path was never assigned')
    assert.ok(fs.existsSync(partPath), `pause: .part missing after pause (${describeFile(partPath)})`)
    assert.ok(paused.done > 0, `pause: no progress kept (done=${paused.done})`)
    assert.ok(paused.done < paused.total, `pause: task already finished (${paused.done}/${paused.total})`)
    const pausedDone = paused.done
    engine.resume(task.id)
    const done = await waitStatus(engine, task.id, 'completed', { timeout: 30000 })
    const size = fs.statSync(done.path).size
    assert.equal(size, data.length, `resume: size ${size} != ${data.length}`)
    assert.equal(shaOf(done.path), sha(data), `resume: SHA256 mismatch got=${shaOf(done.path)} want=${sha(data)}`)
    assert.ok(!fs.existsSync(partPath), 'resume: .part still present after completion')
    assert.ok(fs.existsSync(done.path), 'resume: final file missing')
    return `pausedAt=${pausedDone}/${paused.total} bytes; final size=${size} sha=${sha(data).slice(0, 16)}…`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 7.2 pause then cancel removes .part -------------------------------------- */
await suite.run('7.2', 'pause then cancel: .part deleted, no final file', async () => {
  const data = randomData(2 * KiB * KiB)
  const fixture = await startServer({ data, throttle: 10, step: 16 * KiB })
  const dir = path.join(root, 'pause-cancel')
  const { engine } = newEngine(dir, { connections: 4 })
  try {
    const task = engine.add({ url: fixture.url, connections: 4 })
    await waitProgress(engine, task.id)
    engine.pause(task.id)
    const paused = await waitStatus(engine, task.id, 'paused')
    const partPath = `${paused.path}.part`
    assert.ok(fs.existsSync(partPath), `pause-cancel: .part missing while paused (${describeFile(partPath)})`)
    engine.cancel(task.id)
    const canceled = await waitStatus(engine, task.id, 'canceled')
    await waitFileGone(partPath)
    assert.ok(!fs.existsSync(canceled.path), `pause-cancel: final file exists after cancel: ${describeFile(canceled.path)}`)
    assert.deepEqual(listDir(dir).filter((n) => n.endsWith('.part')), [], `pause-cancel: leftover part files ${listDir(dir)}`)
    return `canceled=${canceled.status} part removed`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 7.3 cancel while downloading removes .part ------------------------------- */
await suite.run('7.3', 'cancel during active download: .part deleted, no final file, no zombies', async () => {
  const data = randomData(2 * KiB * KiB)
  const fixture = await startServer({ data, throttle: 10, step: 16 * KiB })
  const dir = path.join(root, 'active-cancel')
  const { engine } = newEngine(dir, { connections: 4 })
  try {
    const task = engine.add({ url: fixture.url, connections: 4 })
    const downloading = await waitProgress(engine, task.id)
    const partPath = `${downloading.path}.part`
    engine.cancel(task.id)
    const canceled = await waitStatus(engine, task.id, 'canceled')
    await waitFileGone(partPath)
    assert.ok(!fs.existsSync(canceled.path), `active-cancel: final file exists: ${describeFile(canceled.path)}`)
    assert.deepEqual(listDir(dir).filter((n) => n.endsWith('.part')), [], `active-cancel: leftover part files ${listDir(dir)}`)
    return 'part removed, no final file'
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 7.4 two pause/resume cycles --------------------------------------------- */
await suite.run('7.4', 'pause/resume twice: partial chunks stay consistent, final hash ok', async () => {
  const data = randomData(2 * KiB * KiB)
  const fixture = await startServer({ data, throttle: 8, step: 16 * KiB })
  const dir = path.join(root, 'pause-twice')
  const { engine } = newEngine(dir, { connections: 4 })
  try {
    const task = engine.add({ url: fixture.url, connections: 4 })
    const stops = []
    for (let round = 1; round <= 2; round += 1) {
      await waitProgress(engine, task.id, round * 32 * KiB)
      engine.pause(task.id)
      const paused = await waitStatus(engine, task.id, 'paused')
      stops.push(paused.done)
      assert.ok(fs.existsSync(`${paused.path}.part`), `round ${round}: .part vanished while paused`)
      assert.ok(paused.done < paused.total || round === 2, `round ${round}: task unexpectedly complete before pause`)
      engine.resume(task.id)
    }
    const done = await waitStatus(engine, task.id, 'completed', { timeout: 30000 })
    assert.equal(shaOf(done.path), sha(data), `pause-twice: SHA256 mismatch got=${shaOf(done.path)} want=${sha(data)}`)
    assert.ok(!fs.existsSync(`${done.path}.part`), 'pause-twice: .part left after completion')
    return `pause points=${stops.join(',')} final sha=${sha(data).slice(0, 16)}…`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 7.5 pausing one task must not disturb a concurrent task ------------------ */
await suite.run('7.5', 'pausing task A does not abort/pause concurrent task B', async () => {
  const dataA = randomData(1_500_000)
  const dataB = randomData(1_500_000)
  const fixtureA = await startServer({ data: dataA, throttle: 10, step: 16 * KiB, disposition: 'attachment; filename="a.bin"' })
  const fixtureB = await startServer({ data: dataB, throttle: 10, step: 16 * KiB, disposition: 'attachment; filename="b.bin"' })
  const dir = path.join(root, 'isolation')
  const { engine } = newEngine(dir, { connections: 4, maxTasks: 2 })
  try {
    const a = engine.add({ url: fixtureA.url, connections: 4 })
    const b = engine.add({ url: fixtureB.url, connections: 4 })
    await waitProgress(engine, a.id, 32 * KiB)
    await waitProgress(engine, b.id, 32 * KiB)
    engine.pause(a.id)
    await waitStatus(engine, a.id, 'paused')
    const bDone = await waitStatus(engine, b.id, 'completed', { timeout: 30000 })
    assert.equal(shaOf(bDone.path), sha(dataB), 'isolation: task B corrupted by pausing A')
    const aPaused = viewOf(engine, a.id)
    assert.equal(aPaused.status, 'paused', `isolation: task A status=${aPaused.status} after pausing`)
    engine.resume(a.id)
    const aDone = await waitStatus(engine, a.id, 'completed', { timeout: 30000 })
    assert.equal(shaOf(aDone.path), sha(dataA), 'isolation: task A corrupted after resume')
    return 'B completed while A paused; A resumed ok'
  } finally {
    engine.dispose()
    await fixtureA.close()
    await fixtureB.close()
  }
})

/* 9.1 maxTasks=1 never over-issues, queue drains --------------------------- */
await suite.run('9.1', 'maxTasks=1: active never exceeds 1, queued tasks all complete', async () => {
  const fixtures = []
  const datas = []
  const dir = path.join(root, 'queue-limit')
  const { engine } = newEngine(dir, { connections: 2, maxTasks: 1 })
  try {
    for (let index = 0; index < 3; index += 1) {
      const data = randomData(300_000 + index * 10_000)
      datas.push(data)
      fixtures.push(await startServer({ data, throttle: 4, step: 16 * KiB, disposition: `attachment; filename="q${index}.bin"` }))
    }
    const tasks = fixtures.map((fixture) => engine.add({ url: fixture.url, connections: 2 }))
    let maxActive = 0
    let maxDownloading = 0
    const started = Date.now()
    while (Date.now() - started < 30000) {
      const snapshot = engine.snapshot()
      maxActive = Math.max(maxActive, snapshot.active)
      maxDownloading = Math.max(maxDownloading, snapshot.tasks.filter((task) => task.status === 'downloading').length)
      if (snapshot.tasks.filter((task) => ['queued', 'downloading'].includes(task.status)).length === 0) break
      await sleep(10)
    }
    assert.ok(maxActive <= 1, `maxTasks=1 violated: observed active=${maxActive}`)
    assert.ok(maxDownloading <= 1, `maxTasks=1 violated: observed ${maxDownloading} downloading tasks`)
    for (let index = 0; index < tasks.length; index += 1) {
      const view = await waitStatus(engine, tasks[index].id, 'completed', { timeout: 30000 })
      assert.equal(shaOf(view.path), sha(datas[index]), `queue task ${index}: SHA256 mismatch`)
    }
    assert.deepEqual(listDir(dir).filter((n) => n.endsWith('.part')), [], 'queue: leaked part files')
    return `3 tasks serialized (maxActive=${maxActive}, maxDownloading=${maxDownloading})`
  } finally {
    engine.dispose()
    for (const fixture of fixtures) await fixture.close()
  }
})

/* 9.2 queue continues after a failed task ---------------------------------- */
await suite.run('9.2', 'maxTasks=1: failed task does not stall the queue', async () => {
  const broken = await startServer({
    size: 10 * KiB,
    onRequest: (req, res, ctx) => {
      ctx.noteStatus(500)
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end('boom')
      return true
    },
  })
  const data = randomData(300_000)
  const good = await startServer({ data, disposition: 'attachment; filename="after-failure.bin"' })
  const dir = path.join(root, 'queue-after-failure')
  const { engine } = newEngine(dir, { maxTasks: 1 })
  try {
    const failedTask = engine.add({ url: broken.url })
    const goodTask = engine.add({ url: good.url })
    const failed = await waitStatus(engine, failedTask.id, 'failed', { timeout: 30000 })
    assert.ok(failed.error, 'failed task should carry an error message')
    const done = await waitStatus(engine, goodTask.id, 'completed', { timeout: 30000 })
    assert.equal(shaOf(done.path), sha(data), 'queue-after-failure: second task corrupted')
    assert.ok(!fs.existsSync(failedTask.path || path.join(dir, 'never')), 'failed task left a final file')
    return `failed error=${JSON.stringify(failed.error)}; queued task completed sha=${sha(data).slice(0, 16)}…`
  } finally {
    engine.dispose()
    await broken.close()
    await good.close()
  }
})

/* 9.3 maxTasks=2: exactly two parallel, all complete ----------------------- */
await suite.run('9.3', 'maxTasks=2: two concurrent slots used, never exceeded; all 4 complete', async () => {
  const fixtures = []
  const datas = []
  const dir = path.join(root, 'queue-two')
  const { engine } = newEngine(dir, { connections: 2, maxTasks: 2 })
  try {
    for (let index = 0; index < 4; index += 1) {
      const data = randomData(400_000)
      datas.push(data)
      fixtures.push(await startServer({ data, throttle: 4, step: 16 * KiB, disposition: `attachment; filename="m${index}.bin"` }))
    }
    const tasks = fixtures.map((fixture) => engine.add({ url: fixture.url, connections: 2 }))
    let maxActive = 0
    const started = Date.now()
    while (Date.now() - started < 40000) {
      const snapshot = engine.snapshot()
      maxActive = Math.max(maxActive, snapshot.active)
      if (snapshot.tasks.filter((task) => ['queued', 'downloading'].includes(task.status)).length === 0) break
      await sleep(10)
    }
    assert.ok(maxActive <= 2, `maxTasks=2 violated: observed active=${maxActive}`)
    assert.ok(maxActive >= 2, `maxTasks=2 never used both slots: observed active=${maxActive}`)
    for (let index = 0; index < tasks.length; index += 1) {
      const view = await waitStatus(engine, tasks[index].id, 'completed', { timeout: 30000 })
      assert.equal(shaOf(view.path), sha(datas[index]), `queue2 task ${index}: SHA256 mismatch`)
    }
    return `4 tasks, maxActive=${maxActive}`
  } finally {
    engine.dispose()
    for (const fixture of fixtures) await fixture.close()
  }
})

/* 10.1 same URL added twice concurrently ----------------------------------- */
await suite.run('10.1', 'same URL added twice: both tasks must complete to distinct, intact files', async () => {
  const data = randomData(2 * KiB * KiB)
  const fixture = await startServer({ data, throttle: 5, step: 16 * KiB })
  const dir = path.join(root, 'same-url-twice')
  const { engine } = newEngine(dir, { connections: 8, maxTasks: 2 })
  try {
    const first = engine.add({ url: fixture.url })
    const second = engine.add({ url: fixture.url })
    const firstDone = await waitTerminal(engine, first.id, { timeout: 30000 })
    const secondDone = await waitTerminal(engine, second.id, { timeout: 30000 })
    const dirListing = listDir(dir).map((name) => `${name}(${describeFile(path.join(dir, name))})`).join(', ')
    const wanted = sha(data)
    const gotFirst = firstDone.path && fs.existsSync(firstDone.path) ? shaOf(firstDone.path) : 'missing'
    assert.equal(
      firstDone.status,
      'completed',
      `task A status=${firstDone.status} error=${JSON.stringify(firstDone.error)} path=${JSON.stringify(firstDone.path)}`,
    )
    assert.equal(
      secondDone.status,
      'completed',
      `task B status=${secondDone.status} error=${JSON.stringify(secondDone.error)} path=${JSON.stringify(secondDone.path)}; ` +
        `wanted sha=${wanted} on-disk taskA sha=${gotFirst}; dir=${dirListing}`,
    )
    assert.notEqual(
      path.resolve(firstDone.path),
      path.resolve(secondDone.path),
      `both tasks resolved to the same file: ${firstDone.path}`,
    )
    assert.equal(shaOf(firstDone.path), sha(data), `task A hash mismatch got=${shaOf(firstDone.path)} want=${sha(data)}`)
    assert.equal(shaOf(secondDone.path), sha(data), `task B hash mismatch got=${shaOf(secondDone.path)} want=${sha(data)}`)
    assert.deepEqual(listDir(dir).filter((n) => n.endsWith('.part')), [], `leftover part files: ${listDir(dir)}`)
    return `paths=${path.basename(firstDone.path)} / ${path.basename(secondDone.path)}`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 10.2 different sources, same target filename concurrently ---------------- */
await suite.run('10.2', 'two different URLs with same filename concurrently: no cross-corruption', async () => {
  const dataA = randomData(2 * KiB * KiB)
  const dataB = randomData(2 * KiB * KiB) // deliberately different bytes, same length
  const fixtureA = await startServer({ data: dataA, throttle: 5, step: 16 * KiB, disposition: 'attachment; filename="shared-name.bin"' })
  const fixtureB = await startServer({ data: dataB, throttle: 5, step: 16 * KiB, disposition: 'attachment; filename="shared-name.bin"' })
  const dir = path.join(root, 'same-name-two-sources')
  const { engine } = newEngine(dir, { connections: 8, maxTasks: 2 })
  try {
    const taskA = engine.add({ url: fixtureA.url })
    const taskB = engine.add({ url: fixtureB.url })
    const viewA = await waitTerminal(engine, taskA.id, { timeout: 30000 })
    const viewB = await waitTerminal(engine, taskB.id, { timeout: 30000 })
    const files = listDir(dir).filter((name) => !['state.json', 'settings.json'].includes(name) && !name.endsWith('.part'))
    const hashes = files.map((name) => ({ name, sha: shaOf(path.join(dir, name)), size: fs.statSync(path.join(dir, name)).size }))
    const wantedA = sha(dataA)
    const wantedB = sha(dataB)
    const detail = `statusA=${viewA.status} errorA=${JSON.stringify(viewA.error)} statusB=${viewB.status} errorB=${JSON.stringify(viewB.error)} ` +
      `wantedA=${wantedA} wantedB=${wantedB} files=${JSON.stringify(hashes)}`
    assert.equal(viewA.status, 'completed', `source A task not completed: ${detail}`)
    assert.equal(viewB.status, 'completed', `source B task not completed: ${detail}`)
    assert.notEqual(path.resolve(viewA.path), path.resolve(viewB.path), `same target path: ${detail}`)
    assert.ok(hashes.some((row) => row.sha === wantedA), `no file matches source A (${wantedA}): ${detail}`)
    assert.ok(hashes.some((row) => row.sha === wantedB), `no file matches source B (${wantedB}): ${detail}`)
    return `files=${files.map((row) => row.name).join(',')}`
  } finally {
    engine.dispose()
    await fixtureA.close()
    await fixtureB.close()
  }
})

/* 11.1 completed task survives restart ------------------------------------- */
await suite.run('11.1', 'restart: completed task still completed, file path/hash intact', async () => {
  const data = randomData(150_000)
  const fixture = await startServer({ data, disposition: 'attachment; filename="persisted.bin"' })
  const dir = path.join(root, 'restart-completed')
  const stateFile = path.join(dir, 'state.json')
  const first = newEngine(dir, { stateFile })
  let savedPath = ''
  try {
    const task = first.engine.add({ url: fixture.url })
    const done = await waitStatus(first.engine, task.id, 'completed')
    savedPath = done.path
    assert.equal(shaOf(savedPath), sha(data), 'precondition: first engine download corrupted')
  } finally {
    first.engine.dispose()
  }
  await sleep(120) // let any pending persist settle
  const second = newEngine(dir, { stateFile })
  try {
    const tasks = second.engine.snapshot().tasks
    assert.equal(tasks.length, 1, `restart: expected 1 restored task, got ${JSON.stringify(tasks.map((t) => t.status))}`)
    assert.equal(tasks[0].status, 'completed', `restart: completed task restored as ${tasks[0].status}`)
    assert.equal(tasks[0].path, savedPath, 'restart: completed task lost its path')
    assert.ok(fs.existsSync(savedPath), 'restart: completed file missing')
    assert.equal(shaOf(savedPath), sha(data), 'restart: completed file hash changed')
    return `status=${tasks[0].status} path=${path.basename(savedPath)}`
  } finally {
    second.engine.dispose()
    await fixture.close()
  }
})

/* 11.2 mid-download dispose, immediate reopen -> failed (not completed) ---- */
await suite.run('11.2', 'restart mid-download (immediate reopen): unfinished task is failed, never completed', async () => {
  const data = randomData(2 * KiB * KiB)
  const fixture = await startServer({ data, throttle: 10, step: 16 * KiB, disposition: 'attachment; filename="interrupted.bin"' })
  const dir = path.join(root, 'restart-mid')
  const stateFile = path.join(dir, 'state.json')
  const first = newEngine(dir, { stateFile, connections: 4 })
  let taskId = ''
  try {
    const task = first.engine.add({ url: fixture.url, connections: 4 })
    taskId = task.id
    await waitProgress(first.engine, taskId, 32 * KiB)
  } finally {
    first.engine.dispose() // persists tasks mid-download
  }
  const second = newEngine(dir, { stateFile, connections: 4 })
  try {
    const restored = second.engine.snapshot().tasks.find((row) => row.id === taskId)
    assert.ok(restored, 'restart-mid: interrupted task disappeared from state')
    assert.notEqual(restored.status, 'completed', 'restart-mid: interrupted task falsely reported completed')
    assert.equal(restored.status, 'failed', `restart-mid: unfinished task restored as ${restored.status} (expected failed)`)
    assert.ok(restored.error, 'restart-mid: failed task has no error message')
    const partPath = `${restored.path}.part`
    assert.ok(fs.existsSync(partPath), `restart-mid: partial .part missing after restart (${describeFile(partPath)})`)
    return `restored=${restored.status} error=${JSON.stringify(restored.error)} part=${fs.statSync(partPath).size}B`
  } finally {
    second.engine.dispose()
    await fixture.close()
  }
})

/* 11.2b same but reopen after the late persist ---------------------------- */
await suite.run('11.2b', 'restart mid-download (reopen after 900ms): unfinished task still failed per spec', async () => {
  const data = randomData(2 * KiB * KiB)
  const fixture = await startServer({ data, throttle: 10, step: 16 * KiB, disposition: 'attachment; filename="interrupted-late.bin"' })
  const dir = path.join(root, 'restart-mid-late')
  const stateFile = path.join(dir, 'state.json')
  const first = newEngine(dir, { stateFile, connections: 4 })
  let taskId = ''
  try {
    const task = first.engine.add({ url: fixture.url, connections: 4 })
    taskId = task.id
    await waitProgress(first.engine, taskId, 32 * KiB)
  } finally {
    first.engine.dispose()
  }
  await sleep(900)
  const second = newEngine(dir, { stateFile, connections: 4 })
  try {
    const restored = second.engine.snapshot().tasks.find((row) => row.id === taskId)
    assert.ok(restored, 'restart-mid-late: interrupted task disappeared from state')
    assert.notEqual(restored.status, 'completed', 'restart-mid-late: interrupted task falsely reported completed')
    assert.equal(
      restored.status,
      'failed',
      `restart-mid-late: status depends on timing — got ${restored.status} after 900ms (immediate reopen gives failed); error=${JSON.stringify(restored.error)}`,
    )
    return `restored=${restored.status}`
  } finally {
    second.engine.dispose()
    await fixture.close()
  }
})

/* 11.3 resume the failed task after restart -------------------------------- */
await suite.run('11.3', 'restart: resume failed/interrupted task completes with correct SHA256', async () => {
  const data = randomData(2 * KiB * KiB)
  const fixture = await startServer({ data, throttle: 10, step: 16 * KiB, disposition: 'attachment; filename="restart-resume.bin"' })
  const dir = path.join(root, 'restart-resume')
  const stateFile = path.join(dir, 'state.json')
  const first = newEngine(dir, { stateFile, connections: 4 })
  let taskId = ''
  let partPath = ''
  try {
    const task = first.engine.add({ url: fixture.url, connections: 4 })
    taskId = task.id
    const progress = await waitProgress(first.engine, taskId, 32 * KiB)
    partPath = `${progress.path}.part`
  } finally {
    first.engine.dispose()
  }
  await sleep(120)
  const second = newEngine(dir, { stateFile, connections: 4 })
  try {
    const restored = second.engine.snapshot().tasks.find((row) => row.id === taskId)
    assert.ok(restored, 'restart-resume: task lost')
    assert.ok(['failed', 'paused'].includes(restored.status), `restart-resume: unexpected status ${restored.status}`)
    second.engine.resume(taskId)
    const done = await waitStatus(second.engine, taskId, 'completed', { timeout: 30000 })
    assert.equal(fs.statSync(done.path).size, data.length, 'restart-resume: size mismatch')
    assert.equal(shaOf(done.path), sha(data), `restart-resume: SHA256 mismatch got=${shaOf(done.path)} want=${sha(data)}`)
    assert.ok(!fs.existsSync(partPath), 'restart-resume: .part left behind')
    return `resumed from ${restored.status}; sha=${sha(data).slice(0, 16)}…`
  } finally {
    second.engine.dispose()
    await fixture.close()
  }
})

/* 11.4 a disposed engine must not clobber the new engine's state ----------- */
await suite.run('11.4', 'dispose then new engine on same stateFile: old engine must not overwrite new state', async () => {
  const slowData = randomData(3 * KiB * KiB)
  const slow = await startServer({ data: slowData, throttle: 10, step: 16 * KiB, disposition: 'attachment; filename="slow.bin"' })
  const quickData = randomData(120_000)
  const quick = await startServer({ data: quickData, disposition: 'attachment; filename="quick.bin"' })
  const dir = path.join(root, 'stale-persist')
  const stateFile = path.join(dir, 'state.json')
  const first = newEngine(dir, { stateFile, connections: 4 })
  let slowId = ''
  try {
    const task = first.engine.add({ url: slow.url, connections: 4 })
    slowId = task.id
    await waitProgress(first.engine, slowId, 32 * KiB)
  } finally {
    first.engine.dispose() // schedules a delayed persist after abort handling
  }
  const second = newEngine(dir, { stateFile, connections: 4 })
  let quickId = ''
  try {
    const task = second.engine.add({ url: quick.url, connections: 4 })
    quickId = task.id
    await waitStatus(second.engine, quickId, 'completed', { timeout: 30000 })
  } finally {
    second.engine.dispose()
  }
  await sleep(1000) // old engine's 400ms delayed persist has fired by now
  const third = newEngine(dir, { stateFile, connections: 4 })
  try {
    const tasks = third.engine.snapshot().tasks
    const quickRow = tasks.find((row) => row.id === quickId)
    assert.ok(
      quickRow,
      `state clobbered: new engine's completed task ${quickId} vanished after old engine's delayed persist; ` +
        `restored tasks=${JSON.stringify(tasks.map((row) => ({ id: row.id, status: row.status, filename: row.filename })))}`,
    )
    assert.equal(quickRow.status, 'completed', `state clobbered: task ${quickId} status=${quickRow.status}`)
    return `quick task survived restart (${tasks.length} tasks)`
  } finally {
    third.engine.dispose()
    await slow.close()
    await quick.close()
  }
})

suite.finish()
await cleanup(root)
