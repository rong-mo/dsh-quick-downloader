/**
 * dsh-quick-downloader — plugin installs.
 *
 * One pipeline feeds both the settings page and the global takeover:
 *
 *   checking    understand the spec (npm metadata / Git reachability / link)
 *   downloading the tarball through the multi-connection engine, or cloning
 *               the Git repository and packing it locally
 *   verifying   registry sha512 when the registry published one
 *   removing    remove the old version when this is an update
 *   installing  hand the local file to the profile's plugin manager
 *   restoring   best-effort reinstall of the old version if that failed
 *
 * Nothing here falls back to a registry install: once the file is local, the
 * install is local. Git repositories are cloned and packed here too, with a
 * clear timeout instead of a silent hang.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { DownloadError, errorFromUnknown, httpStatusToCode } from './errors.js'
import { OFFICIAL_REGISTRY, MIRROR_REGISTRY, registryOrder, normalizeRegistryUrl, normalizeSource } from './source.js'
import { resolveProxy, proxyEnv, caEnv, normalizeProxyMode, normalizeProxy, resetProxyCache, vpnInterfaces, fetchThroughProxy } from './network.js'
import { caBundlePath } from './trust.js'

export const DEFAULT_REGISTRY = OFFICIAL_REGISTRY
export const DEFAULT_MIRROR = MIRROR_REGISTRY

const META_TIMEOUT_MS = 20000
/** How long a description may wait once reachability is already known. */
const DESCRIPTION_GRACE_MS = 800
const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000
const GIT_CHECK_TIMEOUT_MS = 12000
const GIT_CLONE_TIMEOUT_MS = 5 * 60 * 1000
const GIT_PACK_TIMEOUT_MS = 3 * 60 * 1000
const HEAD_TIMEOUT_MS = 15000
const MAX_CAPTURE = 2 * 1024 * 1024
const GIT_SHORTHANDS = {
  github: 'github.com',
  gitlab: 'gitlab.com',
  bitbucket: 'bitbucket.org',
  gist: 'gist.github.com',
}

let jobCounter = 0
function newJobId() {
  jobCounter += 1
  return `pi_${Date.now().toString(36)}_${jobCounter.toString(36)}_${Math.random().toString(36).slice(2, 6)}`
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function tail(value, max = 800) {
  const text = typeof value === 'string' ? value : value == null ? '' : String(value)
  const trimmed = text.trim()
  return trimmed.length > max ? trimmed.slice(-max) : trimmed
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error ?? '')
}

/* ------------------------------------------------------------------- spec */

function splitRef(text) {
  const at = text.indexOf('#')
  if (at === -1) return [text, '']
  return [text.slice(0, at), text.slice(at + 1)]
}

function parseGitAddress(raw) {
  let value = String(raw || '')
  let ref = ''
  if (/^git\+/i.test(value)) value = value.slice(4)
  ;[value, ref] = splitRef(value)
  let host = ''
  const scp = /^git@([^:]+):/.exec(value)
  if (scp) host = scp[1].toLowerCase()
  else {
    try { host = new URL(value).hostname.toLowerCase() } catch { host = '' }
  }
  return { url: value, host, ref }
}

function repoNameFromUrl(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean)
    return (parts[parts.length - 1] || '').replace(/\.git$/i, '')
  } catch {
    return ''
  }
}

/**
 * Read one install address. Supported forms:
 *   name, @scope/name, name@1.2.3          registry
 *   github:owner/repo[#ref], git URLs       Git repository
 *   http(s) link to a .tgz / tarball        direct tarball
 *   file:…, link:…, /abs, ./rel, ~/…       local path
 * Anything else is refused with PLUGIN_SPEC, synchronously.
 */
export function parsePluginSpec(raw) {
  const spec = typeof raw === 'string' ? raw.trim() : ''
  if (!spec) throw new DownloadError('PLUGIN_SPEC')
  if (/^(?:file|link):/i.test(spec)) {
    return { spec, kind: 'path', path: spec.replace(/^(?:file|link):/i, '') }
  }
  if (spec.startsWith('/') || spec.startsWith('.') || spec.startsWith('~')) {
    return { spec, kind: 'path', path: spec.startsWith('~') ? path.join(os.homedir(), spec.slice(1)) : spec }
  }
  const shorthand = /^(github|gitlab|bitbucket|gist):(.+)$/i.exec(spec)
  if (shorthand) {
    const host = GIT_SHORTHANDS[shorthand[1].toLowerCase()]
    let rest = shorthand[2]
    const [withoutRef, ref] = splitRef(rest)
    rest = withoutRef.replace(/^\/+/, '').replace(/\.git$/i, '')
    if (!rest) throw new DownloadError('PLUGIN_SPEC')
    const url = host === 'gist.github.com' ? `https://${host}/${rest}` : `https://${host}/${rest}.git`
    const repo = rest.split('/').filter(Boolean).pop() || ''
    return { spec, kind: 'git', host, url, ref, repo }
  }
  if (/^(?:git@|ssh:\/\/git@)(?:github\.com|gitlab\.com|bitbucket\.org)[:/]/i.test(spec)) {
    /* This device has no ssh client; public hosts work over https just as well. */
    const [base, ref] = splitRef(spec.replace(/^git\+/, ''))
    const match = /^(?:ssh:\/\/)?git@([^:/]+)[:/](.+?)\/?$/i.exec(base)
    if (match) {
      const host = match[1].toLowerCase()
      const repoPath = match[2].replace(/\.git$/i, '')
      const url = `https://${host}/${repoPath}.git`
      return { spec, kind: 'git', host, url, ref, repo: repoPath.split('/').filter(Boolean).pop() || '' }
    }
  }
  if (/^(?:git(?:\+[a-z]+)?:\/\/|git@[^:]+:)/i.test(spec) || /^ssh:\/\//i.test(spec)) {
    const { url, host, ref } = parseGitAddress(spec)
    return { spec, kind: 'git', host, url, ref, repo: repoNameFromUrl(url) }
  }
  if (/^https?:\/\//i.test(spec)) {
    let parsedUrl
    try { parsedUrl = new URL(spec) } catch { throw new DownloadError('PLUGIN_SPEC') }
    const pathname = parsedUrl.pathname
    const hostedRepo = /^\/[^/]+\/[^/]+\/?$/.test(pathname) && !/\.(?:tgz|tar\.gz|tar|zip|json|js|md)$/i.test(pathname)
    if (hostedRepo) {
      const { url, host, ref } = parseGitAddress(spec)
      return { spec, kind: 'git', host, url, ref, repo: repoNameFromUrl(url) }
    }
    let filename = ''
    try { filename = decodeURIComponent(pathname.split('/').filter(Boolean).pop() || '') } catch { filename = '' }
    const looksTarball = /\.(?:tgz|tar\.gz)$/i.test(filename)
    return {
      spec,
      kind: 'tarball',
      url: spec,
      host: parsedUrl.hostname.toLowerCase(),
      filename: looksTarball ? filename : `${(filename || repoNameFromUrl(spec) || 'plugin').replace(/\.[a-z0-9]+$/i, '')}.tgz`,
    }
  }
  const at = spec.indexOf('@', 1)
  const name = at === -1 ? spec : spec.slice(0, at)
  const range = at === -1 ? '' : spec.slice(at + 1).trim()
  if (!/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i.test(name) || name.length > 214) {
    throw new DownloadError('PLUGIN_SPEC')
  }
  if (at !== -1 && !range) throw new DownloadError('PLUGIN_SPEC')
  return { spec, kind: 'registry', name, range }
}

/* ---------------------------------------------------------- semver subset */

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(value || ''))
  if (!match) return null
  return { numbers: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] || '' }
}

function compareVersions(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return 0
  for (let index = 0; index < 3; index += 1) {
    if (left.numbers[index] !== right.numbers[index]) return left.numbers[index] - right.numbers[index]
  }
  if (left.pre === right.pre) return 0
  if (!left.pre) return 1
  if (!right.pre) return -1
  return left.pre < right.pre ? -1 : 1
}

function wildcardBounds(token) {
  const parts = token.split('.')
  const numbers = [0, 0, 0]
  let wildcardAt = -1
  for (let index = 0; index < 3; index += 1) {
    const part = parts[index]
    if (part === undefined) break
    if (/^[xX*]$/.test(part)) { wildcardAt = index; break }
    numbers[index] = Number(part)
  }
  return { numbers, wildcardAt }
}

function inComparator(version, comparator) {
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(comparator.trim())
  if (!match) return false
  const operator = match[1] || '='
  const token = match[2]
  if (token === '*' || token === '' || /^[xX]$/.test(token)) return true
  const parsed = parseVersion(token)
  if (!parsed) {
    const { numbers, wildcardAt } = wildcardBounds(token)
    const target = parseVersion(version)
    if (!target) return false
    const limit = wildcardAt === -1 ? 3 : wildcardAt
    for (let index = 0; index < limit; index += 1) {
      if (target.numbers[index] !== numbers[index]) return false
    }
    return true
  }
  const order = compareVersions(version, token)
  if (operator === '=') return order === 0
  if (operator === '>') return order > 0
  if (operator === '>=') return order >= 0
  if (operator === '<') return order < 0
  if (operator === '<=') return order <= 0
  const target = parseVersion(version)
  if (!target) return false
  if (operator === '^') {
    if (order < 0) return false
    if (target.numbers[0] !== parsed.numbers[0]) return false
    return true
  }
  /* ~ */
  if (order < 0) return false
  return target.numbers[0] === parsed.numbers[0] && target.numbers[1] === parsed.numbers[1]
}

/** Does one published version satisfy the spec's range (a small subset of semver)? */
export function satisfiesRange(version, range) {
  const raw = String(range || '').trim()
  if (!raw || raw === 'latest' || raw === '*') return true
  const alternatives = raw.split('||').map((item) => item.trim()).filter(Boolean)
  return alternatives.some((alternative) => {
    const comparators = alternative.split(/\s+/).filter(Boolean)
    if (comparators.length === 0) return true
    return comparators.every((comparator) => inComparator(version, comparator))
  })
}

