/**
 * Install-takeover tests, run with `node tests/takeover.test.mjs`.
 *
 * A local registry serves one tarball, a fake plugin manager records every
 * call, and a fake Cordis context collects the progress events the takeover
 * emits for the Harness' own install dialog. Covers: the wrapper being
 * installed, the accelerated local file install, pass-through when disabled,
 * pass-through for Git/local specs, the fallback to the original installer
 * when the fast path fails, and restoring the original method.
 */
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import { DownloaderEngine } from '../engine.js'
import { InstallTakeover } from '../takeover.js'

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-qd-takeover-'))
const cacheDir = path.join(tmpRoot, 'cache')
const tarball = crypto.randomBytes(128 * 1024)
const integrity = `sha512-${crypto.createHash('sha512').update(tarball).digest('base64')}`

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname === '/test-plugin') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      name: 'test-plugin',
      description: 'Accelerated through the takeover.',
      'dist-tags': { latest: '1.2.0' },
      versions: {
        '1.2.0': {
          name: 'test-plugin', version: '1.2.0', description: 'Accelerated through the takeover.',
          dsh: { bundle: { patch: './cordis.patch.yml' } },
          dist: { tarball: `${base()}/test-plugin-1.2.0.tgz`, integrity },
        },
      },
    }))
    return
  }
  if (url.pathname.endsWith('.tgz')) {
    const range = req.headers.range
    if (range) {
      const match = /bytes=(\d+)-(\d*)/.exec(range)
      const start = Number(match[1])
      const end = match[2] ? Number(match[2]) : tarball.length - 1
      const slice = tarball.subarray(start, end + 1)
      res.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-range': `bytes ${start}-${start + slice.length - 1}/${tarball.length}`,
        'content-length': String(slice.length),
      })
      res.end(slice)
      return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(tarball.length) })
    res.end(tarball)
    return
  }
  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: 'not found' }))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = () => `http://127.0.0.1:${server.address().port}`

const engine = new DownloaderEngine({
  dir: path.join(tmpRoot, 'downloads'),
  connections: 4,
  maxTasks: 2,
  source: 'official',
  takeover: true,
  settingsFile: path.join(tmpRoot, 'settings.json'),
  stateFile: path.join(tmpRoot, 'tasks.json'),
})

const events = []
const originalCalls = []
function originalInstall(spec, options) {
  originalCalls.push({ spec, options })
  return { application: 'restart-required', changed: true, bundle: 'test-plugin', version: '1.2.0', target: 'test-plugin', restartReason: 'no-hmr' }
}
const manager = {
  ownerContext: { emit: (...args) => events.push(args) },
  installBundle: originalInstall,
}
const installer = {
  cacheDir,
  official: base(),
  mirror: base(),
  manager: () => manager,
}
const ctx = { emit: (...args) => events.push(args) }
const takeover = new InstallTakeover({ ctx, engine, installer, logger: { info() {}, warn() {}, error() {} } })

try {
  /* 1. start() wraps the manager's installBundle */
  takeover.start()
  assert.notEqual(manager.installBundle, originalInstall, 'installBundle must be wrapped')
  const initial = takeover.status()
  assert.equal(initial.enabled, true)
  assert.equal(initial.patched, true)
  assert.equal(initial.managerFound, true)
  assert.equal(initial.accelerated, 0)
  assert.equal(initial.fallbacks, 0)
  assert.equal(initial.lastFallback, null)

  /* 2. an npm spec is downloaded here and installed as a local file */
  const result = await manager.installBundle('test-plugin', { requestId: 'req-1', enabled: true })
  assert.equal(result.application, 'restart-required')
  assert.equal(originalCalls.length, 1, 'the original installer must be called exactly once')
  assert.match(originalCalls[0].spec, /^file:.*test-plugin-1\.2\.0\.tgz$/)
  assert.equal(originalCalls[0].options.requestId, 'req-1')
  assert.equal(originalCalls[0].options.enabled, true)
  assert.equal(originalCalls[0].options.registry, base())
  assert.equal(takeover.status().accelerated, 1)
  assert.ok(events.some(([name, payload]) => name === 'plugin-manager/install-state' && payload.phase === 'installing' && payload.requestId === 'req-1'), 'the install dialog must be told the install started')
  assert.ok(events.some(([name, payload]) => name === 'plugin-manager/install-log' && payload.requestId === 'req-1' && /高速下载器/.test(payload.text)), 'the install dialog must see the downloader log')
  const recorded = takeover.status().events
  assert.equal(recorded.length, 1, 'the takeover must remember what it did')
  assert.equal(recorded[0].status, 'accelerated')
  assert.equal(recorded[0].name, 'test-plugin')
  assert.ok(events.some(([name]) => name === 'dsh-quick-downloader/takeover'), 'the takeover must announce its decisions')
  assert.match(takeover.status().accelerated === 1 ? 'yes' : 'no', /yes/)

  /* 3. turning the toggle off makes the wrapper a pass-through */
  engine.settings.takeover = false
  await manager.installBundle('test-plugin')
  assert.equal(originalCalls.length, 2)
  assert.equal(originalCalls[1].spec, 'test-plugin')
  assert.equal(takeover.status().accelerated, 1)

  /* 4. a failing fast path falls back to the original spec */
  engine.settings.takeover = true
  const fallback = await manager.installBundle('missing-plugin', { requestId: 'req-2' })
  assert.equal(fallback.application, 'restart-required')
  assert.equal(originalCalls.length, 3)
  assert.equal(originalCalls[2].spec, 'missing-plugin')
  assert.equal(takeover.status().fallbacks, 1)
  assert.equal(takeover.status().lastFallback.code, 'PLUGIN_NOT_FOUND')
  assert.match(takeover.status().lastFallback.message, /找不到/)
  const afterFallback = takeover.status().events
  assert.equal(afterFallback[0].status, 'fallback', 'the newest record must be the fallback')
  assert.equal(afterFallback[0].code, 'PLUGIN_NOT_FOUND')

  /* 5. Git repositories and local paths are left to the original installer */
  await manager.installBundle('github:owner/repo', { requestId: 'req-3' })
  assert.equal(originalCalls.length, 4)
  assert.equal(originalCalls[3].spec, 'github:owner/repo')
  assert.ok(
    events.some(([name, payload]) => name === 'plugin-manager/install-log' && payload.requestId === 'req-3' && /Git 仓库地址/.test(payload.text)),
    'a passed-through Git install must say so in the install details',
  )
  await manager.installBundle('file:/tmp/plugin.tgz')
  assert.equal(originalCalls.length, 5)
  assert.equal(originalCalls[4].spec, 'file:/tmp/plugin.tgz')
  assert.equal(takeover.status().accelerated, 1)
  assert.equal(takeover.status().fallbacks, 1)
  assert.ok(
    takeover.status().events.filter((event) => event.status === 'passthrough').length >= 2,
    'Git and local specs are recorded as passed through, so the page can explain why nothing was accelerated',
  )


  /* 6. stop() restores the original method */
  takeover.stop()
  assert.equal(manager.installBundle, originalInstall)

  console.log('ok takeover: patch, accelerated local install, progress events, toggle pass-through, fallback, git/path pass-through, restore')
} finally {
  engine.dispose()
  await new Promise((resolve) => server.close(resolve))
  await fsp.rm(tmpRoot, { recursive: true, force: true })
}
