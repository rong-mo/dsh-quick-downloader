/**
 * Installer tests, run with `node tests/installer.test.mjs`.
 *
 * A local registry + range-capable tarball server stands in for npm, and a
 * fake plugin manager records what it was asked to install. Covers: spec
 * parsing for every supported form, version picking, the multi-connection
 * download + sha512 check, the local-only install (no npm fallback), update
 * remove-then-install, restore after a failed update, a GitHub pipeline with
 * a stub `git`/`pnpm` and the inspection result the settings page shows.
 */
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import { DownloaderEngine } from '../engine.js'
import {
  parsePluginSpec, pickVersion, satisfiesRange, resolvePluginTarball,
  downloadPluginTarball, verifyTarball, PluginInstaller, prepareInstall,
} from '../installer.js'

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-qd-installer-'))
const cacheDir = path.join(tmpRoot, 'cache')
const tarball = crypto.randomBytes(640 * 1024)
const integrity = `sha512-${crypto.createHash('sha512').update(tarball).digest('base64')}`

/* ------------------------------------------------- fake npm registry */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname === '/test-plugin') {
    const body = JSON.stringify({
      name: 'test-plugin',
      description: 'A plugin that tests the fast path.',
      'dist-tags': { latest: '1.2.0' },
      versions: {
        '1.0.0': {
          name: 'test-plugin', version: '1.0.0', description: 'Old version',
          dsh: { bundle: { patch: './cordis.patch.yml' } },
          dist: { tarball: `${base()}/test-plugin/-/test-plugin-1.0.0.tgz`, integrity },
        },
        '1.2.0': {
          name: 'test-plugin', version: '1.2.0', description: 'A plugin that tests the fast path.',
          dsh: { bundle: { patch: './cordis.patch.yml' } },
          dist: { tarball: `${base()}/test-plugin/-/test-plugin-1.2.0.tgz`, integrity },
        },
      },
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(body)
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
  settingsFile: path.join(tmpRoot, 'settings.json'),
  stateFile: path.join(tmpRoot, 'tasks.json'),
})

/* A fake profile so "already installed" can be detected. */
const profileDir = path.join(tmpRoot, 'profile')
fs.mkdirSync(profileDir, { recursive: true })

function writeProfileDependencies(dependencies) {
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-test', dependencies }))
}

async function waitJob(installer, id) {
  const deadline = Date.now() + 20000
  for (;;) {
    const job = installer.snapshot().find((row) => row.id === id)
    if (job && (job.phase === 'done' || job.phase === 'failed')) return job
    if (Date.now() > deadline) throw new Error(`installer job ${id} did not settle: ${JSON.stringify(job)}`)
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
}

function makeManager(handlers = {}) {
  const calls = []
  const manager = {
    calls,
    async installBundle(spec, options) {
      calls.push({ type: 'install', spec, options })
      if (handlers.install) return handlers.install(spec, options)
      return { application: 'applied', changed: true, bundle: 'test-plugin', version: '1.2.0', target: 'test-plugin' }
    },
    async removeBundle(name) {
      calls.push({ type: 'remove', name })
      if (handlers.remove) return handlers.remove(name)
      return { application: 'applied', changed: true }
    },
  }
  return manager
}

function fakeCtx(manager) {
  return {
    get: (name) => {
      if (name === 'pluginManager') return manager
      if (name === 'profileContext') return { dir: profileDir }
      return undefined
    },
  }
}

function makeInstaller(manager, extra = {}) {
  return new PluginInstaller({
    ctx: fakeCtx(manager),
    engine,
    cacheDir,
    logger: { info() {}, warn() {} },
    official: base(),
    mirror: base(),
    ...extra,
  })
}

/* A stub git/pnpm runner for the GitHub pipeline. */
const gitCalls = []
async function fakeGit(command, args, options = {}) {
  gitCalls.push([command, ...args])
  if (command === 'git' && args[0] === 'ls-remote') return { code: 0, stdout: 'refs/heads/main\n', stderr: '', timedOut: false }
  if (command === 'git' && args[0] === 'clone') {
    const dir = args[args.length - 1]
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'git-plugin', version: '2.0.0', description: 'From a Git repository.' }))
    return { code: 0, stdout: '', stderr: '', timedOut: false }
  }
  if (command === 'pnpm' && args[0] === 'pack') {
    const dest = args[2]
    const file = path.join(dest, 'git-plugin-2.0.0.tgz')
    fs.writeFileSync(file, 'fake-tarball')
    return { code: 0, stdout: 'git-plugin-2.0.0.tgz\n', stderr: '', timedOut: false }
  }
  return { code: 1, stdout: '', stderr: 'unexpected command', timedOut: false }
}