/** Choose the version the spec names: a dist-tag, an exact version, or the highest satisfying one. */
export function pickVersion(meta, range) {
  const tags = meta && typeof meta['dist-tags'] === 'object' && meta['dist-tags'] ? meta['dist-tags'] : {}
  const versions = meta && typeof meta.versions === 'object' && meta.versions ? meta.versions : {}
  const wanted = String(range || '').trim()
  if (!wanted || wanted === 'latest') {
    const latest = typeof tags.latest === 'string' ? tags.latest : ''
    if (latest && versions[latest]) return latest
  }
  if (wanted && typeof tags[wanted] === 'string' && versions[tags[wanted]]) return tags[wanted]
  if (wanted && versions[wanted]) return wanted
  const candidates = Object.keys(versions).filter((version) => parseVersion(version) && satisfiesRange(version, wanted))
  if (candidates.length === 0) return ''
  candidates.sort(compareVersions)
  return candidates[candidates.length - 1]
}

/** Compare two versions, exposed for update detection in the UI. */
export function isNewerVersion(candidate, current) {
  return compareVersions(candidate, current) > 0
}

/* --------------------------------------------------------------- registry */

function descriptionOf(meta, manifest) {
  const fromManifest = manifest && typeof manifest.description === 'string' ? manifest.description.trim() : ''
  if (fromManifest) return fromManifest.slice(0, 1000)
  const fromMeta = meta && typeof meta.description === 'string' ? meta.description.trim() : ''
  return fromMeta.slice(0, 1000)
}

function authorOf(manifest, meta) {
  const source = (manifest && manifest.author) || (meta && meta.author)
  if (typeof source === 'string') return source.trim()
  if (source && typeof source === 'object' && typeof source.name === 'string') return source.name.trim()
  return ''
}

/**
 * Ask one registry for the current version only (`/<name>/latest`): the same
 * document npm publishes as `dist-tags.latest` in the packument, but a few
 * kilobytes instead of a few hundred. On a phone that is the difference
 * between a ~110 ms check and a ~400 ms one for a package with a long release
 * history. Never throws — an unsupported endpoint falls back to the packument.
 */
async function fetchLatestManifest(registry, name, { fetchImpl = fetch, signal } = {}) {
  const base = normalizeRegistryUrl(registry)
  if (!base) return null
  const timeout = AbortSignal.timeout(META_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response
  try {
    response = await fetchImpl(`${base}/${encodeURIComponent(name)}/latest`, {
      headers: { accept: 'application/json', 'user-agent': 'dsh-quick-downloader' },
      signal: combined,
      redirect: 'follow',
    })
  } catch {
    return null
  }
  if (!response.ok) {
    try { await response.body?.cancel?.() } catch { /* ignore */ }
    return null
  }
  let manifest
  try { manifest = await response.json() } catch { return null }
  if (!manifest || typeof manifest !== 'object') return null
  const version = typeof manifest.version === 'string' ? manifest.version : ''
  return version ? { version, manifest } : null
}

async function fetchRegistryMetadata(registry, name, { fetchImpl = fetch, signal } = {}) {
  const base = normalizeRegistryUrl(registry)
  if (!base) throw new DownloadError('PLUGIN_METADATA', { detail: 'no registry' })
  const timeout = AbortSignal.timeout(META_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response
  try {
    response = await fetchImpl(`${base}/${encodeURIComponent(name)}`, {
      headers: { accept: 'application/json', 'user-agent': 'dsh-quick-downloader' },
      signal: combined,
      redirect: 'follow',
    })
  } catch (error) {
    throw errorFromUnknown(error)
  }
  if (response.status === 404) throw new DownloadError('PLUGIN_NOT_FOUND', { name })
  if (!response.ok) throw new DownloadError(httpStatusToCode(response.status), { status: response.status })
  try {
    return await response.json()
  } catch (error) {
    throw new DownloadError('PLUGIN_METADATA', { detail: messageOf(error) })
  }
}

/**
 * Read the registry metadata and the tarball URL for one spec, asking the
 * registries in order and moving on while one of them cannot answer.
 *
 * @param registries - ordered registries (see source.js); `registry` is a
 *   single-registry shorthand kept for tests and older callers.
 */
export async function resolvePluginTarball({ spec, registry, registries, fetchImpl = fetch, signal } = {}) {
  const parsed = typeof spec === 'string' ? parsePluginSpec(spec) : spec
  if (!parsed || parsed.kind !== 'registry') throw new DownloadError('PLUGIN_SPEC')
  const candidates = Array.isArray(registries) && registries.length
    ? registries.map((item) => normalizeRegistryUrl(item)).filter(Boolean)
    : [normalizeRegistryUrl(registry, DEFAULT_REGISTRY)]
  let lastError = null
  let notFound = false
  /* The common case — "install this package" — needs one version, not the
     whole release history: ask `/latest` first and only pay for the full
     packument when a range actually has to be matched against it. */
  const wantsLatest = !parsed.range || parsed.range === 'latest'
  for (const base of candidates) {
    try {
      if (wantsLatest) {
        const fast = await fetchLatestManifest(base, parsed.name, { fetchImpl, signal })
        if (fast) {
          const manifest = fast.manifest
          const dist = manifest.dist && typeof manifest.dist === 'object' ? manifest.dist : {}
          if (typeof dist.tarball === 'string' && /^https?:\/\//i.test(dist.tarball)) {
            return {
              spec: parsed.spec,
              kind: 'registry',
              name: typeof manifest.name === 'string' ? manifest.name : parsed.name,
              bundle: declaresBundle(manifest),
              version: fast.version,
              tarball: dist.tarball,
              integrity: typeof dist.integrity === 'string' ? dist.integrity : '',
              shasum: typeof dist.shasum === 'string' ? dist.shasum : '',
              registry: base,
              registryOrder: candidates,
              description: descriptionOf(null, manifest),
              author: authorOf(manifest, null),
              homepage: typeof manifest.homepage === 'string' ? manifest.homepage : '',
            }
          }
        }
      }
      const meta = await fetchRegistryMetadata(base, parsed.name, { fetchImpl, signal })
      const version = pickVersion(meta, parsed.range)
      if (!version) throw new DownloadError('PLUGIN_NO_VERSION', { name: parsed.name, range: parsed.range || 'latest' })
      const manifest = meta.versions && meta.versions[version] ? meta.versions[version] : {}
      const dist = manifest.dist && typeof manifest.dist === 'object' ? manifest.dist : {}
      if (typeof dist.tarball !== 'string' || !/^https?:\/\//i.test(dist.tarball)) {
        throw new DownloadError('PLUGIN_TARBALL')
      }
      return {
        spec: parsed.spec,
        kind: 'registry',
        name: typeof manifest.name === 'string' ? manifest.name : parsed.name,
        bundle: declaresBundle(manifest),
        version,
        tarball: dist.tarball,
        integrity: typeof dist.integrity === 'string' ? dist.integrity : '',
        shasum: typeof dist.shasum === 'string' ? dist.shasum : '',
        registry: base,
        registryOrder: candidates,
        description: descriptionOf(meta, manifest),
        author: authorOf(manifest, meta),
        homepage: typeof manifest.homepage === 'string' ? manifest.homepage : '',
      }
    } catch (error) {
      const coded = errorFromUnknown(error)
      if (coded.code === 'HTTP_404' || coded.code === 'PLUGIN_NOT_FOUND') notFound = true
      lastError = coded
    }
  }
  if (notFound) throw new DownloadError('PLUGIN_NOT_FOUND', { name: parsed.name })
  throw lastError || new DownloadError('PLUGIN_METADATA', { detail: 'no registry answered' })
}

/* ------------------------------------------------------------- local path */

async function readLocalSpec(parsed) {
  const resolved = path.resolve(parsed.path)
  let stat
  try { stat = await fsp.stat(resolved) } catch { throw new DownloadError('DIR_MISSING', { detail: resolved }) }
  if (stat.isDirectory()) {
    let manifest
    try {
      manifest = JSON.parse(await fsp.readFile(path.join(resolved, 'package.json'), 'utf8'))
    } catch (error) {
      throw new DownloadError('PLUGIN_METADATA', { detail: `package.json: ${messageOf(error)}` })
    }
    return {
      kind: 'path',
      spec: parsed.spec,
      path: resolved,
      name: typeof manifest.name === 'string' ? manifest.name : '',
      version: typeof manifest.version === 'string' ? manifest.version : '',
      description: descriptionOf(null, manifest),
      bundle: declaresBundle(manifest),
    }
  }
  const filename = path.basename(resolved)
  const manifest = /\.(?:tgz|tar\.gz)$/i.test(filename) ? await readTarballManifest(resolved) : null
  if (manifest && declaresBundle(manifest) === false) {
    throw new DownloadError('PLUGIN_NOT_BUNDLE', {}, `${manifest.name || filename} declares no dsh.bundle`)
  }
  return {
    kind: 'path',
    spec: parsed.spec,
    path: resolved,
    name: (manifest && typeof manifest.name === 'string' && manifest.name) || filename.replace(/\.(?:tgz|tar\.gz)$/i, ''),
    version: (manifest && typeof manifest.version === 'string' && manifest.version) || '',
    description: manifest ? descriptionOf(null, manifest) : '',
    bundle: manifest ? declaresBundle(manifest) : undefined,
  }
}

/* -------------------------------------------------------------------- git */

/**
 * Run one child process, bounded by a timer and an optional abort signal.
 * Never rejects; the caller decides what a non-zero exit means.
 */
export function runProcess(command, args, options = {}) {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, error: options.signal.reason || new DOMException('Aborted', 'AbortError') })
      return
    }
    let child
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env || process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // git/pnpm can spawn helpers which inherit these stdout/stderr pipes.
        // Own a process group on POSIX so timeout/abort stops those helpers too.
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: messageOf(error), timedOut: false, error })
      return
    }
    const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : GIT_CLONE_TIMEOUT_MS
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let timer
    const finish = (code, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      resolve({ code: timedOut ? null : code, stdout, stderr, timedOut, error })
    }
    const kill = () => {
      if (process.platform !== 'win32' && child.pid > 0) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { /* fall back to child */ }
      }
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      // Do not await 'close': a surviving descendant can keep a pipe open long
      // after the deadline. The result must be bounded even if kill fails.
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const onAbort = () => {
      kill()
      finish(null, options.signal.reason || new DOMException('Aborted', 'AbortError'))
    }
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk)
      if (stdout.length > MAX_CAPTURE) stdout = stdout.slice(-MAX_CAPTURE / 2)
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
      if (stderr.length > MAX_CAPTURE) stderr = stderr.slice(-MAX_CAPTURE / 2)
    })
    child.on('error', (error) => finish(-1, error))
    child.on('close', (code) => finish(code))
    timer = setTimeout(() => { timedOut = true; kill(); finish(null) }, timeoutMs)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    if (options.signal?.aborted) onAbort()
  })
}

