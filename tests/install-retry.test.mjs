/**
 * Retrying a failed install must not download the package again.
 *
 * The verified local file is the expensive part of an install (a GitHub clone
 * plus a 25 MB pack, or a multi-connection download). Deleting it on failure
 * meant the retry paid for all of that twice; this test pins the opposite:
 * the file survives a failed install, and the retry hands the very same path
 * to the plugin manager.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PluginInstaller } from '../installer.js'

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'qd-retry-'))
const profileDir = path.join(tmpRoot, 'profile')
const cacheDir = path.join(tmpRoot, 'cache')
const localDir = path.join(tmpRoot, 'plugin-src')
fs.mkdirSync(profileDir, { recursive: true })
fs.mkdirSync(cacheDir, { recursive: true })
fs.mkdirSync(localDir, { recursive: true })
fs.writeFileSync(path.join(localDir, 'package.json'), JSON.stringify({
  name: 'retry-demo',
  version: '1.0.0',
  description: 'retry demo',
  dsh: { bundle: {} },
}))
fs.writeFileSync(path.join(localDir, 'index.js'), 'export function apply() {}\n')

function makeManager(behaviour) {
  const calls = []
  const manager = {
    calls,
    async installBundle(spec, options) {
      calls.push({ type: 'install', spec, options })
      return behaviour(spec, calls.length)
    },
    async removeBundle(name) {
      calls.push({ type: 'remove', name })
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

async function waitJob(installer, id) {
  const deadline = Date.now() + 20000
  for (;;) {
    const job = installer.snapshot().find((row) => row.id === id)
    if (job && ['done', 'failed'].includes(job.phase)) return job
    if (Date.now() > deadline) throw new Error(`job did not settle: ${JSON.stringify(job)}`)
    await new Promise((resolve) => setTimeout(resolve, 30))
  }
}

try {
  /* ---- a failed install keeps the local package, and the retry reuses it ---- */
  const manager = makeManager((spec, attempt) => {
    if (attempt === 1) return { application: 'failed', error: { code: 'diagnostic', diagnostic: 'pnpm blew up' } }
    return { application: 'applied', changed: true, bundle: 'retry-demo', version: '1.0.0', target: 'retry-demo' }
  })
  const installer = new PluginInstaller({
    ctx: fakeCtx(manager),
    engine: null,
    cacheDir,
    official: 'https://registry.npmjs.org',
    mirror: 'https://registry.npmmirror.com',
  })
  try {
    /* A local directory installs without any network, so the "download" here
       is just the prepared path — exactly the state a real failed install is
       left in. */
    const job = installer.start(localDir, {})
    const failed = await waitJob(installer, job.id)
    assert.equal(failed.phase, 'failed', 'the first attempt must fail so the retry path is exercised')
    const installs = manager.calls.filter((call) => call.type === 'install')
    assert.equal(installs.length, 1)
    const firstSpec = installs[0].spec
    assert.ok(firstSpec, 'the first attempt produced an install spec')

    const retried = await installer.retry(job.id)
    assert.equal(retried.phase, 'done', `retry should succeed, got ${retried.phase} (${retried.errorCode})`)
    const after = manager.calls.filter((call) => call.type === 'install')
    assert.equal(after.length, 2, 'the retry must reach installBundle again')
    assert.equal(after[1].spec, firstSpec, 'the retry must reuse the same prepared package, not re-download it')
  } finally {
    installer.dispose()
  }

  /* ---- retrying a job that never failed is refused, not silently ignored ---- */
  const okManager = makeManager(() => ({ application: 'applied', changed: true, bundle: 'retry-demo', version: '1.0.0' }))
  const okInstaller = new PluginInstaller({
    ctx: fakeCtx(okManager),
    engine: null,
    cacheDir,
    official: 'https://registry.npmjs.org',
    mirror: 'https://registry.npmmirror.com',
  })
  try {
    const job = okInstaller.start(localDir, {})
    const done = await waitJob(okInstaller, job.id)
    assert.equal(done.phase, 'done')
    await assert.rejects(() => okInstaller.retry(job.id), (error) => error.code === 'TASK_STATE', 'a finished job cannot be retried')
  } finally {
    okInstaller.dispose()
  }

  /* ---- cleaning the scratch directories never touches finished packages ---- */
  fs.mkdirSync(path.join(cacheDir, 'archive-github.com-x-abc-123'), { recursive: true })
  fs.mkdirSync(path.join(cacheDir, 'git-abc-123'), { recursive: true })
  const keep = path.join(cacheDir, 'kept-1.0.0.tgz')
  fs.writeFileSync(keep, 'not really a tarball')
  const cleaner = new PluginInstaller({
    ctx: fakeCtx(makeManager(() => ({ application: 'applied', changed: true }))),
    engine: null,
    cacheDir,
    official: 'https://registry.npmjs.org',
    mirror: 'https://registry.npmmirror.com',
  })
  try {
    const cleaned = await cleaner.cleanCache()
    assert.ok(cleaned.removed >= 2, `expected the scratch directories to be removed, got ${cleaned.removed}`)
    assert.equal(fs.existsSync(path.join(cacheDir, 'archive-github.com-x-abc-123')), false)
    assert.equal(fs.existsSync(path.join(cacheDir, 'git-abc-123')), false)
    assert.equal(fs.existsSync(keep), true, 'a finished package must survive the cleanup')
  } finally {
    cleaner.dispose()
  }

  /* ---- cloning a big repository must show movement, not a frozen 0/0 ---- */
  const events = []
  const cloneCache = path.join(tmpRoot, 'clone-cache')
  const cloner = new PluginInstaller({
    ctx: fakeCtx(makeManager(() => ({ application: 'applied', changed: true }))),
    engine: null,
    cacheDir: cloneCache,
    official: 'https://registry.npmjs.org',
    mirror: 'https://registry.npmmirror.com',
  })
  try {
    const { downloadGitPlugin } = await import('../installer.js')
    /* A stub git that writes bytes into the clone directory while it "runs",
       which is exactly the situation the progress poll exists for. */
    const stub = async (command, args, options = {}) => {
      if (command !== 'git') return { code: 1, stdout: '', stderr: 'unexpected command', timedOut: false }
      if (args[0] === 'clone') {
        const dir = args[args.length - 1]
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'big-repo', version: '2.0.0' }))
        fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.alloc(600000, 1))
        await new Promise((resolve) => setTimeout(resolve, 1600))
        return { code: 0, stdout: '', stderr: '', timedOut: false }
      }
      return { code: 0, stdout: '', stderr: '', timedOut: false }
    }
    const packed = await downloadGitPlugin({
      parsed: { host: 'github.com', repo: 'big-repo', url: 'https://github.com/x/big-repo.git' },
      cacheDir: cloneCache,
      runProcessImpl: stub,
      onProgress: (event) => events.push(event),
    })
    assert.equal(packed.name, 'big-repo')
    const cloneBytes = events.filter((event) => event.text === 'clone' && Number(event.bytes) > 0)
    assert.ok(cloneBytes.length > 0, 'a running clone must report how many bytes have landed')
    assert.ok(cloneBytes.some((event) => Number(event.bytes) >= 600000), 'the reported size must track the clone directory')
  } finally {
    cloner.dispose()
  }

  console.log('ok install-retry: failed install keeps the package, retry reuses it, finished jobs refuse retry, cleanup spares packages, clone reports progress')
} finally {
  await fsp.rm(tmpRoot, { recursive: true, force: true })
}
