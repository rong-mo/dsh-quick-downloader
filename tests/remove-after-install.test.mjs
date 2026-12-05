/**
 * "Fix the code source after installing" and "remove the downloaded file after
 * installing" — the two switches that decide what the profile records.
 *
 * An accelerated install hands the plugin manager a local `file:` tarball, so
 * pnpm records `"<name>": "file:/…/plugin-cache/<name>-<version>.tgz"`. That
 * one line has two consequences:
 *
 *   - the plugin manager offers no update for the bundle (a `file:` dependency
 *     is neither a registry copy nor a Git copy pinned to a commit);
 *   - deleting the bytes while the line survives breaks every later pnpm run in
 *     the profile — for *any* plugin — with ENOENT.
 *
 * So the dependency is first rewritten to the remote address, the lockfile is
 * re-synced, and only then is the file unlinked — and only when the user asked
 * for it. A `file:` spec the user wrote by hand is never touched.
 *
 * Run: node tests/remove-after-install.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PluginInstaller } from '../installer.js'

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'qd-drop-'))
const profileDir = path.join(tmpRoot, 'profile')
const cacheDir = path.join(tmpRoot, 'cache')
const outsideDir = path.join(tmpRoot, 'user-src')
for (const dir of [profileDir, cacheDir, outsideDir]) fs.mkdirSync(dir, { recursive: true })

const packageJson = path.join(profileDir, 'package.json')

/** A profile manifest plus a cached tarball, exactly as an install leaves them. */
async function seed({ name = 'demo-plugin', version = '1.2.3', spec } = {}) {
  const tarball = path.join(cacheDir, `${name}-${version}.tgz`)
  await fsp.writeFile(tarball, 'not really a tarball')
  const dependency = spec === undefined ? `file:${tarball}` : spec
  await fsp.writeFile(packageJson, JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: { [name]: dependency, other: '^1.0.0' },
  }, null, 2) + '\n')
  return { tarball, dependency }
}

function makeInstaller(runCalls = []) {
  return new PluginInstaller({
    ctx: {
      get: (service) => {
        if (service === 'profileContext') return { dir: profileDir }
        return undefined
      },
    },
    cacheDir,
    /* Never spawn pnpm here: the lockfile sync is asserted by recording the
       call, which keeps the test offline and fast. */
    runProcessImpl: async (command, args, options) => {
      runCalls.push({ command, args, cwd: options && options.cwd })
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    },
  })
}

/** An engine stub carrying just the settings `_maybeDropPackage` reads. */
function engineWith(settings) {
  return { settings: { proxy: '', ...settings } }
}

const manifestNow = async () => JSON.parse(await fsp.readFile(packageJson, 'utf8'))