function gitSpawnMissing(result) {
  return !!result && (result.error && result.error.code === 'ENOENT')
}

function gitFailure(result, parsed) {
  const text = `${result.stderr || ''}\n${result.stdout || ''}`
  const lowered = text.toLowerCase()
  const host = parsed.host || parsed.url
  if (/could not resolve host|name or service not known|nodename nor servname|temporary failure in name resolution/.test(lowered)) {
    return new DownloadError('GIT_UNREACHABLE', { host }, tail(text))
  }
  if (/timed out|timeout/.test(lowered)) {
    return new DownloadError('GIT_TIMEOUT', { host, seconds: Math.round(GIT_CLONE_TIMEOUT_MS / 1000) }, tail(text))
  }
  if (/cannot run ssh|ssh: (?:no such file|not found)|unable to fork|no such file or directory/.test(lowered)) {
    return new DownloadError('GIT_SSH_MISSING', {}, tail(text))
  }
  if (/authentication failed|could not read username|terminal prompts disabled|invalid username or token|permission denied \(publickey\)|access denied|http 401|http 403/.test(lowered)) {
    return new DownloadError('GIT_AUTH_REQUIRED', { host }, tail(text))
  }
  if (/repository not found|does not appear to be a git repository|no such repository|http 404/.test(lowered)) {
    return new DownloadError('GIT_REPO_NOT_FOUND', { host }, tail(text))
  }
  return new DownloadError('GIT_CLONE_FAILED', {}, tail(text) || `git exited with ${result.code}`)
}

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' }

/**
 * Environment for one Git child process: the plain git settings plus the proxy
 * discovered for this install (so a running VPN/proxy client is actually used
 * instead of silently timing out).
 */
function gitEnv(proxy) {
  return caEnv(caBundlePath(), proxyEnv(proxy, GIT_ENV))
}

/** Check that the repository host answers before the settings page promises an install. */
export async function checkGitReachable(parsed, options = {}) {
  const runProcessImpl = typeof options.runProcessImpl === 'function' ? options.runProcessImpl : runProcess
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : GIT_CHECK_TIMEOUT_MS
  const args = ['ls-remote', '--refs', parsed.url]
  if (parsed.ref) args.push(parsed.ref)
  const result = await runProcessImpl('git', args, { timeoutMs, signal: options.signal, env: gitEnv(options.proxy) })
  if (gitSpawnMissing(result)) throw new DownloadError('GIT_MISSING')
  if (result.timedOut) throw new DownloadError('GIT_TIMEOUT', { host: parsed.host || parsed.url, seconds: Math.round(timeoutMs / 1000) })
  if (result.code !== 0) throw gitFailure(result, parsed)
  if (parsed.ref && !String(result.stdout || '').trim()) {
    throw new DownloadError('GIT_CLONE_FAILED', {}, `ref ${parsed.ref} not found`)
  }
  return true
}

async function readPackageJson(dir) {
  let raw
  try { raw = await fsp.readFile(path.join(dir, 'package.json'), 'utf8') } catch { throw new DownloadError('GIT_NO_PACKAGE') }
  let manifest
  try { manifest = JSON.parse(raw) } catch { throw new DownloadError('GIT_NO_PACKAGE') }
  if (!manifest || typeof manifest.name !== 'string' || !manifest.name || typeof manifest.version !== 'string' || !manifest.version) {
    throw new DownloadError('GIT_NO_PACKAGE')
  }
  return manifest
}