try {
  /* 1. spec parsing: every supported form, and the refusals */
  assert.deepEqual(parsePluginSpec('test-plugin'), { spec: 'test-plugin', kind: 'registry', name: 'test-plugin', range: '' })
  const scoped = parsePluginSpec('@scope/name@^1.2.0')
  assert.equal(scoped.kind, 'registry')
  assert.equal(scoped.name, '@scope/name')
  assert.equal(scoped.range, '^1.2.0')
  const github = parsePluginSpec('github:MeteorNOX/DeepSeek-Balance-Whale-Widget#v1')
  assert.equal(github.kind, 'git')
  assert.equal(github.host, 'github.com')
  assert.equal(github.url, 'https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget.git')
  assert.equal(github.ref, 'v1')
  assert.equal(github.repo, 'DeepSeek-Balance-Whale-Widget')
  assert.equal(parsePluginSpec('git+https://github.com/a/b.git').kind, 'git')
  assert.equal(parsePluginSpec('https://github.com/a/b').kind, 'git')
  const ssh = parsePluginSpec('git@github.com:a/b.git')
  assert.equal(ssh.kind, 'git')
  assert.equal(ssh.url, 'https://github.com/a/b.git', 'public SSH addresses are rewritten to https (no ssh client here)')
  const link = parsePluginSpec('https://example.com/releases/plugin.tgz')
  assert.equal(link.kind, 'tarball')
  assert.equal(link.filename, 'plugin.tgz')
  assert.equal(parsePluginSpec('file:/tmp/plugin.tgz').kind, 'path')
  assert.equal(parsePluginSpec('/tmp/plugin-dir').kind, 'path')
  for (const bad of ['', '   ', 'not a valid spec!!', 'plugin@']) {
    assert.throws(() => parsePluginSpec(bad), /PLUGIN_SPEC/, `spec ${JSON.stringify(bad)} must be refused`)
  }

  /* 2. version picking */
  const meta = {
    'dist-tags': { latest: '1.2.0', next: '2.0.0-beta.1' },
    versions: {
      '1.0.0': {}, '1.1.0': {}, '1.2.0': {}, '2.0.0-beta.1': {}, '3.0.0': {},
    },
  }
  assert.equal(pickVersion(meta, ''), '1.2.0')
  assert.equal(pickVersion(meta, 'latest'), '1.2.0')
  assert.equal(pickVersion(meta, 'next'), '2.0.0-beta.1')
  assert.equal(pickVersion(meta, '1.1.0'), '1.1.0')
  assert.equal(pickVersion(meta, '^1.0.0'), '1.2.0')
  assert.equal(pickVersion(meta, '~1.0.0'), '1.0.0')
  assert.equal(pickVersion(meta, '>=2.0.0'), '3.0.0')
  assert.equal(pickVersion(meta, '9.9.9'), '')
  assert.ok(satisfiesRange('1.5.0', '^1.2.0'))
  assert.ok(!satisfiesRange('2.0.0', '^1.2.0'))

  /* 3. metadata resolution, description and source fallback */
  const resolved = await resolvePluginTarball({ spec: 'test-plugin@^1.0.0', registry: base() })
  assert.equal(resolved.name, 'test-plugin')
  assert.equal(resolved.version, '1.2.0')
  assert.equal(resolved.description, 'A plugin that tests the fast path.')
  assert.match(resolved.tarball, /test-plugin-1\.2\.0\.tgz$/)
  assert.equal(resolved.integrity, integrity)
  const viaOrder = await resolvePluginTarball({ spec: 'test-plugin', registries: ['http://127.0.0.1:9', base()] })
  assert.equal(viaOrder.registry, base())
  await assert.rejects(
    () => resolvePluginTarball({ spec: 'missing-plugin', registry: base() }),
    (error) => error.code === 'PLUGIN_NOT_FOUND',
  )

  /* 4. multi-connection tarball download + integrity */
  const downloaded = await downloadPluginTarball({ engine, resolved, cacheDir, connections: 4 })
  assert.equal(downloaded.task.status, 'completed')
  assert.equal(downloaded.task.total, tarball.length)
  assert.equal(fs.readFileSync(downloaded.path).length, tarball.length)
  await verifyTarball(downloaded.path, integrity)
  fs.copyFileSync(downloaded.path, path.join(tmpRoot, 'corrupt.tgz'))
  await assert.rejects(
    () => verifyTarball(path.join(tmpRoot, 'corrupt.tgz'), 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='),
    (error) => error.code === 'PLUGIN_INTEGRITY',
  )
  assert.equal(fs.existsSync(path.join(tmpRoot, 'corrupt.tgz')), false, 'corrupt tarball must be deleted')

  /* 5. local-only fast path: a checked description and a file: install */
  writeProfileDependencies({})
  const manager = makeManager()
  const installer = makeInstaller(manager)
  const job = await waitJob(installer, installer.start('test-plugin').id)
  assert.equal(job.phase, 'done')
  assert.equal(job.method, 'fast')
  assert.equal(job.name, 'test-plugin')
  assert.equal(job.version, '1.2.0')
  assert.equal(job.description, 'A plugin that tests the fast path.')
  assert.equal(manager.calls.length, 1)
  assert.equal(manager.calls[0].type, 'install')
  assert.match(manager.calls[0].spec, /^file:/)
  assert.equal(manager.calls[0].options.registry, base())
  assert.equal(job.removedVersion, '')

  /* 6. the settings page "检查" step reports name, version, description and installed state */
  writeProfileDependencies({ 'test-plugin': '1.0.0' })
  const inspected = await makeInstaller(makeManager()).inspect('test-plugin@^1.0.0')
  assert.equal(inspected.kind, 'registry')
  assert.equal(inspected.version, '1.2.0')
  assert.equal(inspected.installed, '1.0.0')
  assert.equal(inspected.update, true)
  assert.match(inspected.description, /fast path/)

  /* 7. update: remove the old version first, then install the local file */
  const updateManager = makeManager()
  const updateInstaller = makeInstaller(updateManager)
  const updateJob = await waitJob(updateInstaller, updateInstaller.start('test-plugin').id)
  assert.equal(updateJob.phase, 'done')
  assert.equal(updateJob.removedVersion, '1.0.0')
  assert.deepEqual(updateManager.calls.map((call) => call.type), ['remove', 'install'])
  assert.equal(updateManager.calls[0].name, 'test-plugin')
  assert.match(updateManager.calls[1].spec, /^file:/)

  /* 8. a failed update restores the previous version through the same downloader */
  writeProfileDependencies({ 'test-plugin': '1.0.0' })
  const restoreCalls = []
  let installAttempts = 0
  const restoreManager = {
    async installBundle(spec) {
      restoreCalls.push(spec)
      installAttempts += 1
      if (installAttempts === 1) throw new Error('install exploded')
      return { application: 'applied', changed: true, bundle: 'test-plugin', version: '1.0.0', target: 'test-plugin' }
    },
    async removeBundle(name) { restoreCalls.push(`remove:${name}`); return { application: 'applied', changed: true } },
  }
  const restoreInstaller = makeInstaller(restoreManager)
  const restoreJob = await waitJob(restoreInstaller, restoreInstaller.start('test-plugin').id)
  assert.equal(restoreJob.phase, 'failed')
  assert.equal(restoreJob.restoredVersion, '1.0.0')
  assert.equal(restoreJob.restoreFailed, false)
  assert.equal(restoreCalls[0], 'remove:test-plugin')
  assert.match(restoreCalls[1], /^file:/)
  assert.match(restoreCalls[2], /test-plugin-1\.0\.0\.tgz$/)

  /* 9. a failed removal stops before installing and is explained */
  writeProfileDependencies({ 'test-plugin': '1.0.0' })
  const removeFailManager = {
    async installBundle() { throw new Error('must not be called') },
    async removeBundle() { throw new Error('plugin is still running') },
  }
  const removeFailInstaller = makeInstaller(removeFailManager)
  const removeFailJob = await waitJob(removeFailInstaller, removeFailInstaller.start('test-plugin').id)
  assert.equal(removeFailJob.phase, 'failed')
  assert.equal(removeFailJob.errorCode, 'PLUGIN_REMOVE_FAILED')

  /* 10. no npm fallback: a metadata failure never reaches the manager */
  writeProfileDependencies({})
  const noFallbackManager = makeManager()
  const noFallbackInstaller = makeInstaller(noFallbackManager)
  const missingJob = await waitJob(noFallbackInstaller, noFallbackInstaller.start('missing-plugin').id)
  assert.equal(missingJob.phase, 'failed')
  assert.equal(missingJob.errorCode, 'PLUGIN_NOT_FOUND')
  assert.equal(noFallbackManager.calls.length, 0)

  /* 11. GitHub pipeline: clone, pack, install the local file */
  gitCalls.length = 0
  const gitManager = makeManager({
    install: () => ({ application: 'applied', changed: true, bundle: 'git-plugin', version: '2.0.0', target: 'git-plugin' }),
  })
  const gitInstaller = makeInstaller(gitManager, { runProcessImpl: fakeGit })
  const gitJob = await waitJob(gitInstaller, gitInstaller.start('github:owner/git-plugin').id)
  assert.equal(gitJob.phase, 'done')
  assert.equal(gitJob.method, 'git')
  assert.equal(gitJob.kind, 'git')
  assert.equal(gitJob.name, 'git-plugin')
  assert.equal(gitJob.version, '2.0.0')
  assert.equal(gitJob.description, 'From a Git repository.')
  assert.match(gitManager.calls[0].spec, /^file:.*git-plugin-2\.0\.0\.tgz$/)
  assert.ok(gitCalls.some((call) => call[0] === 'git' && call[1] === 'ls-remote'), 'must check GitHub reachability')
  assert.ok(gitCalls.some((call) => call[0] === 'git' && call[1] === 'clone'), 'must clone the repository')
  assert.ok(gitCalls.some((call) => call[0] === 'pnpm' && call[1] === 'pack'), 'must pack the checkout')

  /* 12. a Git timeout is a clear coded failure, not a silent hang. Use a
     non-GitHub host and never let this case consult the network: a reachable
     API would answer 404 first and make the test depend on the internet. */
  const timeoutRun = async () => ({ code: null, stdout: '', stderr: '', timedOut: true })
  const offlineFetch = async () => { throw Object.assign(new Error('offline test'), { name: 'TypeError', code: 'ENOTFOUND' }) }
  const timeoutInstaller = makeInstaller(makeManager(), { runProcessImpl: timeoutRun, fetchImpl: offlineFetch })
  const timeoutJob = await waitJob(timeoutInstaller, timeoutInstaller.start('https://gitlab.example.test/o/never-answers').id)
  assert.equal(timeoutJob.phase, 'failed')
  assert.equal(timeoutJob.errorCode, 'GIT_TIMEOUT', 'a Git probe that times out must never hang the page')

  /* 12b. GitHub authentication failures get a human explanation, not raw git output */
  const authRun = async () => ({
    code: 128, timedOut: false, stdout: '',
    stderr: 'remote: Invalid username or token.\nfatal: Authentication failed for https://github.com/o/r.git/',
  })
  const authInstaller = makeInstaller(makeManager(), { runProcessImpl: authRun, fetchImpl: offlineFetch })
  const authJob = await waitJob(authInstaller, authInstaller.start('github:owner/repo').id)
  assert.equal(authJob.phase, 'failed')
  assert.equal(authJob.errorCode, 'GIT_AUTH_REQUIRED')

  /* 12c. an SSH address for a host without an ssh client is explained */
  const sshRun = async () => ({ code: 128, timedOut: false, stdout: '', stderr: 'error: cannot run ssh: No such file or directory\nfatal: unable to fork' })
  const sshInstaller = makeInstaller(makeManager(), { runProcessImpl: sshRun, fetchImpl: offlineFetch })
  const sshJob = await waitJob(sshInstaller, sshInstaller.start('git@example.test:owner/repo.git').id)
  assert.equal(sshJob.phase, 'failed')
  assert.equal(sshJob.errorCode, 'GIT_SSH_MISSING')

  /* 13. missing manager is explained, not crashed */
  const noManagerInstaller = new PluginInstaller({ ctx: fakeCtx(undefined), engine, cacheDir, logger: { info() {}, warn() {} }, official: base() })
  const noManagerJob = await waitJob(noManagerInstaller, noManagerInstaller.start('test-plugin').id)
  assert.equal(noManagerJob.phase, 'failed')
  assert.equal(noManagerJob.errorCode, 'PLUGIN_NO_MANAGER')

  /* 14. prepareInstall returns what takeover needs */
  const prepared = await prepareInstall({
    spec: 'test-plugin',
    engine,
    cacheDir,
    source: 'official',
    official: base(),
    connections: 4,
  })
  assert.match(prepared.installSpec, /^file:/)
  assert.equal(prepared.name, 'test-plugin')
  assert.equal(prepared.version, '1.2.0')
  assert.equal(prepared.registry, base())

  console.log('ok installer: specs, semver, registry source order, fast local install, update remove, restore, git pipeline, errors')
} finally {
  engine.dispose()
  await new Promise((resolve) => server.close(resolve))
  await fsp.rm(tmpRoot, { recursive: true, force: true })
}
