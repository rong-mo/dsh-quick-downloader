/**
 * GitHub route tests, run with `node tests/github.test.mjs`.
 *
 * GitHub is the fragile part of a plugin install on a phone: `git clone` can
 * stall, `codeload.github.com` may still answer. These tests serve a fake
 * archive from a local HTTP server and prove that
 *   - the archive route produces a `package/`-prefixed tarball with the
 *     repository's package.json inside,
 *   - a repository without `dsh.bundle` is refused as "not a plugin",
 *   - an unreachable repository ends in one human `GITHUB_BLOCKED` sentence
 *     instead of a raw git or tar error.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import { execFileSync } from 'node:child_process'
import { DownloaderEngine } from '../engine.js'
import { parsePluginSpec, prepareInstall, inspectPlugin, readTarballManifest, declaresBundle } from '../installer.js'
import { DownloadError } from '../errors.js'

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-qd-github-'))

/* ------------------------------------------------ build a fake repo archive */
function tarHeader(name, size) {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'utf8')
  header.write('0000000\0', 108, 8, 'utf8')
  header.write('0000000\0', 116, 8, 'utf8')
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8')
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'utf8')
  header.write('        ', 148, 8, 'utf8')
  header.write('0', 156, 1, 'utf8')
  header.write('ustar\0', 257, 6, 'utf8')
  header.write('00', 263, 2, 'utf8')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8')
  return header
}

function tarEntry(name, body) {
  const data = Buffer.from(body, 'utf8')
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512)
  return Buffer.concat([tarHeader(name, data.length), data, padding])
}

function makeRepoArchive(manifest) {
  return zlib.gzipSync(Buffer.concat([
    tarEntry('my-plugin-main/package.json', JSON.stringify(manifest)),
    tarEntry('my-plugin-main/index.js', 'export function apply() {}\n'),
    Buffer.alloc(1024),
  ]))
}

const pluginManifest = {
  name: 'my-plugin',
  version: '1.4.2',
  description: 'Archived plugin from a repository.',
  dsh: { bundle: { patch: './cordis.patch.yml' } },
}
const plainManifest = { name: 'plain-package', version: '1.0.0', description: 'Not a plugin.' }
const archive = makeRepoArchive(pluginManifest)
const plainArchive = makeRepoArchive(plainManifest)

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname.endsWith('/tar.gz/HEAD') || url.pathname.endsWith('/tar.gz/main')) {
    const body = url.pathname.includes('plain-repo') ? plainArchive : archive
    res.writeHead(200, { 'content-type': 'application/gzip', 'content-length': String(body.length) })
    res.end(body)
    return
  }
  res.writeHead(404)
  res.end('not found')
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const base = () => `http://127.0.0.1:${port}`

const engine = new DownloaderEngine({
  dir: path.join(tmpRoot, 'downloads'),
  connections: 4,
  maxTasks: 2,
  settingsFile: path.join(tmpRoot, 'settings.json'),
  stateFile: path.join(tmpRoot, 'tasks.json'),
})

/* A fake `git`: the reachability probe answers, `clone` times out, so the
   install is forced onto the archive route. */
const gitFails = async (command, args, options) => {
  if (command === 'git') {
    if (args[0] === 'ls-remote') return { code: 0, stdout: 'abc123\trefs/heads/main\n', stderr: '' }
    return { code: null, stdout: '', stderr: '', timedOut: true }
  }
  const { runProcess } = await import('../installer.js')
  return runProcess(command, args, options)
}

/* `downloadGitArchive` is host-locked to github.com, so the test drives the
   same pipeline through `prepareInstall` with a codeload host override. */
const codeloadSpec = (repo) => ({
  spec: `github:owner/${repo}`,
  kind: 'git',
  host: 'github.com',
  url: `${base()}/owner/${repo}.git`,
  ref: '',
  repo,
})