function token(value) {
  return String(value || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'x'
}

function shortHash(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex').slice(0, 8)
}

/**
 * Clone one Git repository (shallow when possible) and turn it into a local
 * `.tgz`: `pnpm pack` first (so lifecycle packing scripts run), plain
 * `git archive` when pnpm cannot pack the checkout.
 */
async function headCommit(dir, { runProcessImpl = runProcess, signal, env } = {}) {
  const result = await runProcessImpl('git', ['rev-parse', 'HEAD'], { cwd: dir, timeoutMs: 15000, signal, env })
  const text = String((result && result.stdout) || '').trim().split(/\s+/)[0] || ''
  return /^[0-9a-f]{40}$/i.test(text) ? text.toLowerCase() : ''
}

export async function downloadGitPlugin({ parsed, cacheDir, runProcessImpl = runProcess, timeoutMs = GIT_CLONE_TIMEOUT_MS, packTimeoutMs = GIT_PACK_TIMEOUT_MS, signal, proxy, onProgress } = {}) {
  await fsp.mkdir(cacheDir, { recursive: true })
  const report = typeof onProgress === 'function' ? onProgress : () => {}
  const tag = `${token(parsed.host)}-${token(parsed.repo)}-${shortHash(`${parsed.url}#${parsed.ref || ''}`)}-${Date.now().toString(36)}`
  const cloneDir = path.join(cacheDir, `git-${tag}`)
  try {
    report({ text: 'clone' })
    const shallow = ['clone', '--depth', '1']
    if (parsed.ref) shallow.push('--branch', parsed.ref)
    shallow.push(parsed.url, cloneDir)
    const env = gitEnv(proxy)
    /* Report how much has landed while the clone runs: a big repository used
       to sit at 0/0 with no visible movement. */
    const startedAt = Date.now()
    const poll = setInterval(() => {
      void directorySize(cloneDir).then((bytes) => {
        if (bytes > 0) report({ text: 'clone', bytes, elapsedMs: Date.now() - startedAt })
      }).catch(() => {})
    }, 700)
    if (typeof poll.unref === 'function') poll.unref()
    let result
    try {
      result = await runProcessImpl('git', shallow, { timeoutMs, signal, env })
    } finally {
      clearInterval(poll)
    }
    if (gitSpawnMissing(result)) throw new DownloadError('GIT_MISSING')
    if (result.timedOut) throw new DownloadError('GIT_TIMEOUT', { host: parsed.host || parsed.url, seconds: Math.round(timeoutMs / 1000) })
    if (result.code !== 0 && parsed.ref) {
      /* A tag or commit is not accepted by `--branch`; clone then check it out. */
      await fsp.rm(cloneDir, { recursive: true, force: true })
      const retryPoll = setInterval(() => {
        void directorySize(cloneDir).then((bytes) => {
          if (bytes > 0) report({ text: 'clone', bytes, elapsedMs: Date.now() - startedAt })
        }).catch(() => {})
      }, 700)
      if (typeof retryPoll.unref === 'function') retryPoll.unref()
      try {
        result = await runProcessImpl('git', ['clone', '--depth', '1', parsed.url, cloneDir], { timeoutMs, signal, env })
      } finally {
        clearInterval(retryPoll)
      }
      if (result.code === 0) {
        const checkout = await runProcessImpl('git', ['checkout', parsed.ref], { cwd: cloneDir, timeoutMs: packTimeoutMs, signal, env })
        if (checkout.code !== 0) result = checkout
      }
    }
    if (result.timedOut) throw new DownloadError('GIT_TIMEOUT', { host: parsed.host || parsed.url, seconds: Math.round(timeoutMs / 1000) })
    if (result.code !== 0) throw gitFailure(result, parsed)

    const manifest = await readPackageJson(cloneDir)
    /* The exact commit this checkout is, so a later update can be pinned to
       the same code (see `dependencySpec` for a Git install). */
    const commit = await headCommit(cloneDir, { runProcessImpl, signal, env })
    const clonedBytes = await directorySize(cloneDir)
    report({ text: 'pack', bytes: clonedBytes })
    let tgz = ''
    const packed = await runProcessImpl('pnpm', ['pack', '--pack-destination', cacheDir], { cwd: cloneDir, timeoutMs: packTimeoutMs, signal, env })
    if (packed.timedOut) throw new DownloadError('GIT_PACK_FAILED', {}, 'pnpm pack timed out')
    if (packed.code === 0) {
      const printed = String(packed.stdout || '').split(/\r?\n/).map((line) => line.trim()).filter((line) => /\.tgz$/i.test(line)).pop()
      const candidate = printed
        ? path.join(cacheDir, printed.split(/[\\/]/).pop())
        : path.join(cacheDir, `${manifest.name.replace(/^@/, '').replace(/\//g, '-')}-${manifest.version}.tgz`)
      if (fs.existsSync(candidate)) tgz = candidate
    }
    if (!tgz) {
      const archive = path.join(cacheDir, `git-${tag}.tgz`)
      report({ text: 'archive' })
      const archived = await runProcessImpl('git', ['archive', '--format=tgz', '--prefix=package/', '-o', archive, 'HEAD'], {
        cwd: cloneDir,
        timeoutMs: packTimeoutMs,
        signal,
        env,
      })
      if (archived.timedOut) throw new DownloadError('GIT_PACK_FAILED', {}, 'git archive timed out')
      if (archived.code !== 0) throw new DownloadError('GIT_PACK_FAILED', {}, tail(archived.stderr || archived.stdout || 'git archive failed'))
      tgz = archive
    }
    return {
      path: tgz,
      name: manifest.name,
      version: manifest.version,
      description: descriptionOf(null, manifest),
      host: parsed.host || '',
      ref: parsed.ref || '',
      commit,
    }
  } finally {
    try { await fsp.rm(cloneDir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

/* --------------------------------------------------------------- download */

/**
 * Bytes currently sitting in a directory tree.
 *
 * `git clone` gives no progress on the wire, and a large repository therefore
 * showed a frozen "cloning…" for minutes with 0/0 bytes. The clone directory
 * on disk is an honest proxy for how much has arrived, so it is polled while
 * the child runs.
 */
async function directorySize(dir, depth = 0) {
  if (depth > 6) return 0
  let total = 0
  let names = []
  try {
    names = await fsp.readdir(dir)
  } catch {
    return 0
  }
  for (const name of names) {
    const target = path.join(dir, name)
    try {
      const stat = await fsp.stat(target)
      if (stat.isDirectory()) total += await directorySize(target, depth + 1)
      else total += stat.size
    } catch { /* vanished mid-walk */ }
  }
  return total
}

function safeCacheName(name, version) {
  return `${name.replace(/^@/, '').replace(/[/\\<>:"|?*]/g, '-')}-${version}.tgz`
}

async function downloadThroughEngine({ engine, url, filename, cacheDir, connections, timeoutMs = DOWNLOAD_TIMEOUT_MS, onProgress, signal }) {
  if (!engine) throw new DownloadError('PLUGIN_NO_MANAGER', {}, 'no download engine')
  await fsp.mkdir(cacheDir, { recursive: true })
  const task = engine.add({ url, dir: cacheDir, filename, connections })
  if (typeof onProgress === 'function') {
    const unsubscribe = engine.subscribe(() => {
      const current = engine.snapshot().tasks.find((row) => row.id === task.id)
      if (current) onProgress(current)
    })
    try {
      const final = await engine.waitFor(task.id, { timeoutMs, signal })
      onProgress(final)
      if (final.status !== 'completed') {
        throw new DownloadError(final.errorCode || 'PLUGIN_INSTALL_FAILED', final.errorParams || {}, final.errorDetail || final.error || 'download failed')
      }
      return { path: final.path, task: final, filename: final.filename }
    } finally {
      try { unsubscribe() } catch { /* ignore */ }
    }
  }
  const final = await engine.waitFor(task.id, { timeoutMs, signal })
  if (final.status !== 'completed') {
    throw new DownloadError(final.errorCode || 'PLUGIN_INSTALL_FAILED', final.errorParams || {}, final.errorDetail || final.error || 'download failed')
  }
  return { path: final.path, task: final, filename: final.filename }
}

/** Download one resolved npm tarball through the engine, reusing a verified cache hit. */
export async function downloadPluginTarball({ engine, resolved, cacheDir, connections, timeoutMs = DOWNLOAD_TIMEOUT_MS, onProgress, signal } = {}) {
  await fsp.mkdir(cacheDir, { recursive: true })
  const filename = safeCacheName(resolved.name, resolved.version)
  const cached = path.join(cacheDir, filename)
  if (fs.existsSync(cached)) {
    try {
      await verifyTarball(cached, resolved.integrity)
      const stat = fs.statSync(cached)
      return { path: cached, filename, cached: true, task: { id: '', status: 'completed', total: stat.size, done: stat.size } }
    } catch { /* corrupted cache: fall through to a fresh download */ }
  }
  return downloadThroughEngine({ engine, url: resolved.tarball, filename, cacheDir, connections, timeoutMs, onProgress, signal })
}

/** Download a plain tarball link through the engine. */
export async function downloadUrlTarball({ engine, url, filename, cacheDir, connections, timeoutMs = DOWNLOAD_TIMEOUT_MS, onProgress, signal } = {}) {
  return downloadThroughEngine({ engine, url, filename, cacheDir, connections, timeoutMs, onProgress, signal })
}

/** Verify the tarball against the registry's `dist.integrity` (sha512), when present. */
export async function verifyTarball(file, integrity) {
  if (!integrity) return true
  const match = /^sha512-(.+)$/.exec(integrity.trim())
  if (!match) return true
  const buffer = await fsp.readFile(file)
  const actual = crypto.createHash('sha512').update(buffer).digest('base64')
  if (actual !== match[1]) {
    try { await fsp.unlink(file) } catch { /* ignore */ }
    throw new DownloadError('PLUGIN_INTEGRITY')
  }
  return true
}

/* ---------------------------------------------------------------- inspect */

async function headUrl(url, { fetchImpl = fetch, signal } = {}) {
  const timeout = AbortSignal.timeout(HEAD_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  const headers = { 'user-agent': 'dsh-quick-downloader', accept: '*/*' }
  let response
  try {
    response = await fetchImpl(url, { method: 'HEAD', headers, signal: combined, redirect: 'follow' })
    if (response.status === 405 || response.status === 403 || response.status === 501) {
      try { await response.body?.cancel() } catch { /* ignore */ }
      response = await fetchImpl(url, { method: 'GET', headers: { ...headers, range: 'bytes=0-0' }, signal: combined, redirect: 'follow' })
    }
  } catch (error) {
    throw errorFromUnknown(error)
  }
  const status = response.status
  const size = Number(response.headers.get('content-length')) || 0
  try { await response.body?.cancel() } catch { /* ignore */ }
  if (!response.ok) throw new DownloadError(httpStatusToCode(status), { status })
  return { status, size }
}

/**
 * Understand a spec without installing it: description, version and where it
 * comes from. Used both by the settings page "检查" button and as the first
 * pipeline stage.
 */
export async function inspectPlugin(options = {}) {
  const parsed = typeof options.spec === 'string' ? parsePluginSpec(options.spec) : options.spec
  const source = normalizeSource(options.source)
  const runProcessImpl = typeof options.runProcessImpl === 'function' ? options.runProcessImpl : runProcess
  if (parsed.kind === 'path') return readLocalSpec(parsed)
  if (parsed.kind === 'git') {
    const proxy = await proxyFor(options, 'git')
    /* Reachability and the repository description are two questions asked of
       two different hosts, so they run together: asking one after the other
       was most of this check's latency (\`git ls-remote\` alone measured 6.5 s
       against GitHub here). Both are bounded, and the first answer that is
       good enough ends the wait:
         - a Git host that is not GitHub answers with the reachability probe;
         - GitHub answers with its repository API, which needs no git binary,
           no clone, and no extra round trip — and an answer there is itself
           proof that the host and the repository are reachable. */
    /* The probe gets its own abort so the loser of the race is really stopped
       (a `git` child left running would hold a socket for its whole timeout). */
    const probeAbort = new AbortController()
    const probeSignal = options.signal ? AbortSignal.any([options.signal, probeAbort.signal]) : probeAbort.signal
    const probe = checkGitReachable(parsed, {
      runProcessImpl,
      timeoutMs: options.gitTimeoutMs || GIT_CHECK_TIMEOUT_MS,
      signal: probeSignal,
      proxy: proxy.proxy,
    }).then(() => ({ reachable: true, code: '' }), (error) => ({ reachable: false, code: toCodedError(error).code }))
    const api = githubRepoMeta(parsed, { fetchImpl: options.fetchImpl, signal: options.signal, proxy: proxy.proxy })
      .catch(() => null)
    const first = await Promise.race([probe, api])
    if (first && typeof first === 'object' && 'reachable' in first) {
      /* The probe spoke first, and it is authoritative for reachability. The
         description still gets a short grace: it is a nicety, never a reason
         to keep the page waiting. */
      const meta = await Promise.race([api, sleep(DESCRIPTION_GRACE_MS).then(() => null)]).catch(() => null)
      return {
        kind: 'git',
        spec: parsed.spec,
        url: parsed.url,
        host: parsed.host || '',
        ref: parsed.ref || '',
        name: (meta && meta.name) || parsed.repo || '',
        version: '',
        description: (meta && meta.description) || '',
        reachable: first.reachable,
        proxy: proxy.proxy || '',
        ...(first.reachable ? {} : { probeError: first.code }),
      }
    }
    const meta = first
    if (meta) {
      /* The API answered: that is proof enough, and the probe is abandoned so
         a slow or hanging \`git\` cannot hold the page. */
      void probe.then(() => {}, () => {})
      return {
        kind: 'git',
        spec: parsed.spec,
        url: parsed.url,
        host: parsed.host || '',
        ref: parsed.ref || '',
        name: meta.name || parsed.repo || '',
        version: '',
        description: meta.description || '',
        reachable: true,
        defaultBranch: meta.defaultBranch || '',
        proxy: proxy.proxy || '',
      }
    }
    /* Neither answered usefully: report the probe's verdict. */
    const verdict = await probe
    return {
      kind: 'git',
      spec: parsed.spec,
      url: parsed.url,
      host: parsed.host || '',
      ref: parsed.ref || '',
      name: parsed.repo || '',
      version: '',
      description: '',
      reachable: verdict.reachable,
      proxy: proxy.proxy || '',
      ...(verdict.reachable ? {} : { probeError: verdict.code }),
    }
  }
  if (parsed.kind === 'tarball') {
    const head = await headUrl(parsed.url, { fetchImpl: options.fetchImpl, signal: options.signal })
    return {
      kind: 'tarball',
      spec: parsed.spec,
      url: parsed.url,
      host: parsed.host || '',
      filename: parsed.filename,
      size: head.size,
      name: parsed.filename.replace(/\.(?:tgz|tar\.gz)$/i, ''),
      version: '',
      description: '',
    }
  }
  /* The check must feel instant: as soon as one link answers its test packet
     the winner is known, so the page stops waiting and the slow link keeps
     being tested in the background (its answer only refines the cache). */
  const choice = await registryOrder({
    source,
    official: options.official,
    mirror: options.mirror,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.probeTimeoutMs,
    firstAnswer: options.firstAnswer !== false,
  })
  const resolved = await resolvePluginTarball({
    spec: parsed.spec,
    registries: choice.order,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
  })
  /* The registry metadata is the published package.json, so a missing
     `dsh.bundle` there is authoritative: refuse before downloading anything. */
  if (resolved.bundle === false) throw new DownloadError('PLUGIN_NOT_BUNDLE', {}, `${resolved.name}@${resolved.version} declares no dsh.bundle`)
  return {
    ...resolved,
    kind: 'registry',
    source: choice.mode,
    order: choice.order,
    probe: choice.probe,
  }
}

/* ------------------------------------------------------ proxy / GitHub API */

/**
 * The proxy this install should use, from the downloader settings.
 * `manual` is taken as-is; `auto` verifies local proxy ports, then falls back
 * to "no proxy" when a VPN interface is already carrying the traffic.
 */
async function proxyFor(options, purpose) {
  const settings = options && options.engine && options.engine.settings ? options.engine.settings : {}
  const mode = normalizeProxyMode(options.proxyMode ?? settings.proxyMode)
  const manual = normalizeProxy(options.proxy ?? settings.proxy)
  if (mode === 'off') return { proxy: '', mode, purpose }
  if (mode === 'manual') {
    if (!manual && options.proxy !== undefined) throw new DownloadError('PROXY_INVALID', { value: String(options.proxy) })
    return { proxy: manual, mode, purpose }
  }
  const resolved = await resolveProxy({ proxyMode: mode, proxy: manual }, { timeoutMs: options.proxyTimeoutMs })
  return { proxy: resolved.proxy || '', mode, purpose, source: resolved.source, candidates: resolved.candidates, vpn: resolved.vpn }
}

/** Read one JSON API answer through a proxy with curl (fetch cannot proxy). */
async function curlJson(url, proxy) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qd-curl-'))
  const file = path.join(dir, 'body.json')
  try {
    const result = await fetchThroughProxy({ url, file, proxy, caBundle: caBundlePath(), timeoutMs: 15000, runProcessImpl: runProcess })
    if (!result.ok) return null
    const body = JSON.parse(await fsp.readFile(file, 'utf8'))
    if (!body || typeof body !== 'object' || body.message) return null
    return {
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' ? body.description : '',
      defaultBranch: typeof body.default_branch === 'string' ? body.default_branch : '',
      private: body.private === true,
    }
  } catch {
    return null
  } finally {
    try { await fsp.rm(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

/** `owner/repo` of a Git URL, for the GitHub API lookup. */
function repoOwner(url) {
  const match = /(?:https?:\/\/|git@)([^/:]+)[:/]([^/]+)\/([^/#]+?)(?:\.git)?(?:#.*)?$/i.exec(String(url || ''))
  return match ? match[2] : ''
}

function repoName(parsed) {
  if (parsed.repo) return String(parsed.repo).replace(/\.git$/, '')
  const match = /([^/]+?)(?:\.git)?(?:#.*)?$/.exec(String(parsed.url || ''))
  return match ? match[1] : ''
}

/** Read `owner/repo` from a GitHub API response: name, description, default branch. */
async function githubRepoMeta(parsed, options = {}) {
  const host = parsed.host || ''
  if (host !== 'github.com') return null
  const owner = (parsed.owner || repoOwner(parsed.url) || '').trim()
  const repo = repoName(parsed)
  if (!owner || !repo) return null
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}`
  /* Node's fetch ignores a proxy, so an explicit proxy goes through curl. */
  if (options.proxy) {
    const viaCurl = await curlJson(apiUrl, options.proxy)
    if (viaCurl) return viaCurl
    return null
  }
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
  const timeout = AbortSignal.timeout(Math.min(8000, META_TIMEOUT_MS))
  const combined = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  try {
    const response = await fetchImpl(apiUrl, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-quick-downloader' },
      signal: combined,
      redirect: 'follow',
    })
    if (!response.ok) return null
    const body = await response.json()
    if (!body || typeof body !== 'object') return null
    return {
      name: typeof body.name === 'string' ? body.name : '',
      description: typeof body.description === 'string' ? body.description : '',
      defaultBranch: typeof body.default_branch === 'string' ? body.default_branch : '',
      private: body.private === true,
    }
  } catch {
    return null
  }
}

/* -------------------------------------------------- GitHub archive fallback */

/**
 * Read the plugin name/version/description straight from a tarball, without
 * unpacking the whole archive. Returns `null` when the file has no readable
 * `package.json/package.json` entry.
 */
export async function readTarballManifest(file) {
  const listing = await runProcess('tar', ['-tzf', file], { timeoutMs: 20000 })
  if (listing.code !== 0) return null
  const entries = String(listing.stdout || '').split(/\r?\n/).filter(Boolean)
  const candidate = entries.find((entry) => /(?:^|\/)package\.json$/.test(entry) && entry.split('/').length <= 2)
  if (!candidate) return null
  const extracted = await runProcess('tar', ['-xzOf', file, candidate], { timeoutMs: 20000 })
  if (extracted.code !== 0) return null
  try {
    const manifest = JSON.parse(String(extracted.stdout || ''))
    return manifest && typeof manifest === 'object' ? manifest : null
  } catch {
    return null
  }
}

/** Does this manifest declare a DSH plugin bundle? */
export function declaresBundle(manifest) {
  return !!(manifest && manifest.dsh && typeof manifest.dsh === 'object' && manifest.dsh.bundle)
}

/**
 * Download a GitHub repository as an archive instead of cloning it.
 *
 * `codeload.github.com` answers where `git clone` often stalls, and it needs
 * no git binary at all: the archive is unpacked here, re-packed with the
 * `package/` prefix npm expects, and handed to the installer as a local file.
 */
export async function downloadGitArchive({ parsed, cacheDir, connections, engine, proxy, signal, onProgress, codeloadBase } = {}) {
  await fsp.mkdir(cacheDir, { recursive: true })
  const report = typeof onProgress === 'function' ? onProgress : () => {}
  const host = parsed.host || 'github.com'
  if (host !== 'github.com' && !codeloadBase) throw new DownloadError('GIT_UNREACHABLE', { host })
  const clean = String(parsed.url || '').replace(/^https?:\/\//i, '').replace(/\.git$/i, '')
  const owner = (clean.split('/')[1] || '').trim()
  const repo = (clean.split('/')[2] || '').trim()
  if (!owner || !repo) throw new DownloadError('GIT_UNREACHABLE', { host })
  const ref = parsed.ref || 'HEAD'
  /* `codeloadBase` exists for tests: production always uses codeload.github.com. */
  const url = `${codeloadBase || 'https://codeload.github.com'}/${owner}/${repo}/tar.gz/${ref}`
  report({ text: 'archive' })
  const workDir = path.join(cacheDir, `archive-${token(host)}-${token(repo)}-${shortHash(url)}-${Date.now().toString(36)}`)
  await fsp.mkdir(workDir, { recursive: true })
  try {
    const file = path.join(workDir, 'download.tgz')
    let source
    if (proxy) {
      /* fetch cannot use a proxy; curl can, and one archive stream is fine. */
      const fetched = await fetchThroughProxy({ url, file, proxy, caBundle: caBundlePath(), timeoutMs: 10 * 60 * 1000, runProcessImpl: runProcess })
      if (!fetched.ok) throw new DownloadError('GITHUB_PROXY_FAILED', { host: 'codeload.github.com', proxy }, fetched.error || '')
      source = file
    } else {
      const downloaded = await downloadThroughEngine({
        engine,
        url,
        filename: 'download.tgz',
        cacheDir: workDir,
        connections,
        signal,
        onProgress: (view) => report({ text: 'archive', view }),
      })
      source = downloaded.path
    }
    const listing = await runProcess('tar', ['-tzf', source], { timeoutMs: 60000 })
    if (listing.code !== 0) throw new DownloadError('GIT_CLONE_FAILED', {}, 'the archive could not be read')
    const entries = String(listing.stdout || '').split(/\r?\n/).filter(Boolean)
    const root = entries.length ? entries[0].split('/')[0] : ''
    if (!root || !entries.some((entry) => entry.startsWith(`${root}/`))) {
      throw new DownloadError('GIT_CLONE_FAILED', {}, 'the archive has no top folder')
    }
    const unpacked = path.join(workDir, 'src')
    await fsp.mkdir(unpacked, { recursive: true })
    const extracted = await runProcess('tar', ['-xzf', source, '-C', unpacked], { timeoutMs: 120000 })
    if (extracted.code !== 0) throw new DownloadError('GIT_CLONE_FAILED', {}, tail(extracted.stderr || '') || 'the archive could not be unpacked')
    const repoDir = path.join(unpacked, root)
    const manifest = await readPackageJson(repoDir)
    report({ text: 'pack' })
    const target = path.join(cacheDir, safeCacheName(manifest.name, manifest.version))
    await packDirectory(unpacked, root, target)
    /* codeload serves the archive of a ref, not a checkout, so the commit is
       the ref itself when the caller pinned one, and unknown for HEAD. A
       source the update path cannot pin is still better than a `file:` spec
       that can never be updated at all. */
    const commit = /^[0-9a-f]{40}$/i.test(parsed.ref || '') ? String(parsed.ref).toLowerCase() : ''
    return {
      path: target,
      name: manifest.name,
      version: manifest.version,
      description: descriptionOf(null, manifest),
      host,
      ref: parsed.ref || '',
      owner,
      repo,
      commit,
      via: 'archive',
    }
  } finally {
    /* Only the unpacking scratch directory goes: the packed `.tgz` lives in
       cacheDir next to it and must survive so a failed install can be retried
       without downloading the repository again. */
    try { await fsp.rm(workDir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

/**
 * Pack one directory into a `package/…`-prefixed `.tgz`.
 *
 * `tar -czf` cannot always spawn gzip on Android (busybox tar proxies the
 * compressor through a shell), so the stream is made with plain `tar` and
 * compressed in a second step — both work everywhere Node runs.
 */
export async function packDirectory(parentDir, folderName, target) {
  const tarPath = `${target}.tar`
  try {
    const archived = await runProcess('tar', ['-cf', tarPath, '--transform', 's,^[^/]*,package,', folderName], { cwd: parentDir, timeoutMs: 120000 })
    if (archived.code !== 0) throw new DownloadError('GIT_PACK_FAILED', {}, tail(archived.stderr || '') || 'tar could not build the archive')
    const gzipped = await runProcess('gzip', ['-9', '-f', tarPath], { timeoutMs: 120000 })
    if (gzipped.code !== 0) throw new DownloadError('GIT_PACK_FAILED', {}, tail(gzipped.stderr || '') || 'gzip could not compress the archive')
    await fsp.rename(`${tarPath}.gz`, target)
    return target
  } finally {
    try { await fsp.rm(tarPath, { force: true }) } catch { /* already gone */ }
  }
}

/**
 * The remote address a Git install came from, in the form this plugin's own
 * parser and the plugin manager both understand: `github:owner/repo`, plus
 * `#<commit>` when the exact commit is known (the plugin manager updates a
 * Git-installed bundle only to a spec pinned to a full commit).
 */
export function gitSourceOf(parsed, git) {
  const host = ((git && git.host) || parsed.host || '').toLowerCase()
  const owner = (git && git.owner) || repoOwner(parsed.url) || ''
  const repo = (git && git.repo) || repoName(parsed) || ''
  if (!owner || !repo) return ''
  const commit = (git && git.commit) || ''
  const suffix = commit ? `#${commit}` : ''
  const prefix = host === 'github.com' ? 'github' : host === 'gitlab.com' ? 'gitlab' : host === 'bitbucket.org' ? 'bitbucket' : ''
  if (!prefix) return `${parsed.url}${suffix}`
  return `${prefix}:${owner}/${repo}${suffix}`
}

/* --------------------------------------------------------------- pipeline */

/**
 * Prepare one local install file (or a local path) for the plugin manager.
 * Progress events: `{phase:'checking'|'downloading'|'verifying'}` plus
 * `{text}` while a Git repository is cloned/packed and `{view}` while the
 * engine downloads.
 */
export async function prepareInstall(options = {}) {
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {}
  const parsed = typeof options.spec === 'string' ? parsePluginSpec(options.spec) : options.spec
  /* The settings page already inspected this exact spec when the user pressed
     the button; re-inspecting here made every install show "checking" twice
     (two npm requests, two GitHub probes). A matching pre-checked result is
     reused as-is. */
  const reusable = options.inspected && options.inspected.kind ? options.inspected : null
  let inspected = reusable
  if (reusable) {
    onProgress({ phase: 'checked', inspected })
  } else {
    onProgress({ phase: 'checking' })
    inspected = await inspectPlugin({
      spec: parsed,
      source: options.source,
      official: options.official,
      mirror: options.mirror,
      fetchImpl: options.fetchImpl,
      runProcessImpl: options.runProcessImpl,
      signal: options.signal,
    })
    onProgress({ phase: 'checked', inspected })
  }
  const base = {
    parsed,
    inspected,
    name: inspected.name || '',
    version: inspected.version || '',
    description: inspected.description || '',
    kind: inspected.kind,
    host: inspected.host || '',
    registry: inspected.registry || '',
  }
  if (inspected.kind === 'path') {
    return { ...base, installSpec: inspected.spec, path: inspected.path }
  }
  if (inspected.kind === 'registry') {
    /* The tarball URL was already resolved during inspection; this stage is
       just the hand-off, but the UI still needs a name for it so "downloading"
       never appears while nothing is being downloaded. */
    onProgress({ phase: 'resolving' })
    onProgress({ phase: 'downloading' })
    const downloaded = await downloadPluginTarball({
      engine: options.engine,
      resolved: inspected,
      cacheDir: options.cacheDir,
      connections: options.connections,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      onProgress: (view) => onProgress({ phase: 'downloading', view }),
    })
    onProgress({ phase: 'verifying' })
    await verifyTarball(downloaded.path, inspected.integrity)
    /* The remote address this package really came from, so the saved
       dependency can be pointed back at it after a local install. */
    const source = inspected.name && inspected.version ? `${inspected.name}@${inspected.version}` : ''
    return { ...base, installSpec: `file:${downloaded.path}`, path: downloaded.path, source }
  }
  if (inspected.kind === 'tarball') {
    onProgress({ phase: 'resolving' })
    onProgress({ phase: 'downloading' })
    const downloaded = await downloadUrlTarball({
      engine: options.engine,
      url: inspected.url,
      filename: inspected.filename,
      cacheDir: options.cacheDir,
      connections: options.connections,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      onProgress: (view) => onProgress({ phase: 'downloading', view }),
    })
    return { ...base, installSpec: `file:${downloaded.path}`, path: downloaded.path }
  }
  /* Git addresses need a proxy decision and a reachability probe first: that
     is "resolving", not "downloading". */
  onProgress({ phase: 'resolving', text: 'git' })
  const proxy = await proxyFor(options, 'git')
  onProgress({ phase: 'downloading', text: 'git' })
  let git
  try {
    git = await downloadGitPlugin({
      parsed,
      cacheDir: options.cacheDir,
      runProcessImpl: options.runProcessImpl,
      timeoutMs: options.gitCloneTimeoutMs,
      packTimeoutMs: options.gitPackTimeoutMs,
      signal: options.signal,
      proxy: proxy.proxy,
      onProgress: (event) => onProgress({ phase: 'downloading', text: event.text }),
    })
  } catch (error) {
    /* `git clone` is the strict path; when it cannot reach GitHub, retry the
       same repository as an archive (a different host, no git needed) before
       giving up — this is the "try the VPN/other route first" behaviour. */
    const coded = toCodedError(error)
    /* Authentication is not a reachability problem: switching to the archive
       host would only replace "you need permission" with a confusing 404. */
    const retryable = ['GIT_TIMEOUT', 'GIT_UNREACHABLE', 'GIT_CLONE_FAILED', 'GITHUB_BLOCKED', 'GITHUB_PROXY_FAILED', 'GIT_REPO_NOT_FOUND']
    if (!retryable.includes(coded.code) || (parsed.host || '') !== 'github.com') throw coded
    onProgress({ phase: 'downloading', text: 'archive' })
    try {
      git = await downloadGitArchive({
        parsed,
        cacheDir: options.cacheDir,
        connections: options.connections,
        engine: options.engine,
        proxy: proxy.proxy,
        signal: options.signal,
        codeloadBase: options.codeloadBase,
        onProgress: (event) => onProgress({ phase: 'downloading', text: event.text, view: event.view }),
      })
    } catch (archiveError) {
      const second = toCodedError(archiveError)
      const networkCodes = ['NETWORK', 'TIMEOUT', 'DNS_NOT_FOUND', 'DNS_TEMP', 'CONN_REFUSED', 'CONN_RESET', 'OFFLINE', 'TLS', 'GIT_TIMEOUT', 'GIT_UNREACHABLE']
      /* Both routes failed on the network: that is "GitHub is unreachable",
         not a git or packing internal, so say so once, clearly. */
      if (networkCodes.includes(second.code)) {
        throw new DownloadError('GITHUB_BLOCKED', { host: parsed.host || 'github.com' }, `${second.code}: ${second.detail || ''}`)
      }
      /* A missing repository on the archive host is the same missing repo:
         keep the message the user can act on. */
      if (second.code === 'HTTP_404') throw new DownloadError('GIT_REPO_NOT_FOUND', { host: parsed.host || 'github.com' }, 'archive not found')
      throw second.code === 'UNKNOWN' ? coded : second
    }
  }
  return {
    ...base,
    name: git.name || base.name,
    version: git.version || base.version,
    description: git.description || base.description,
    installSpec: `file:${git.path}`,
    path: git.path,
    kind: 'git',
    via: git.via || 'git',
    /* The repository this came from, pinned to the commit when one is known:
       that is what a later update has to name to install the same code. */
    source: gitSourceOf(parsed, git),
  }
}

/* --------------------------------------------------------------- install */

const MANAGER_CODES = {
  'already-installed': 'PLUGIN_ALREADY',
  'not-bundle': 'PLUGIN_NOT_BUNDLE',
  'incompatible-version': 'PLUGIN_INCOMPATIBLE',
  'invalid-spec': 'PLUGIN_SPEC',
  'unsupported-platform': 'PLUGIN_INCOMPATIBLE',
  'not-found': 'PLUGIN_NOT_FOUND',
  'no-matching-version': 'PLUGIN_NO_VERSION',
}

const MANAGER_KINDS = {
  'pnpm-missing': 'PLUGIN_NO_PNPM',
  timeout: 'PLUGIN_TIMEOUT',
  network: 'NETWORK',
  'disk-full': 'PLUGIN_DISK_FULL',
  permission: 'PLUGIN_PERMISSION',
  'build-blocked': 'PLUGIN_BUILD_BLOCKED',
}

/** Map a management failure (result object or thrown error) to our catalog. */
export function toCodedError(resultOrError) {
  if (resultOrError instanceof DownloadError) return resultOrError
  const result = resultOrError && typeof resultOrError === 'object' ? resultOrError : {}
  const error = result.error && typeof result.error === 'object' ? result.error : result
  const kind = result.packageResult && result.packageResult.kind
  const code = MANAGER_CODES[error.code] || MANAGER_KINDS[kind]
  const detail = typeof error.diagnostic === 'string'
    ? error.diagnostic
    : (result.packageResult && typeof result.packageResult.output === 'string'
      ? tail(result.packageResult.output)
      : tail(error.message || ''))
  if (code) {
    const incompatible = Array.isArray(error.incompatible) && error.incompatible[0]
    if (code === 'PLUGIN_INCOMPATIBLE' && incompatible) {
      return new DownloadError(code, { detail: `${incompatible.name || ''} ${incompatible.version || ''}`.trim() || 'version mismatch' })
    }
    return new DownloadError(code, {}, detail)
  }
  if (resultOrError && resultOrError.application === 'failed') {
    return new DownloadError('PLUGIN_INSTALL_FAILED', {}, detail || 'install failed')
  }
  return errorFromUnknown(resultOrError && resultOrError.code ? resultOrError : resultOrError)
}

function failureFromResult(result) {
  if (!result || typeof result !== 'object') throw new DownloadError('PLUGIN_INSTALL_FAILED', {}, 'installer returned no result')
  if (result.application === 'failed') throw toCodedError(result)
  if (result.application === 'cancelled') throw new DownloadError('PLUGIN_INSTALL_FAILED', {}, 'installation cancelled')
  return result
}

/** Read the installed version of one package from the profile manifest. */
export function installedVersionFrom(profileDir, name) {
  if (!profileDir || !name) return ''
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
    const value = manifest && manifest.dependencies && manifest.dependencies[name]
    if (typeof value !== 'string') return ''
    const match = /\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/.exec(value)
    return match ? match[0] : value
  } catch {
    return ''
  }
}

/** One accelerated install, observable by the settings page and the agent tool. */
export class PluginInstaller {
  constructor(options = {}) {
    this.ctx = options.ctx
    this.engine = options.engine || null
    this.cacheDir = options.cacheDir || ''
    this.logger = options.logger
    this.official = options.official || DEFAULT_REGISTRY
    this.mirror = options.mirror || DEFAULT_MIRROR
    this.fetchImpl = options.fetchImpl
    this.runProcessImpl = options.runProcessImpl
    this.jobs = new Map()
    this._proxy = null
    this._disposed = false
  }

  settings() {
    return (this.engine && this.engine.settings) || {}
  }

  /** Last proxy discovery, for the settings page. */
  proxyStatus() {
    const settings = this.settings()
    return {
      mode: normalizeProxyMode(settings.proxyMode),
      manual: normalizeProxy(settings.proxy),
      ...(this._proxy || { proxy: null, source: 'unknown', candidates: [], vpn: [], checked: 0 }),
    }
  }

  /** Probe now (settings page "检测代理" button) and remember the answer. */
  async detectProxyNow() {
    resetProxyCache()
    const settings = this.settings()
    const mode = normalizeProxyMode(settings.proxyMode)
    const manual = normalizeProxy(settings.proxy)
    if (mode === 'off') {
      this._proxy = { proxy: null, source: 'off', candidates: [], vpn: vpnInterfaces(), checked: Date.now() }
      return this.proxyStatus()
    }
    if (mode === 'manual' && !manual) {
      this._proxy = { proxy: null, source: 'manual-empty', candidates: [], vpn: vpnInterfaces(), checked: Date.now() }
      return this.proxyStatus()
    }
    this._proxy = await resolveProxy({ proxyMode: mode, proxy: manual }, { timeoutMs: 2500 })
    return this.proxyStatus()
  }

  manager() {
    let manager
    try { manager = this.ctx && this.ctx.get('pluginManager') } catch { manager = undefined }
    return manager && typeof manager.installBundle === 'function' ? manager : null
  }

  profileDir() {
    try {
      const profile = this.ctx && this.ctx.get('profileContext')
      if (profile && typeof profile.dir === 'string' && profile.dir) return profile.dir
    } catch { /* no profile service */ }
    try {
      const profile = this.manager() && this.manager().profile
      if (profile && typeof profile.dir === 'string' && profile.dir) return profile.dir
    } catch { /* private field is optional */ }
    return ''
  }

  installedVersion(name) {
    return installedVersionFrom(this.profileDir(), name)
  }

  /**
   * Point the saved dependency of one locally-installed package back at the
   * remote address it really came from.
   *
   * Every accelerated install hands the plugin manager a local `file:`
   * tarball, and pnpm records exactly that in the profile:
   * `"<name>": "file:/…/plugin-cache/<name>-<version>.tgz"`. Two things follow,
   * and both are bad:
   *
   *   - the plugin manager can no longer update the bundle: a `file:`
   *     dependency is neither a registry copy (`name@version`) nor a Git copy
   *     pinned to a commit, so it offers no update at all;
   *   - deleting those bytes while that line survives leaves the next pnpm run
   *     — for any plugin at all — failing on ENOENT.
   *
   * So the dependency is first rewritten to the remote address, the lockfile is
   * re-synced, and only then are the bytes unlinked — and only when the caller
   * asked for that. A package installed from a path the user owns is never
   * touched: that file is the user's source, not our cache.
   *
   * @param name - the package name as the profile records it.
   * @param options - `source` (the remote address to write), `version` (the
   *   fallback registry pin) and `deleteFile` (unlink the cache entry).
   * @returns `{repointed, dependency, removed, reason, lockfile}`.
   */
  async repointLocalPackage(name, options = {}) {
    const profileDir = this.profileDir()
    if (!profileDir) return { repointed: false, removed: false, reason: 'no-profile' }
    const manifestPath = path.join(profileDir, 'package.json')
    let manifest
    try {
      manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'))
    } catch {
      return { repointed: false, removed: false, reason: 'no-manifest' }
    }
    const dependencies = manifest && manifest.dependencies
    const current = dependencies && typeof dependencies === 'object' ? dependencies[name] : undefined
    if (typeof current !== 'string' || !/^file:/i.test(current)) {
      return { repointed: false, removed: false, reason: 'not-ours' }
    }
    const target = path.resolve(profileDir, current.replace(/^file:/i, ''))
    /* Refuse to touch anything that is not inside this installer's cache: a
       `file:` spec the user wrote by hand must keep working. */
    let insideCache = false
    try {
      const cacheRoot = path.resolve(this.cacheDir)
      insideCache = target === cacheRoot || target.startsWith(`${cacheRoot}${path.sep}`)
    } catch { insideCache = false }
    if (!insideCache) return { repointed: false, removed: false, reason: 'outside-cache', path: target }

    const source = typeof options.source === 'string' ? options.source.trim() : ''
    const version = typeof options.version === 'string' && /^\d+\.\d+\.\d+/.test(options.version) ? options.version : ''
    /* Only a spec that can be resolved again later may replace the local one:
       a Git address or a full package name; a bare version number is a
       registry pin and has to come with the name. */
    let written = ''
    if (source && !/^\d+\.\d+\.\d+/.test(source)) written = source
    else if (version) written = version
    if (!written) return { repointed: false, removed: false, reason: 'no-source', path: target }
    if (written === current) return { repointed: false, removed: false, reason: 'unchanged', path: target, dependency: current }

    const previous = dependencies[name]
    dependencies[name] = written
    try {
      await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    } catch (error) {
      dependencies[name] = previous
      return { repointed: false, removed: false, reason: 'manifest-write', error: messageOf(error) }
    }
    /* pnpm refuses to move a dependency onto a remote spec while the lockfile
       still records the old `file:` one, so sync it as well. Best effort: a
       failed sync is reported, never fatal to the install. */
    const lockfile = await this._syncLockfile(profileDir)
    let removed = false
    if (options.deleteFile === true) {
      try {
        const stat = await fsp.stat(target)
        if (stat.isFile()) await fsp.unlink(target)
        removed = true
      } catch { /* already gone is the goal */ }
    }
    return { repointed: true, removed, path: target, dependency: written, previous, lockfile }
  }

  /** Backwards-compatible shim: repoint the dependency, then drop the cache file. */
  async dropLocalPackage(name, version) {
    const result = await this.repointLocalPackage(name, { version, deleteFile: true })
    return { ...result, removed: result.removed === true }
  }

  async _syncLockfile(profileDir) {
    const runProcessImpl = this.runProcessImpl || runProcess
    try {
      const result = await runProcessImpl('pnpm', ['install', '--lockfile-only'], {
        cwd: profileDir,
        /* The profile may carry a `github:` dependency, which makes pnpm
           re-resolve the whole graph; bound it so a slow network cannot turn
           a finished install into a stalled one. A failed sync is harmless —
           the next `pnpm add` re-resolves a mismatch by itself. */
        timeoutMs: 45000,
        env: caEnv(caBundlePath(), proxyEnv(this.settings().proxy, process.env)),
      })
      return result && result.code === 0 ? 'synced' : 'failed'
    } catch {
      return 'failed'
    }
  }

  snapshot() {
    return [...this.jobs.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, 20)
      .map((job) => this.view(job))
  }

  view(job) {
    return {
      id: job.id,
      spec: job.spec,
      kind: job.kind,
      name: job.name,
      version: job.version,
      description: job.description,
      host: job.host,
      registry: job.registry,
      phase: job.phase,
      method: job.method,
      via: job.via || '',
      progress: job.progress,
      progressText: job.progressText,
      result: job.result,
      errorCode: job.errorCode,
      errorParams: job.errorParams,
      errorDetail: job.errorDetail,
      message: job.message,
      removedVersion: job.removedVersion,
      dropped: job.dropped || null,
      sourceFix: job.sourceFix || null,
      restoredVersion: job.restoredVersion,
      restoreFailed: job.restoreFailed,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    }
  }

  /** Read one spec without installing it (the settings page "检查" step). */
  async inspect(spec) {
    const parsed = parsePluginSpec(spec)
    const settings = this.settings()
    const inspected = await inspectPlugin({
      spec: parsed,
      source: settings.source,
      official: this.official,
      mirror: this.mirror,
      fetchImpl: this.fetchImpl,
      runProcessImpl: this.runProcessImpl,
      engine: this.engine,
      proxyMode: settings.proxyMode,
      proxy: settings.proxy,
    })
    if (inspected.proxy !== undefined) this._proxy = { ...(this._proxy || {}), proxy: inspected.proxy || null, source: inspected.proxy ? 'used' : (this._proxy && this._proxy.source) || 'none', checked: Date.now() }
    const installed = this.installedVersion(inspected.name)
    return {
      ...inspected,
      installed,
      update: !!installed && !!inspected.version && compareVersions(inspected.version, installed) !== 0,
    }
  }

  /** Start one installation. Resolves immediately with the job; poll `snapshot()` for progress. */
  start(spec, options = {}) {
    const parsed = parsePluginSpec(spec)
    /* A result the caller already inspected (the settings page does it on the
       button press) travels with the job so the pipeline does not inspect the
       same spec a second time. */
    const preInspected = options.inspected && options.inspected.kind ? options.inspected : null
    const job = {
      id: newJobId(),
      spec: parsed.spec,
      parsed,
      kind: parsed.kind,
      name: '',
      version: '',
      description: '',
      host: parsed.host || '',
      registry: '',
      phase: 'queued',
      method: '',
      via: '',
      progress: { total: 0, done: 0, percent: 0, speed: 0 },
      progressText: '',
      result: null,
      errorCode: '',
      errorParams: {},
      errorDetail: '',
      message: '',
      removedVersion: '',
      restoredVersion: '',
      restoreFailed: false,
      sourceFix: null,
      dropped: null,
      startedAt: Date.now(),
      finishedAt: 0,
      _connections: options.connections,
      _inspected: preInspected,
      /* The prepared local file, kept so a failed install can be retried
         without downloading again — and so a failure never has to throw the
         already-verified package away. */
      _prepared: null,
    }
    this.jobs.set(job.id, job)
    void this._run(job).catch((error) => {
      this.logger?.warn?.(`dsh-quick-downloader: installer job failed: ${messageOf(error)}`)
    })
    return this.view(job)
  }

  _setError(job, error) {
    const coded = toCodedError(error)
    job.phase = 'failed'
    job.errorCode = coded.code
    job.errorParams = coded.params
    job.errorDetail = coded.detail
    job.message = ''
    job.finishedAt = Date.now()
  }

  _onProgress(job, event) {
    if (!event || typeof event !== 'object') return
    if (event.phase === 'checked' && event.inspected) {
      const inspected = event.inspected
      job.kind = inspected.kind || job.kind
      job.name = inspected.name || job.name
      job.version = inspected.version || job.version
      job.description = inspected.description || job.description
      job.host = inspected.host || job.host
      job.registry = inspected.registry || job.registry
      return
    }
    if (event.phase === 'downloading') {
      job.phase = 'downloading'
      if (event.text === 'clone') job.progressText = 'git-clone'
      else if (event.text === 'pack') job.progressText = 'git-pack'
      else if (event.text === 'archive') job.progressText = 'git-archive'
      if (event.view) {
        job.progress = {
          total: event.view.total || 0,
          done: event.view.done || 0,
          percent: event.view.percent || 0,
          speed: event.view.speed || 0,
        }
      } else if (Number(event.bytes) > 0) {
        /* A git clone has no total to divide by, so the count goes in `done`
           and `total` stays 0 — the UI shows "4.3 MB" instead of "0 / 0". */
        job.progress = { total: 0, done: Number(event.bytes), percent: 0, speed: 0 }
      }
      return
    }
    if (event.phase === 'resolving') {
      job.phase = 'resolving'
      if (event.text === 'git') job.progressText = 'git-resolve'
      return
    }
    if (event.phase === 'verifying') {
      job.phase = 'verifying'
      return
    }
    if (event.phase === 'checking') job.phase = 'checking'
  }

  /**
   * After a successful install, make the saved dependency usable again.
   *
   * Two switches decide what happens: source correction defaults to on,
   * while deleting the downloaded file defaults to off.
   *
   *   `fixSource`      rewrite the profile's `file:/…/cache/…tgz` back to the
   *                   remote address this install came from, so the plugin
   *                   manager can update the bundle later;
   *   `removeAfterInstall` delete the downloaded package once that is done.
   *
   * With `fixSource` on, deleting the file is free: the dependency no longer
   * points at it, so nothing can break. With it off, a deletion still has to
   * leave *some* resolvable spec behind (the registry pin, for a registry
   * install) or it is skipped, because a dangling `file:` line breaks the
   * whole profile's next pnpm run, not just this plugin.
   *
   * Never fails the job: the plugin is already installed, so a cleanup problem
   * is a note, not an error.
   */
  async _maybeDropPackage(job) {
    try {
      const settings = this.settings()
      const fixSource = settings.fixSource !== false
      const removeFile = settings.removeAfterInstall === true
      if (!fixSource && !removeFile) {
        job.sourceFix = null
        job.dropped = null
        return
      }
      /* A local folder is the user's own source, never our cache. */
      if (job.kind === 'path' || job.method === 'local') {
        job.sourceFix = { repointed: false, reason: 'not-ours' }
        job.dropped = { removed: false, reason: 'not-ours' }
        return
      }
      const source = (job._prepared && job._prepared.source) || ''
      /* A `file:` dependency can only be pointed somewhere that will still
         resolve later: the remote address this install came from, or — for a
         registry install — the published version. A Git install whose commit
         nobody recorded has no such address, and rewriting it to a registry
         pin would turn "no local cache" into a hard 404 on the next resolve,
         which is worse than keeping the bytes. */
      const registryPin = job.kind === 'registry' && /^\d+\.\d+\.\d+/.test(job.version || '')
      if (!source && !registryPin) {
        job.sourceFix = { repointed: false, reason: 'no-source' }
        job.dropped = { removed: false, reason: 'no-source' }
        return
      }
      const result = await this.repointLocalPackage(job.name, {
        source,
        version: job.version,
        deleteFile: removeFile && (fixSource || !!source),
      })
      job.sourceFix = { repointed: result.repointed === true, reason: result.reason || '', dependency: result.dependency || '', previous: result.previous || '' }
      job.dropped = result.removed === true
        ? { removed: true, path: result.path, lockfile: result.lockfile }
        : { removed: false, reason: result.reason || (removeFile ? 'not-removed' : 'switch-off') }
      if (result.repointed) {
        this.logger?.info?.(`dsh-quick-downloader: ${job.name} now depends on ${result.dependency} instead of the cached file`)
      }
    } catch (error) {
      this.logger?.warn?.(`dsh-quick-downloader: could not fix the saved source: ${messageOf(error)}`)
    }
  }

  _applyResult(job, result, method) {
    if (!result || typeof result !== 'object') throw new DownloadError('PLUGIN_INSTALL_FAILED', {}, 'installer returned no result')
    if (result.application === 'failed') throw toCodedError(result)
    if (result.application === 'cancelled') throw new DownloadError('PLUGIN_INSTALL_FAILED', {}, 'installation cancelled')
    job.method = method
    job.phase = 'done'
    job.name = typeof result.bundle === 'string' ? result.bundle : (result.target || job.name)
    job.version = typeof result.version === 'string' ? result.version : job.version
    job.result = {
      application: result.application,
      changed: result.changed === true,
      restartRequired: result.application === 'restart-required',
      restartReason: typeof result.restartReason === 'string' ? result.restartReason : '',
      target: typeof result.target === 'string' ? result.target : '',
      bundle: typeof result.bundle === 'string' ? result.bundle : '',
      version: typeof result.version === 'string' ? result.version : '',
    }
    job.finishedAt = Date.now()
    return result
  }

  async _remove(manager, name) {
    let result
    try {
      result = await manager.removeBundle(name)
    } catch (error) {
      throw new DownloadError('PLUGIN_REMOVE_FAILED', {}, tail(messageOf(error)))
    }
    if (result && result.application === 'failed') {
      throw new DownloadError('PLUGIN_REMOVE_FAILED', {}, tail(result.error && result.error.diagnostic) || 'remove failed')
    }
    return result
  }

  /** Best effort: put the previous version back after a failed update. */
  async _restore(job, manager, previousVersion) {
    job.phase = 'restoring'
    try {
      if (!/^\d+\.\d+\.\d+/.test(previousVersion)) throw new DownloadError('PLUGIN_RESTORE_FAILED', {}, `cannot reinstall ${previousVersion}`)
      const settings = this.settings()
      const prepared = await prepareInstall({
        spec: `${job.name}@${previousVersion}`,
        engine: this.engine,
        cacheDir: this.cacheDir,
        source: settings.source,
        official: this.official,
        mirror: this.mirror,
        fetchImpl: this.fetchImpl,
        runProcessImpl: this.runProcessImpl,
        connections: job._connections ?? settings.connections,
        proxyMode: settings.proxyMode,
        proxy: settings.proxy,
      })
      const options = prepared.registry ? { registry: prepared.registry } : {}
      const result = await manager.installBundle(prepared.installSpec, options)
      if (result && result.application === 'failed') throw toCodedError(result)
      job.restoredVersion = previousVersion
      job.restoreFailed = false
    } catch (error) {
      job.restoreFailed = true
      job.restoredVersion = ''
      this.logger?.warn?.(`dsh-quick-downloader: could not restore ${job.name}@${previousVersion}: ${messageOf(error)}`)
    }
  }

  async _run(job) {
    try {
      const manager = this.manager()
      if (!manager) throw new DownloadError('PLUGIN_NO_MANAGER')
      const settings = this.settings()
      const prepared = await prepareInstall({
        spec: job.parsed,
        inspected: job._inspected,
        engine: this.engine,
        cacheDir: this.cacheDir,
        source: settings.source,
        official: this.official,
        mirror: this.mirror,
        fetchImpl: this.fetchImpl,
        runProcessImpl: this.runProcessImpl,
        connections: job._connections ?? settings.connections,
        proxyMode: settings.proxyMode,
        proxy: settings.proxy,
        onProgress: (event) => this._onProgress(job, event),
      })
      /* The pre-checked result is single-use: a retry must inspect again so a
         stale answer cannot be reused against a changed registry. */
      job._inspected = null
      job._prepared = prepared
      job.name = prepared.name || job.name
      job.version = prepared.version || job.version
      job.description = prepared.description || job.description
      job.kind = prepared.kind || job.kind
      job.host = prepared.host || job.host
      job.registry = prepared.registry || job.registry
      job.via = prepared.via || job.via
      const previous = this.installedVersion(job.name)
      if (previous) {
        job.phase = 'removing'
        job.removedVersion = previous
        await this._remove(manager, job.name)
      }
      job.phase = 'installing'
      const options = prepared.registry ? { registry: prepared.registry } : {}
      try {
        const result = await manager.installBundle(prepared.installSpec, options)
        this._applyResult(job, result, prepared.kind === 'git' ? 'git' : prepared.kind === 'path' ? 'local' : 'fast')
        await this._maybeDropPackage(job)
      } catch (error) {
        if (previous) await this._restore(job, manager, previous)
        throw error
      }
    } catch (error) {
      this._setError(job, error)
    }
  }

  /**
   * Retry a failed install without downloading again.
   *
   * The verified local file from the first attempt is still on disk; deleting
   * it on failure (or requiring a fresh download to retry) both wasted the
   * work and, for a 25 MB plugin on mobile data, was actively hostile. The job
   * restarts in `installing` with the same file.
   *
   * Falls back to a full re-run when there is no prepared file to reuse
   * (a failure that happened before anything was downloaded).
   */
  async retry(id) {
    const job = this.jobs.get(id)
    if (!job) throw new DownloadError('TASK_NOT_FOUND', {}, `install job ${id}`)
    if (job.phase !== 'failed') throw new DownloadError('TASK_STATE', {}, `install job is ${job.phase}`)
    const manager = this.manager()
    if (!manager) throw new DownloadError('PLUGIN_NO_MANAGER')
    const prepared = job._prepared
    job.phase = 'installing'
    job.errorCode = ''
    job.errorParams = {}
    job.errorDetail = ''
    job.message = ''
    job.restoreFailed = false
    job.finishedAt = 0
    try {
      if (!prepared || !prepared.installSpec) {
        /* Nothing local to reuse: redo the whole pipeline. */
        job._inspected = null
        job._prepared = null
        await this._run(job)
        return this.view(job)
      }
      const options = prepared.registry ? { registry: prepared.registry } : {}
      const result = await manager.installBundle(prepared.installSpec, options)
      this._applyResult(job, result, prepared.kind === 'git' ? 'git' : prepared.kind === 'path' ? 'local' : 'fast')
    } catch (error) {
      this._setError(job, error)
    }
    return this.view(job)
  }

  /**
   * Remove leftover scratch directories from interrupted archive downloads.
   *
   * A crash or a killed download leaves `archive-*` folders behind; they are
   * empty and useless, but they accumulate. Finished `.tgz` files are never
   * touched — they are the verified packages a retry reuses.
   */
  async cleanCache(options = {}) {
    const dir = options.dir || this.cacheDir
    let removed = 0
    let names = []
    try {
      names = await fsp.readdir(dir)
    } catch {
      return { removed: 0, scanned: 0 }
    }
    for (const name of names) {
      if (!/^(?:archive|git)-/.test(name)) continue
      const target = path.join(dir, name)
      try {
        const stat = await fsp.stat(target)
        if (!stat.isDirectory()) continue
        await fsp.rm(target, { recursive: true, force: true })
        removed += 1
      } catch { /* in use or already gone */ }
    }
    return { removed, scanned: names.length }
  }

  dispose() {
    this._disposed = true
    this.jobs.clear()
  }
}