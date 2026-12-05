/**
 * Audit suite 1 — content integrity and protocol paths.
 *
 * Cases: #1 segmented 16-conn 3MB+, #2 Range->200 fallback, #3 302 redirect
 * (range + single stream), #4 boundary sizes 0/1/chunk-size/2-chunks,
 * #5 unicode & hostile filenames, #6 no-overwrite naming, #12 chunked body.
 *
 * Run: node tests/audit/01-content.mjs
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
  waitStatus,
  waitTerminal,
  startServer,
  startRedirectServer,
  startSuite,
  cleanup,
  describeFile,
  listDir,
  assert,
} from './helpers.mjs'

const root = await makeTmpRoot('content')
const suite = startSuite('01-content (integrity / protocol / naming)')

function partFiles(dir) {
  return listDir(dir).filter((name) => name.endsWith('.part'))
}

function shaOfFile(file) {
  return sha(fs.readFileSync(file))
}

async function expectCompletedTask(engine, id, data, dir, label) {
  const view = await waitTerminal(engine, id)
  assert.equal(
    view.status,
    'completed',
    `${label}: expected completed, got status=${view.status} error=${JSON.stringify(view.error)}; dir=${JSON.stringify(listDir(dir))}`,
  )
  assert.equal(view.done, data.length, `${label}: done=${view.done} expected=${data.length}`)
  assert.equal(view.total, data.length, `${label}: total=${view.total} expected=${data.length}`)
  assert.ok(view.path, `${label}: completed task has empty path`)
  assert.ok(fs.existsSync(view.path), `${label}: completed path missing: ${view.path}`)
  const stat = fs.statSync(view.path)
  assert.equal(stat.size, data.length, `${label}: on-disk size ${stat.size} != ${data.length}`)
  const actual = fs.readFileSync(view.path)
  assert.equal(
    sha(actual),
    sha(data),
    `${label}: SHA256 mismatch got=${sha(actual)} want=${sha(data)} size=${stat.size}`,
  )
  assert.ok(!fs.existsSync(`${view.path}.part`), `${label}: .part left behind next to final file`)
  assert.deepEqual(partFiles(dir), [], `${label}: leaked .part files: ${partFiles(dir).join(', ')}`)
  return view
}

/* 1. segmented: 16 connections, 3MB+ file ---------------------------------- */
await suite.run('1', '16-connection segmented 3.4MB file: byte-exact + parallel + no .part', async () => {
  const data = randomData(3_400_000)
  const fixture = await startServer({ data, throttle: 2, step: 16 * KiB })
  const dir = path.join(root, 'segmented')
  const { engine } = newEngine(dir, { connections: 16, maxTasks: 2 })
  try {
    const task = engine.add({ url: fixture.url, connections: 16 })
    const view = await expectCompletedTask(engine, task.id, data, dir, 'segmented')
    assert.ok(
      fixture.stats.rangeRequests >= 10,
      `expected >=10 range requests for a 3.4MB/16-connection download, saw ${fixture.stats.rangeRequests}`,
    )
    assert.ok(
      fixture.stats.maxConcurrent >= 4,
      `expected real parallel range requests, maxConcurrent=${fixture.stats.maxConcurrent} rangeRequests=${fixture.stats.rangeRequests}`,
    )
    return `size=${data.length} sha=${sha(data).slice(0, 16)}… maxConcurrent=${fixture.stats.maxConcurrent} rangeReq=${fixture.stats.rangeRequests}`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 2a. plain no-range server -> single stream ------------------------------- */
await suite.run('2a', 'Range ignored (no Accept-Ranges): probe falls back to single stream, hash ok', async () => {
  const data = randomData(2 * KiB * KiB)
  const fixture = await startServer({ data, ignoreRange: true, advertiseRanges: false })
  const dir = path.join(root, 'no-range')
  const { engine } = newEngine(dir)
  try {
    const task = engine.add({ url: fixture.url })
    const view = await expectCompletedTask(engine, task.id, data, dir, 'no-range')
    return `size=${data.length} sha=${sha(data).slice(0, 16)}…`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 2b. HEAD advertises Accept-Ranges but range GET -> 200 ------------------- */
await suite.run('2b', 'HEAD advertises Accept-Ranges but GET Range returns 200: must fall back, not fail', async () => {
  const data = randomData(1 * KiB * KiB)
  const fixture = await startServer({ data, ignoreRange: true, advertiseRanges: true })
  const dir = path.join(root, 'misleading-accept-ranges')
  const { engine } = newEngine(dir)
  try {
    const task = engine.add({ url: fixture.url })
    const view = await waitTerminal(engine, task.id, { timeout: 30000 })
    assert.equal(
      view.status,
      'completed',
      `expected automatic single-stream fallback after Range->200, got status=${view.status} error=${JSON.stringify(view.error)}; ` +
        `final=${describeFile(path.join(dir, 'file.bin'))} dir=${JSON.stringify(listDir(dir))}`,
    )
    const finalPath = view.path
    assert.ok(finalPath && fs.existsSync(finalPath), `completed but file missing (final=${describeFile(finalPath)})`)
    assert.equal(fs.statSync(finalPath).size, data.length, 'fallback file size mismatch')
    assert.equal(sha(fs.readFileSync(finalPath)), sha(data), 'fallback file SHA256 mismatch')
    return `size=${data.length} sha=${sha(data).slice(0, 16)}…`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 3a. 302 redirect -> range server ----------------------------------------- */
await suite.run('3a', '302 redirect to another local server (Range honoured): hash + redirected filename', async () => {
  const data = randomData(1_500_000)
  const target = await startServer({
    data,
    disposition: 'attachment; filename="via-redirect.bin"',
    throttle: 1,
  })
  const redirector = await startRedirectServer(target.url)
  const dir = path.join(root, 'redirect-range')
  const { engine } = newEngine(dir)
  try {
    const task = engine.add({ url: redirector.url })
    const view = await expectCompletedTask(engine, task.id, data, dir, 'redirect-range')
    assert.equal(path.basename(view.path), 'via-redirect.bin', `filename from redirected disposition lost: ${view.path}`)
    assert.ok(target.stats.rangeRequests >= 2, `expected range requests to hit redirected target, saw ${target.stats.rangeRequests}`)
    assert.ok(redirector.stats.total >= 2, `expected downloads to go through redirector, saw ${redirector.stats.total}`)
    return `size=${data.length} sha=${sha(data).slice(0, 16)}… targetRangeReq=${target.stats.rangeRequests}`
  } finally {
    engine.dispose()
    await redirector.close()
    await target.close()
  }
})

/* 3b. 302 redirect -> no-range server (single stream) ---------------------- */
await suite.run('3b', '302 redirect to no-Range server (single stream): file still complete', async () => {
  const data = randomData(900_000)
  const target = await startServer({
    data,
    ignoreRange: true,
    advertiseRanges: false,
    disposition: 'attachment; filename="streamed-via-redirect.bin"',
  })
  const redirector = await startRedirectServer(target.url)
  const dir = path.join(root, 'redirect-stream')
  const { engine } = newEngine(dir)
  try {
    const task = engine.add({ url: redirector.url })
    const view = await expectCompletedTask(engine, task.id, data, dir, 'redirect-stream')
    assert.equal(path.basename(view.path), 'streamed-via-redirect.bin')
    return `size=${data.length} sha=${sha(data).slice(0, 16)}…`
  } finally {
    engine.dispose()
    await redirector.close()
    await target.close()
  }
})

/* 4. boundary sizes -------------------------------------------------------- */
await suite.run('4.1', '0-byte file: completes, empty file, no .part, sha of empty', async () => {
  const data = Buffer.alloc(0)
  const fixture = await startServer({ data })
  const dir = path.join(root, 'zero-byte')
  const { engine } = newEngine(dir)
  try {
    const task = engine.add({ url: fixture.url })
    const view = await waitTerminal(engine, task.id)
    assert.equal(view.status, 'completed', `0-byte: status=${view.status} error=${JSON.stringify(view.error)}`)
    assert.ok(fs.existsSync(view.path), `0-byte: final file missing (${describeFile(view.path)})`)
    assert.equal(fs.statSync(view.path).size, 0, '0-byte: final file not empty')
    assert.equal(sha(fs.readFileSync(view.path)), sha(data), '0-byte: sha mismatch')
    assert.deepEqual(partFiles(dir), [], `0-byte: leaked part files ${partFiles(dir)}`)
    return `size=0 sha=${sha(data).slice(0, 16)}…`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

await suite.run('4.2', '1-byte file with Range support: completes with exact content', async () => {
  const data = Buffer.from([0x5a])
  const fixture = await startServer({ data })
  const dir = path.join(root, 'one-byte')
  const { engine } = newEngine(dir, { connections: 16 })
  try {
    const task = engine.add({ url: fixture.url })
    await expectCompletedTask(engine, task.id, data, dir, 'one-byte')
    return 'size=1 sha=' + sha(data).slice(0, 16) + '…'
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

await suite.run('4.3', 'file exactly one chunk size (256 KiB): one 206 range, hash ok', async () => {
  const data = randomData(256 * KiB)
  const fixture = await startServer({ data })
  const dir = path.join(root, 'exact-chunk')
  const { engine } = newEngine(dir, { connections: 8 })
  try {
    const task = engine.add({ url: fixture.url })
    await expectCompletedTask(engine, task.id, data, dir, 'exact-chunk')
    assert.ok(fixture.stats.rangeRequests >= 2, `expected probe + one chunk range request, saw ${fixture.stats.rangeRequests}`)
    return `size=${data.length} sha=${sha(data).slice(0, 16)}… rangeReq=${fixture.stats.rangeRequests}`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

await suite.run('4.4', 'file exactly two chunks (512 KiB): boundary of last chunk, hash ok', async () => {
  const data = randomData(512 * KiB)
  const fixture = await startServer({ data })
  const dir = path.join(root, 'two-chunks')
  const { engine } = newEngine(dir, { connections: 8 })
  try {
    const task = engine.add({ url: fixture.url })
    await expectCompletedTask(engine, task.id, data, dir, 'two-chunks')
    return `size=${data.length} sha=${sha(data).slice(0, 16)}… rangeReq=${fixture.stats.rangeRequests}`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 5. unicode / hostile filenames ------------------------------------------ */
await suite.run('5.1', "Content-Disposition filename*=UTF-8'' 中文/emoji -> exact on-disk name", async () => {
  const data = randomData(300_000)
  const wanted = '中文-测试🎉.bin'
  const fixture = await startServer({
    data,
    disposition: `attachment; filename*=UTF-8''${encodeURIComponent(wanted)}`,
  })
  const dir = path.join(root, 'unicode')
  const { engine } = newEngine(dir)
  try {
    const task = engine.add({ url: fixture.url })
    const view = await expectCompletedTask(engine, task.id, data, dir, 'unicode-name')
    assert.equal(path.basename(view.path), wanted, `unicode filename mangled: got ${JSON.stringify(path.basename(view.path))} want ${JSON.stringify(wanted)}`)
    assert.equal(view.filename, wanted, `view.filename=${JSON.stringify(view.filename)}`)
    return `filename=${wanted} size=${data.length}`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

await suite.run('5.2', 'percent-encoded unicode filename from URL path -> decoded on disk', async () => {
  const data = randomData(200_000)
  const wanted = '报告-📦.dat'
  const fixture = await startServer({ data, path: `/${encodeURIComponent(wanted)}`, advertiseRanges: true })
  const dir = path.join(root, 'unicode-url')
  const { engine } = newEngine(dir)
  try {
    const task = engine.add({ url: fixture.url })
    const view = await expectCompletedTask(engine, task.id, data, dir, 'unicode-url')
    assert.equal(path.basename(view.path), wanted, `URL filename not decoded: ${JSON.stringify(path.basename(view.path))}`)
    return `filename=${wanted}`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

await suite.run('5.3', 'path-traversal filename "../../evil.bin" is contained in download dir', async () => {
  const data = randomData(64 * KiB)
  const fixture = await startServer({ data, disposition: 'attachment; filename="../../evil-escape.bin"' })
  const dir = path.join(root, 'traversal')
  const { engine } = newEngine(dir)
  try {
    const task = engine.add({ url: fixture.url })
    const view = await expectCompletedTask(engine, task.id, data, dir, 'traversal')
    assert.equal(path.basename(view.path), 'evil-escape.bin', `unexpected escaped name ${view.path}`)
    assert.ok(path.resolve(view.path).startsWith(path.resolve(dir) + path.sep), `file escaped download dir: ${view.path}`)
    assert.ok(!fs.existsSync(path.resolve(dir, '..', 'evil-escape.bin')), 'file was written outside the download dir')
    return `path=${path.basename(view.path)}`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

await suite.run('5.4', 'long CJK filename (>255 UTF-8 bytes): must be truncated to a usable name, not fail', async () => {
  const data = randomData(100_000)
  const longName = `${'中'.repeat(200)}.bin` // 204 chars / 532 UTF-8 bytes after the engine's char-based cap
  const fixture = await startServer({
    data,
    disposition: `attachment; filename*=UTF-8''${encodeURIComponent(longName)}`,
  })
  const dir = path.join(root, 'long-cjk-name')
  const { engine } = newEngine(dir)
  try {
    const task = engine.add({ url: fixture.url })
    const view = await waitTerminal(engine, task.id, { timeout: 30000 })
    assert.equal(
      view.status,
      'completed',
      `long-cjk-name: status=${view.status} error=${JSON.stringify(view.error)}; ` +
        `the engine caps filenames at 180 CHARACTERS, not 255 BYTES (sanitizeFilename), so CJK/emoji names overflow NAME_MAX`,
    )
    const basename = path.basename(view.path)
    assert.ok(
      Buffer.byteLength(basename) <= 255,
      `long-cjk-name: on-disk name is ${Buffer.byteLength(basename)} bytes (> NAME_MAX 255): ${basename.slice(0, 20)}…`,
    )
    assert.equal(shaOfFile(view.path), sha(data), 'long-cjk-name: SHA256 mismatch')
    return `nameBytes=${Buffer.byteLength(basename)}`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 6. no overwrite --------------------------------------------------------- */
await suite.run('6', 'existing same-name file: download picks a new name, old file untouched', async () => {
  const data = randomData(400_000)
  const fixture = await startServer({ data, disposition: 'attachment; filename="report.pdf"' })
  const dir = path.join(root, 'collision')
  fs.mkdirSync(dir, { recursive: true })
  const oldPath = path.join(dir, 'report.pdf')
  fs.writeFileSync(oldPath, 'OLD-CONTENT')
  const { engine } = newEngine(dir)
  try {
    const task = engine.add({ url: fixture.url })
    const view = await expectCompletedTask(engine, task.id, data, dir, 'collision')
    assert.notEqual(path.resolve(view.path), path.resolve(oldPath), 'new download overwrote the existing file')
    assert.equal(fs.readFileSync(oldPath, 'utf8'), 'OLD-CONTENT', 'existing file content changed')
    assert.equal(path.basename(view.path), 'report (1).pdf', `unexpected dedupe name ${path.basename(view.path)}`)
    return `new=${path.basename(view.path)} old=report.pdf untouched`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

/* 12. chunked (no content-length) ----------------------------------------- */
await suite.run('12', 'server sends chunked body (no content-length): single stream complete', async () => {
  const data = randomData(700_000)
  const fixture = await startServer({
    data,
    ignoreRange: true,
    advertiseRanges: false,
    chunked: true,
    headNoLength: true,
  })
  const dir = path.join(root, 'chunked')
  const { engine } = newEngine(dir)
  try {
    const task = engine.add({ url: fixture.url })
    const view = await waitTerminal(engine, task.id)
    assert.equal(view.status, 'completed', `chunked: status=${view.status} error=${JSON.stringify(view.error)}`)
    assert.ok(view.path && fs.existsSync(view.path), `chunked: final missing (${describeFile(view.path)})`)
    const size = fs.statSync(view.path).size
    assert.equal(size, data.length, `chunked: size ${size} != ${data.length}`)
    assert.equal(sha(fs.readFileSync(view.path)), sha(data), 'chunked: SHA256 mismatch')
    assert.equal(view.done, data.length, `chunked: view.done=${view.done} expected ${data.length}`)
    assert.equal(view.total, data.length, `chunked: view.total=${view.total} expected ${data.length}`)
    assert.deepEqual(partFiles(dir), [], `chunked: leaked part files ${partFiles(dir)}`)
    return `size=${data.length} sha=${sha(data).slice(0, 16)}…`
  } finally {
    engine.dispose()
    await fixture.close()
  }
})

suite.finish()
await cleanup(root)