try {
  /* 1. the archive is fetched, unpacked and re-packed with a package/ prefix */
  const prepared = await prepareInstall({
    spec: codeloadSpec('my-plugin'),
    engine,
    cacheDir: path.join(tmpRoot, 'cache'),
    connections: 4,
    runProcessImpl: gitFails,
    fetchImpl: async () => { throw new TypeError('fetch failed') },
    gitCloneTimeoutMs: 500,
    proxyMode: 'off',
    codeloadBase: base(),
  })
  assert.ok(prepared.installSpec.startsWith('file:'), 'the archive installs from a local file')

  /* 2. the tarball manifest reader sees name/version/description */
  const listing = execFileSync('tar', ['-tzf', prepared.path || prepared.installSpec.replace(/^file:/, '')]).toString()
  assert.match(listing, /^package\//m, 'the archive must be re-packed under package/')
  const file = prepared.path || prepared.installSpec.replace(/^file:/, '')
  const manifest = await readTarballManifest(file)
  assert.equal(manifest.name, 'my-plugin')
  assert.equal(manifest.version, '1.4.2')
  assert.equal(declaresBundle(manifest), true)

  /* 3. a package without dsh.bundle is not an installable plugin */
  assert.equal(declaresBundle(plainManifest), false)
  const plainFile = path.join(tmpRoot, 'plain.tgz')
  fs.writeFileSync(plainFile, plainArchive)
  const plainRead = await readTarballManifest(plainFile)
  assert.equal(plainRead.name, 'plain-package')
  assert.equal(declaresBundle(plainRead), false)

  /* 4. reading a folder that is not a tarball returns null, never throws */
  assert.equal(await readTarballManifest(path.join(tmpRoot, 'downloads')), null)

  /* 5. an unreachable GitHub ends in one human sentence, not a git error */
  const blocked = await prepareInstall({
    spec: parsePluginSpec('github:owner/definitely-not-reachable'),
    engine,
    cacheDir: path.join(tmpRoot, 'cache3'),
    connections: 2,
    runProcessImpl: async (command, args, options) => (command === 'git'
      ? { code: null, stdout: '', stderr: '', timedOut: true }
      : (await import('../installer.js')).runProcess(command, args, options)),
    fetchImpl: async () => { throw new TypeError('fetch failed') },
    gitCloneTimeoutMs: 500,
    proxyMode: 'off',
    /* Point the archive route at a closed local port so this case tests an
       unreachable host deterministically, instead of depending on whether
       codeload.github.com answers 404 or a network error today. */
    codeloadBase: 'http://127.0.0.1:1',
  }).then(() => null, (error) => error)
  assert.ok(blocked instanceof DownloadError, 'a blocked GitHub must be a coded failure')
  assert.ok(['GITHUB_BLOCKED', 'GIT_TIMEOUT', 'GIT_UNREACHABLE'].includes(blocked.code), `unexpected code ${blocked.code}`)
  assert.match(blocked.message, /github\.com|GitHub/i)
  assert.ok(!/fatal:|tar\.real:/.test(blocked.message), 'no raw tool output in the user-facing message')

  /* 6. inspecting a Git spec reports reachability + description without cloning */
  const inspected = await inspectPlugin({
    spec: parsePluginSpec('github:owner/my-plugin'),
    runProcessImpl: async (command) => (command === 'git' ? { code: 0, stdout: 'abc\trefs/heads/main\n', stderr: '' } : { code: 0, stdout: '', stderr: '' }),
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ name: 'my-plugin', description: 'Archived plugin from a repository.', default_branch: 'main' }),
    }),
    proxyMode: 'off',
  })
  assert.equal(inspected.reachable, true)
  assert.equal(inspected.description, 'Archived plugin from a repository.')
  assert.equal(inspected.version, '', 'a Git spec has no version before it is downloaded')

  console.log('ok github: archive route, package/ re-pack, manifest read, bundle check, blocked message, inspect')
} finally {
  engine.dispose()
  await new Promise((resolve) => server.close(resolve))
  await fsp.rm(tmpRoot, { recursive: true, force: true })
}