try {
  /* ------------------------------ the admin path: repoint, then delete */
  {
    const runCalls = []
    const installer = makeInstaller(runCalls)
    const { tarball } = await seed()
    assert.ok(fs.existsSync(tarball), 'the tarball exists before removal')

    const result = await installer.repointLocalPackage('demo-plugin', { source: 'demo-plugin@1.2.3', deleteFile: true })
    assert.equal(result.repointed, true, 'the dependency is pointed back at its source')
    assert.equal(result.removed, true, 'the cached tarball is removed')
    assert.equal(fs.existsSync(tarball), false, 'the downloaded package is gone')

    const manifest = await manifestNow()
    assert.equal(manifest.dependencies['demo-plugin'], 'demo-plugin@1.2.3',
      'the dependency must be the remote address, not keep pointing at a missing file')
    assert.equal(manifest.dependencies.other, '^1.0.0', 'unrelated dependencies are untouched')

    assert.equal(runCalls.length, 1, 'the lockfile is synced exactly once')
    assert.equal(runCalls[0].command, 'pnpm')
    assert.deepEqual(runCalls[0].args, ['install', '--lockfile-only'])
    assert.equal(runCalls[0].cwd, profileDir, 'pnpm runs in the profile')
  }

  /* ------------------------------ fix the source but keep the bytes */
  {
    const runCalls = []
    const installer = makeInstaller(runCalls)
    const { tarball } = await seed()
    const result = await installer.repointLocalPackage('demo-plugin', { source: 'demo-plugin@1.2.3' })
    assert.equal(result.repointed, true)
    assert.equal(result.removed, false, 'without deleteFile the cache entry stays')
    assert.ok(fs.existsSync(tarball), 'the package is still there for a cheap reinstall')
    assert.equal((await manifestNow()).dependencies['demo-plugin'], 'demo-plugin@1.2.3')
  }

  /* ------------------------------ a user-owned path is not ours */
  {
    const runCalls = []
    const installer = makeInstaller(runCalls)
    const userTarball = path.join(outsideDir, 'mine.tgz')
    await fsp.writeFile(userTarball, 'user source')
    await seed({ name: 'local-plugin', version: '9.9.9', spec: `file:${userTarball}` })

    const result = await installer.repointLocalPackage('local-plugin', { source: 'local-plugin@9.9.9', deleteFile: true })
    assert.equal(result.repointed, false, 'a file: spec outside the cache is never rewritten')
    assert.equal(result.reason, 'outside-cache')
    assert.ok(fs.existsSync(userTarball), 'the user source survives')
    const manifest = await manifestNow()
    assert.equal(manifest.dependencies['local-plugin'], `file:${userTarball}`, 'the dependency is left alone')
    assert.equal(runCalls.length, 0, 'nothing is synced when nothing changed')
  }

  /* ------------------------------ a registry dep is not ours either */
  {
    const installer = makeInstaller()
    await seed({ name: 'registry-plugin', version: '1.0.0', spec: '^1.0.0' })
    const result = await installer.repointLocalPackage('registry-plugin', { source: 'registry-plugin@1.0.0' })
    assert.equal(result.repointed, false)
    assert.equal(result.reason, 'not-ours')
    assert.equal((await manifestNow()).dependencies['registry-plugin'], '^1.0.0')
  }

  /* ------------------------------ an unknown package is a no-op */
  {
    const installer = makeInstaller()
    await seed()
    const result = await installer.repointLocalPackage('never-installed', { source: 'never-installed@1.0.0' })
    assert.equal(result.repointed, false)
    assert.equal(result.reason, 'not-ours')
  }

  /* ------------------- both switches off: nothing happens at all */
  {
    const runCalls = []
    const installer = makeInstaller(runCalls)
    installer.engine = engineWith({ removeAfterInstall: false, fixSource: false })
    const { tarball } = await seed()
    const job = { name: 'demo-plugin', version: '1.2.3', kind: 'registry', method: 'fast' }
    await installer._maybeDropPackage(job)
    assert.ok(fs.existsSync(tarball), 'with both switches off the package stays and the line is untouched')
    assert.equal(runCalls.length, 0)
    assert.match((await manifestNow()).dependencies['demo-plugin'], /^file:/)
    assert.equal(job.dropped, null)
    assert.equal(job.sourceFix, null)
  }

  /* --------- source fix on (the default), removal off: the line is fixed */
  {
    const runCalls = []
    const installer = makeInstaller(runCalls)
    installer.engine = engineWith({ removeAfterInstall: false })
    const { tarball } = await seed()
    const job = {
      name: 'demo-plugin', version: '1.2.3', kind: 'registry', method: 'fast',
      _prepared: { source: 'demo-plugin@1.2.3' },
    }
    await installer._maybeDropPackage(job)
    assert.equal(job.sourceFix.repointed, true, 'the dependency is pointed back at the registry')
    assert.equal(job.dropped.removed, false, 'the package stays because the switch is off')
    assert.ok(fs.existsSync(tarball), 'the package is kept')
    assert.equal((await manifestNow()).dependencies['demo-plugin'], 'demo-plugin@1.2.3')
  }

  /* ------------------- removal on with a known source: fix, then delete */
  {
    const runCalls = []
    const installer = makeInstaller(runCalls)
    installer.engine = engineWith({ removeAfterInstall: true })
    const { tarball } = await seed()
    const job = {
      name: 'demo-plugin', version: '1.2.3', kind: 'registry', method: 'fast',
      _prepared: { source: 'demo-plugin@1.2.3' },
    }
    await installer._maybeDropPackage(job)
    assert.equal(fs.existsSync(tarball), false, 'with removal on the package is removed')
    assert.equal(job.dropped.removed, true, 'the job records what happened, for the install card')
    assert.equal(job.sourceFix.repointed, true)
    assert.equal((await manifestNow()).dependencies['demo-plugin'], 'demo-plugin@1.2.3')
  }

  /* -------- stale typed addresses cannot override the real source anymore */
  {
    const runCalls = []
    const installer = makeInstaller(runCalls)
    installer.engine = engineWith({ removeAfterInstall: true, fixSource: true, sourceAddress: 'github:me/demo-plugin#0123456789abcdef0123456789abcdef01234567' })
    const { tarball } = await seed()
    const job = {
      name: 'demo-plugin', version: '1.2.3', kind: 'git', method: 'git',
      _prepared: { source: 'github:upstream/demo-plugin#ffffffffffffffffffffffffffffffffffffffff' },
    }
    await installer._maybeDropPackage(job)
    assert.equal((await manifestNow()).dependencies['demo-plugin'],
      'github:upstream/demo-plugin#ffffffffffffffffffffffffffffffffffffffff',
      'a legacy typed address must not redirect unrelated plugin updates')
    assert.equal(fs.existsSync(tarball), false)
  }

  /* ------------- a Git install with no recorded source keeps its bytes */
  {
    const runCalls = []
    const installer = makeInstaller(runCalls)
    installer.engine = engineWith({ removeAfterInstall: true })
    const { tarball } = await seed({ name: 'git-plugin', version: '2.0.0' })
    const job = { name: 'git-plugin', version: '2.0.0', kind: 'git', method: 'git' }
    await installer._maybeDropPackage(job)
    assert.ok(fs.existsSync(tarball), 'a Git install with no address keeps its packed tarball')
    assert.equal(job.dropped.removed, false)
    assert.equal(job.dropped.reason, 'no-source')
    assert.equal(runCalls.length, 0, 'nothing is rewritten when there is nothing to write')
    assert.match((await manifestNow()).dependencies['git-plugin'], /^file:/, 'the file: dependency still points at an existing file')
  }

  /* ------------- a local-folder install has nothing of ours to touch */
  {
    const runCalls = []
    const installer = makeInstaller(runCalls)
    installer.engine = engineWith({ removeAfterInstall: true })
    const { tarball } = await seed({ name: 'folder-plugin', version: '0.0.1' })
    const job = { name: 'folder-plugin', version: '0.0.1', kind: 'path', method: 'local' }
    await installer._maybeDropPackage(job)
    assert.ok(fs.existsSync(tarball), 'a local-folder install never deletes a cache entry of another package')
    assert.equal(job.dropped.reason, 'not-ours')
    assert.equal(runCalls.length, 0)
  }

  /* ------------- the old shim still removes and repoints (callers/tests) */
  {
    const runCalls = []
    const installer = makeInstaller(runCalls)
    const { tarball } = await seed()
    const result = await installer.dropLocalPackage('demo-plugin', '1.2.3')
    assert.equal(result.removed, true)
    assert.equal(fs.existsSync(tarball), false)
    assert.equal((await manifestNow()).dependencies['demo-plugin'], '1.2.3')
  }

  console.log('ok remove-after-install: repoints the dependency to its real source, syncs the lockfile, deletes only our cache and only when asked')
} finally {
  await fsp.rm(tmpRoot, { recursive: true, force: true })
}
