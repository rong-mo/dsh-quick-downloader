import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { once } from 'node:events'
import { DownloaderEngine } from '../engine.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qd-folder-test-'))
const files = {
  '/repo/a.txt': 'AAA',
  '/repo/sub/b.txt': 'BBBB',
  '/repo/sub/deep/c.txt': 'CCCCC',
}
let requests = 0
const server = http.createServer((req, res) => {
  requests += 1
  const body = files[req.url]
  if (!body) { res.writeHead(404); res.end(); return }
  res.writeHead(200, { 'content-length': String(Buffer.byteLength(body)), 'accept-ranges': 'bytes', 'content-type': 'text/plain' })
  res.end(req.method === 'HEAD' ? undefined : body)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = 'http://127.0.0.1:' + server.address().port

const settings = {
  dir: path.join(root, 'out'),
  maxTasks: 3,
  connections: 2,
  stateFile: path.join(root, 'tasks.json'),
  settingsFile: path.join(root, 'settings.json'),
}
const waitSettled = async (engine, id, ms = 20000) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const view = engine.snapshot().tasks.find((task) => task.id === id)
    if (view && ['completed', 'failed', 'canceled', 'paused'].includes(view.status)) return view
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error('folder task did not settle')
}

let engine = new DownloaderEngine(settings)
try {
  /* 1. a folder keeps its structure and completes only when every child does */
  const folder = engine.addFolder({
    url: base + '/repo',
    name: 'repo',
    files: [
      { url: base + '/repo/a.txt', path: 'a.txt', size: 3 },
      { url: base + '/repo/sub/b.txt', path: 'sub/b.txt', size: 4 },
      { url: base + '/repo/sub/deep/c.txt', path: 'sub/deep/c.txt', size: 5 },
    ],
  })
  assert.equal(folder.folder.total, 3)
  const done = await waitSettled(engine, folder.id)
  assert.equal(done.status, 'completed')
  assert.equal(done.done, 3, 'every child file counts once')
  assert.equal(done.folder.percent, 100)
  const out = path.join(root, 'out', 'repo')
  assert.equal(fs.readFileSync(path.join(out, 'a.txt'), 'utf8'), 'AAA')
  assert.equal(fs.readFileSync(path.join(out, 'sub', 'b.txt'), 'utf8'), 'BBBB')
  assert.equal(fs.readFileSync(path.join(out, 'sub', 'deep', 'c.txt'), 'utf8'), 'CCCCC')
  assert.ok(done.folder.children.every((child) => child.status === 'completed'))
  assert.equal(done.folder.children[1].path, 'sub/b.txt', 'child paths keep their folder structure')

  /* 2. a second folder of the same name must not overwrite the first */
  const second = engine.addFolder({ url: base + '/repo', name: 'repo', files: [{ url: base + '/repo/a.txt', path: 'a.txt' }] })
  const secondDone = await waitSettled(engine, second.id)
  assert.equal(secondDone.status, 'completed')
  assert.notEqual(secondDone.folder.root, done.folder.root)
  assert.match(secondDone.folder.root, /repo \(1\)$/)
  assert.equal(fs.readFileSync(path.join(out, 'a.txt'), 'utf8'), 'AAA', 'the first folder is untouched')

  /* 3. one failing file fails the folder, and the error code is the child's */
  const broken = engine.addFolder({
    url: base + '/repo',
    name: 'broken',
    files: [
      { url: base + '/repo/a.txt', path: 'a.txt' },
      { url: base + '/repo/nope.bin', path: 'nope.bin' },
    ],
  })
  const brokenDone = await waitSettled(engine, broken.id, 30000)
  assert.equal(brokenDone.status, 'failed')
  assert.equal(brokenDone.folder.done, 1)
  assert.ok(brokenDone.errorCode, 'the folder reports the failing child code')

  /* 4. escaping paths are refused before anything is written */
  assert.throws(() => engine.addFolder({ url: base + '/repo', name: 'evil', files: [{ url: base + '/repo/a.txt', path: '../escape.txt' }] }), (error) => error.code === 'INVALID_NAME')
  assert.throws(() => engine.addFolder({ url: base + '/repo', name: 'evil2', files: [{ url: base + '/repo/a.txt', path: '/etc/passwd' }] }), (error) => error.code === 'INVALID_NAME')
  assert.throws(() => engine.addFolder({ url: base + '/repo', name: 'empty', files: [] }), (error) => error.code === 'SELECTION_INVALID')
  assert.equal(fs.existsSync(path.join(root, 'out', 'escape.txt')), false)

  /* 5. cancel stops the folder; resume queues it again */
  const cancelable = engine.addFolder({
    url: base + '/repo', name: 'cancelme',
    files: Array.from({ length: 6 }, (_, index) => ({ url: base + '/repo/a.txt', path: 'f' + index + '.txt' })),
  })
  engine.cancel(cancelable.id)
  const canceled = engine.snapshot().tasks.find((task) => task.id === cancelable.id)
  assert.equal(canceled.status, 'canceled')
  engine.resume(cancelable.id)
  const resumed = await waitSettled(engine, cancelable.id, 30000)
  assert.equal(resumed.status, 'completed', 'resuming a canceled folder queues its remaining files')

  /* 6. folder tasks restore after a restart: children are not serialised, the
     process-wide state file must still be written without throwing */
  const state = JSON.parse(fs.readFileSync(settings.stateFile, 'utf8'))
  assert.ok(Array.isArray(state.tasks))
  assert.ok(state.tasks.some((row) => row.url === base + '/repo'))
  assert.ok(requests > 0)
  console.log('ok folder download: structure, collision suffix, failure propagation, path escape refusal, cancel/resume, state file')
} finally {
  engine.dispose()
  engine = new DownloaderEngine(settings)
  engine.dispose()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  if (!root.startsWith(path.join(os.tmpdir(), 'qd-folder-test-'))) throw new Error('Unexpected fixture directory')
  fs.rmSync(root, { recursive: true, force: true })
}
