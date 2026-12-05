/**
 * dsh-quick-downloader — multi-connection (segmented) HTTP(S) download engine.
 *
 * One task owns one file. The task splits its byte range into chunks and a
 * pool of `connections` workers pulls the next unfinished chunk (HTTP Range).
 * Files are written directly at their offset into a `.part` file, so a pause
 * keeps completed chunks and a resume only re-fetches the chunk that was in
 * flight. Servers without Range support fall back to one sequential stream.
 *
 * The engine is transport agnostic: `index.js` exposes it over the Web GUI
 * HTTP routes and as an agent tool.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { DownloadError, errorFromUnknown, httpError, isDownloadError, describeError } from './errors.js'
import { normalizeSource, normalizeToggle, LOSS_WINDOW_MS } from './source.js'
import { normalizeProxy, normalizeProxyMode } from './network.js'
import { applySystemTrust, trustStatus, caBundlePath, resetTrust } from './trust.js'

export const DEFAULT_CONNECTIONS = 16
export const MAX_CONNECTIONS = 64
export const DEFAULT_MAX_TASKS = 2
export const DEFAULT_TIMEOUT_SECONDS = 20
export const DEFAULT_TIMEOUT_RETRIES = 3
/** Auto timeout = this multiple of the measured round-trip time. */
export const AUTO_TIMEOUT_FACTOR = 2
/** Each consecutive timeout multiplies the budget again by this much. */
export const AUTO_TIMEOUT_GROWTH = 2
/** Auto mode always retries this many times before calling the link unstable. */
export const AUTO_TIMEOUT_RETRIES = 3
const AUTO_TIMEOUT_MIN_MS = 3000
const AUTO_TIMEOUT_MAX_MS = 300000
export const TIMEOUT_MODES = ['fixed', 'auto']
const MIN_CHUNK = 256 * 1024
const MAX_CHUNK = 8 * 1024 * 1024
const MAX_RETRIES = 3
const TICK_MS = 1000
const MAX_TIMEOUT_SECONDS = 600
const MAX_TIMEOUT_RETRIES = 20
/** NAME_MAX is 255 bytes; keep room for " (999)" and ".part". */
const NAME_BYTES = 225
/* A folder download is one task plus one child per file; the cap keeps a
   runaway recursive listing from turning into thousands of queue entries. */
const MAX_FOLDER_FILES = 2000

const DEFAULT_UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36'

/** Cut a UTF-8 string to at most `maxBytes` without splitting a character. */
function truncateBytes(value, maxBytes) {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  const buffer = Buffer.from(value, 'utf8')
  let end = Math.max(0, maxBytes)
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1
  return buffer.subarray(0, end).toString('utf8')
}

/** Filename-safe text from an arbitrary header/URL segment. */
function sanitizeFilename(value) {
  let name = typeof value === 'string' ? value : ''
  name = name.replace(/\\/g, '/').split('/').pop() || ''
  name = name.replace(/[\u0000-\u001f\u007f]/g, '')
  name = name.replace(/[<>:"*|?]/g, '_')
  name = name.trim().replace(/^\.+/, '').replace(/[. ]+$/, '')
  if (Buffer.byteLength(name, 'utf8') > NAME_BYTES) {
    const dot = name.lastIndexOf('.')
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : ''
    const base = truncateBytes(ext ? name.slice(0, -ext.length) : name, NAME_BYTES - Buffer.byteLength(ext, 'utf8'))
    name = (base || 'download') + ext
  }
  return name
}

function filenameFromUrl(url) {
  try {
    const parsed = new URL(url)
    const last = parsed.pathname.split('/').filter(Boolean).pop() || ''
    let decoded = last
    try { decoded = decodeURIComponent(last) } catch { /* keep raw */ }
    return sanitizeFilename(decoded)
  } catch {
    return ''
  }
}

function filenameFromDisposition(value) {
  if (typeof value !== 'string' || value.length === 0) return ''
  const star = /filename\*\s*=\s*([^;]+)/i.exec(value)
  if (star) {
    let raw = star[1].trim().replace(/^["']|["']$/g, '')
    const parts = raw.split("''")
    if (parts.length === 2) raw = parts[1]
    try { raw = decodeURIComponent(raw) } catch { /* keep raw */ }
    const clean = sanitizeFilename(raw)
    if (clean) return clean
  }
  const plain = /filename\s*=\s*("([^"]*)"|([^;]+))/i.exec(value)
  if (plain) {
    const raw = (plain[2] !== undefined ? plain[2] : plain[3] || '').trim()
    const clean = sanitizeFilename(raw)
    if (clean) return clean
  }
  return ''
}

function chooseChunkSize(total, connections) {
  if (!Number.isFinite(total) || total <= 0) return MIN_CHUNK
  const target = Math.ceil(total / Math.max(1, connections * 2))
  return Math.max(MIN_CHUNK, Math.min(MAX_CHUNK, target))
}

function buildChunks(total, connections) {
  const size = chooseChunkSize(total, connections)
  const chunks = []
  for (let start = 0; start < total; start += size) {
    const end = Math.min(total, start + size) - 1
    chunks.push({ start, end, done: false, written: 0 })
  }
  return chunks
}

function completedBytes(chunks) {
  if (!chunks) return 0
  let sum = 0
  for (const chunk of chunks) if (chunk.done) sum += chunk.end - chunk.start + 1
  return sum
}

function partialBytes(chunks) {
  if (!chunks) return 0
  let sum = 0
  for (const chunk of chunks) if (!chunk.done) sum += chunk.written || 0
  return sum
}

class RangeUnsupportedError extends Error {
  constructor() {
    super('服务器不支持分段下载')
    this.code = 'RANGE_UNSUPPORTED'
  }
}

function abortError() {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

function isAbort(error) {
  return !!error && (error.name === 'AbortError' || error.code === 'ABORT_ERR' || error.message === 'aborted')
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** A relative path a folder download may write inside its own directory. */
function isSafeRelative(relative) {
  if (typeof relative !== 'string' || !relative || relative.length > 1024) return false
  if (relative.startsWith('/') || /^[a-zA-Z]:/.test(relative) || /[\u0000-\u001f\u007f]/.test(relative)) return false
  return relative.split('/').every((part) => part && part !== '.' && part !== '..')
}

function numberedName(filename, index) {
  if (index === 0) return filename
  const ext = path.extname(filename)
  const base = ext ? filename.slice(0, -ext.length) : filename
  return `${base} (${index})${ext}`
}

export function platformDownloadDir() {
  const candidates = []
  if (process.platform === 'android' || (process.platform !== 'win32' && fs.existsSync('/storage/emulated/0'))) {
    candidates.push('/storage/emulated/0/Download')
  }
  if (process.platform === 'win32') {
    const profile = process.env.USERPROFILE || os.homedir()
    candidates.push(path.join(profile, 'Downloads'))
  }
  candidates.push(path.join(os.homedir(), 'Downloads'))
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate
    } catch { /* next */ }
  }
  return candidates[candidates.length - 1]
}

function normalizeConnections(value) {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number) || number < 1) return DEFAULT_CONNECTIONS
  return Math.min(MAX_CONNECTIONS, number)
}

function normalizeMaxTasks(value) {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number) || number < 1) return DEFAULT_MAX_TASKS
  return Math.min(16, number)
}

function normalizeTimeoutSeconds(value) {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number) || number < 1) return DEFAULT_TIMEOUT_SECONDS
  return Math.min(MAX_TIMEOUT_SECONDS, number)
}

/** `fixed` (a number of seconds typed by the user) or `auto` (from latency). */
export function normalizeTimeoutMode(value) {
  const text = String(value ?? '').trim().toLowerCase()
  return TIMEOUT_MODES.includes(text) ? text : 'fixed'
}

/**
 * The first timeout budget in auto mode: twice the latency the test packet
 * took, clamped so a 20 ms reply does not produce a 40 ms budget (which would
 * time out on any hiccup) and a dead-slow link still gets a real chance.
 */
export function autoTimeoutMs(latencyMs) {
  const latency = Number(latencyMs)
  if (!Number.isFinite(latency) || latency <= 0) return 0
  return Math.min(AUTO_TIMEOUT_MAX_MS, Math.max(AUTO_TIMEOUT_MIN_MS, Math.round(latency * AUTO_TIMEOUT_FACTOR)))
}

function normalizeTimeoutRetries(value) {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number) || number < 1) return DEFAULT_TIMEOUT_RETRIES
  return Math.min(MAX_TIMEOUT_RETRIES, number)
}


/**
 * Some networks poison raw.githubusercontent.com to 0.0.0.0, so a repository
 * file can never be fetched from the CDN even though github.com works. When
 * that happens the same bytes are available through api.github.com, which
 * also honours Range requests. The rewrite is one-shot per task and only
 * applies after a real connection failure.
 */
function rawFallbackUrl(url) {
  try {
    const parsed = new URL(url)
    if (!/^raw\.githubusercontent\.com$/i.test(parsed.hostname)) return ''
    const match = /^\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/.exec(parsed.pathname)
    if (!match) return ''
    const [, owner, repo, ref, rest] = match
    const encoded = rest.split('/').map(encodeURIComponent).join('/')
    return 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo) +
      '/contents/' + encoded + '?ref=' + encodeURIComponent(ref)
  } catch { return '' }
}

/** Headers that make the API return the file bytes instead of JSON metadata. */
const RAW_API_HEADERS = { accept: 'application/vnd.github.raw' }

/**
 * Unpack a repository tarball into `target`, dropping its top-level folder.
 * Bounded and abortable: one stalled `tar` must not freeze a download task.
 */
function extractArchive(file, target, { timeoutMs = 15 * 60 * 1000 } = {}) {
  return new Promise((resolve) => {
    let child
    let settled = false
    let stderr = ''
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    try {
      child = spawn('tar', ['-xzf', file, '-C', target, '--strip-components=1'], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      })
    } catch (error) {
      finish({ ok: false, detail: error instanceof Error ? error.message : String(error) })
      return
    }
    const kill = () => {
      if (process.platform !== 'win32' && child.pid > 0) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ }
      }
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      try { child.stderr.destroy() } catch { /* already closed */ }
    }
    const timer = setTimeout(() => {
      kill()
      finish({ ok: false, detail: 'source archive unpacking timed out' })
    }, timeoutMs)
    child.stderr.on('data', (chunk) => { stderr = (stderr + String(chunk)).slice(-800) })
    child.on('error', (error) => finish({ ok: false, detail: error instanceof Error ? error.message : String(error) }))
    child.on('close', (code) => finish(code === 0 ? { ok: true, detail: '' } : { ok: false, detail: stderr.slice(-500) || ('tar exited with ' + code) }))
  })
}
/**
 * Abort the request when no header/body byte arrives within `ms`. Outer aborts
 * (pause/cancel) still propagate; `isTimedOut()` tells the two apart.
 */
function makeWatchdog(ms, outerSignal) {
  const controller = new AbortController()
  let timedOut = false
  let timer = null
  const arm = () => {
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timedOut = true
      try { controller.abort() } catch { /* ignore */ }
    }, ms)
    if (typeof timer.unref === 'function') timer.unref()
  }
  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }
  const signal = outerSignal ? AbortSignal.any([outerSignal, controller.signal]) : controller.signal
  return { signal, arm, clear, isTimedOut: () => timedOut }
}

let idCounter = 0
function newTaskId() {
  idCounter += 1
  return `dl_${Date.now().toString(36)}_${idCounter.toString(36)}_${Math.random().toString(36).slice(2, 6)}`
}

/**
 * Send one test packet per link to the same file and judge the answers.
 *
 * A single probe packet is a coin toss: when the first ranged GET is the one
 * that gets lost, the run starts with a latency far below reality and a
 * watchdog far too tight, and every connection then trips it. So every one of
 * the `count` links gets its own one-byte request, fired at once, and
 *   - the baseline is the SLOWEST packet that came back, and
 *   - a packet still missing more than 5 s after that baseline is declared
 *     lost and abandoned.
 *
 * That both measures the honest round trip (worst of the answered links) and
 * tells the task how many links are actually usable to start with.
 *
 * @returns `{latencyMs, answered, lost, packets}` — never rejects.
 */
export async function probeLinks(url, options = {}) {
  const count = Math.max(1, Math.min(64, Math.floor(Number(options.count) || 1)))
  const headers = { 'user-agent': options.userAgent || DEFAULT_UA, accept: '*/*' }
  const lossWindowMs = Number.isFinite(options.lossWindowMs) && options.lossWindowMs >= 0 ? options.lossWindowMs : LOSS_WINDOW_MS
  const perRequestMs = Math.max(1000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_SECONDS * 1000)
  const outer = options.signal
  const started = Date.now()
  const packets = new Array(count).fill(null)
  const controllers = new Array(count).fill(null)
  const abandon = new Array(count).fill(null)
  const settledNotices = []
  let baselineMs = 0
  let pending = count
  let resolveAll = null
  const allDone = new Promise((resolve) => { resolveAll = resolve })

  const finish = (index, packet) => {
    if (packets[index]) return
    packets[index] = packet
    pending -= 1
    if (packet && packet.ok === true && packet.ms > baselineMs) baselineMs = packet.ms
    for (const notify of settledNotices) notify()
    if (pending === 0) resolveAll()
  }

  const ask = async (index) => {
    const controller = new AbortController()
    controllers[index] = controller
    const signal = outer ? AbortSignal.any([outer, controller.signal]) : controller.signal
    const startedAt = Date.now()
    try {
      const response = await fetch(url, {
        headers: { ...headers, range: `bytes=0-0` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(perRequestMs)]),
        redirect: 'follow',
      })
      const ms = Date.now() - startedAt
      try { await response.body?.cancel() } catch { /* only the round trip matters */ }
      finish(index, { ok: response.ok === true, ms, status: response.status, lost: controller.signal.aborted })
    } catch (error) {
      finish(index, { ok: false, ms: Date.now() - startedAt, status: 0, lost: controller.signal.aborted })
    }
  }

  /* The judge: anything still missing 5 s behind the slowest answer is lost. */
  const ticker = setInterval(() => {
    if (baselineMs <= 0) return
    const elapsed = Date.now() - started
    if (elapsed <= baselineMs + lossWindowMs) return
    for (let index = 0; index < count; index += 1) {
      if (packets[index]) continue
      try { controllers[index]?.abort() } catch { /* already gone */ }
      finish(index, { ok: false, ms: elapsed, status: 0, lost: true })
    }
  }, 100)

  const runners = []
  for (let index = 0; index < count; index += 1) runners.push(ask(index))
  await allDone.catch(() => {})
  clearInterval(ticker)
  /* A lost packet is abandoned, not awaited: a server that ignores the abort
     must not keep the download waiting for it. */
  void Promise.allSettled(runners)
  const answered = packets.filter((packet) => packet && packet.ok === true)
  /* The slowest answered packet is the honest one: a fast answer that arrives
     first is a best case, not the link. */
  const latencyMs = answered.reduce((slowest, packet) => Math.max(slowest, packet.ms || 0), 0)
  return {
    latencyMs,
    answered: answered.length,
    lost: packets.filter((packet) => packet && packet.lost === true).length,
    packets,
  }
}

/** Probe size / range support / filename without downloading the body. */
export async function probe(url, { signal, userAgent, timeoutMs, extraHeaders } = {}) {
  const info = { size: null, ranges: false, filename: '', contentType: '', finalUrl: url, latencyMs: 0, headMs: 0 }
  const headers = { 'user-agent': userAgent || DEFAULT_UA, accept: '*/*', ...(extraHeaders || {}) }
  const perRequest = () => {
    const timeout = AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_SECONDS * 1000))
    return signal ? AbortSignal.any([signal, timeout]) : timeout
  }
  const headStarted = Date.now()
  try {
    const response = await fetch(url, { method: 'HEAD', headers, signal: perRequest(), redirect: 'follow' })
    /* How long the test packet took to come back — the auto timeout is derived
       from this, so a slow link gets a generous budget and a fast one does not
       wait 20 s for a server that clearly answered in 200 ms. */
    info.headMs = Date.now() - headStarted
    info.latencyMs = info.headMs
    info.finalUrl = response.url || url
    if (response.ok) {
      const length = Number(response.headers.get('content-length'))
      if (Number.isFinite(length) && length > 0) info.size = length
      info.filename = filenameFromDisposition(response.headers.get('content-disposition')) || ''
      info.contentType = response.headers.get('content-type') || ''
      if (/bytes/i.test(response.headers.get('accept-ranges') || '')) info.ranges = true
    }
  } catch (error) {
    if (isAbort(error)) throw error
  }
  const rangeStarted = Date.now()
  try {
    const response = await fetch(url, {
      headers: { ...headers, range: 'bytes=0-0' },
      signal: perRequest(),
      redirect: 'follow',
    })
    const rangeMs = Date.now() - rangeStarted
    /* The first byte of the range test is the most honest latency we get:
       it includes a real GET, not just a HEAD. */
    if (!info.latencyMs || rangeMs > info.latencyMs) info.latencyMs = Math.max(rangeMs, info.headMs)
    info.finalUrl = response.url || url
    if (response.status === 206) {
      const match = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(response.headers.get('content-range') || '')
      if (match && match[3] !== '*') {
        info.size = Number(match[3])
        info.ranges = true
      } else {
        info.ranges = false
      }
      if (!info.filename) info.filename = filenameFromDisposition(response.headers.get('content-disposition')) || ''
      if (!info.contentType) info.contentType = response.headers.get('content-type') || ''
      try { await response.body?.cancel() } catch { /* ignore */ }
    } else {
      /* A HEAD that advertised Accept-Ranges is not proof: a 200 here means
         this server ignores Range, so the task must use one stream. */
      info.ranges = false
      if (!info.size) {
        const length = Number(response.headers.get('content-length'))
        if (Number.isFinite(length) && length > 0) info.size = length
      }
      if (!info.filename) info.filename = filenameFromDisposition(response.headers.get('content-disposition')) || ''
      try { await response.body?.cancel() } catch { /* ignore */ }
    }
  } catch (error) {
    if (isAbort(error)) throw error
  }
  if (!info.filename) info.filename = filenameFromUrl(info.finalUrl || url)
  if (!info.filename) info.filename = `download-${Date.now()}`
  return info
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(value))
  fs.renameSync(tmp, file)
}

export class DownloaderEngine {
  constructor(options = {}) {
    this.settings = {
      connections: normalizeConnections(options.connections),
      maxTasks: normalizeMaxTasks(options.maxTasks),
      timeoutSeconds: normalizeTimeoutSeconds(options.timeoutSeconds),
      timeoutRetries: normalizeTimeoutRetries(options.timeoutRetries),
      timeoutMode: normalizeTimeoutMode(options.timeoutMode),
      source: normalizeSource(options.source),
      takeover: normalizeToggle(options.takeover, true),
      proxyMode: normalizeProxyMode(options.proxyMode),
      proxy: normalizeProxy(options.proxy),
      trustCa: normalizeToggle(options.trustCa, true),
      /* Delete the downloaded package once the install succeeded. Off by
         default: keeping it makes a later reinstall/update free. */
      removeAfterInstall: normalizeToggle(options.removeAfterInstall, false),
      /* Rewrite the saved dependency from this cache's `file:` spec back to
         the remote address it was installed from, so a later update can still
         resolve it. On by default: a local spec silently disables updates. */
      fixSource: normalizeToggle(options.fixSource, true),
      dir: typeof options.dir === 'string' && options.dir.trim() ? options.dir.trim() : platformDownloadDir(),
      userAgent: options.userAgent || DEFAULT_UA,
    }
    this.tasks = new Map()
    this.active = 0
    this.logger = options.logger
    this.stateFile = options.stateFile || null
    this.settingsFile = options.settingsFile || null
    this.onSettingsChange = typeof options.onSettingsChange === 'function' ? options.onSettingsChange : null
    this._listeners = new Set()
    this._persistTimer = null
    this._disposed = false
    this._ticker = setInterval(() => this.tick(), TICK_MS)
    if (typeof this._ticker.unref === 'function') this._ticker.unref()
    this._loadSettings()
    this._loadState()
    this.applyTrust()
  }

  /**
   * Trust this device's certificate store (system + user-added CAs).
   *
   * A VPN that decrypts HTTPS signs sites with a CA the user installed; Android
   * accepts it, Node's bundled Mozilla roots do not, and every GitHub request
   * then fails with UNABLE_TO_VERIFY_LEAF_SIGNATURE. Called at boot and on every
   * settings change so the switch takes effect without a restart.
   */
  applyTrust() {
    return applySystemTrust({ enabled: this.settings.trustCa !== false, cacheDir: this.settingsFile ? path.dirname(this.settingsFile) : undefined })
  }

  /** Certificate-trust status for the settings page. */
  trustStatus() {
    return { enabled: this.settings.trustCa !== false, ...trustStatus() }
  }

  _loadSettings() {
    if (!this.settingsFile) return
    try {
      const saved = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'))
      if (saved && typeof saved === 'object') {
        this.settings.connections = normalizeConnections(saved.connections ?? this.settings.connections)
        this.settings.maxTasks = normalizeMaxTasks(saved.maxTasks ?? this.settings.maxTasks)
        this.settings.timeoutSeconds = normalizeTimeoutSeconds(saved.timeoutSeconds ?? this.settings.timeoutSeconds)
        this.settings.timeoutRetries = normalizeTimeoutRetries(saved.timeoutRetries ?? this.settings.timeoutRetries)
        this.settings.timeoutMode = normalizeTimeoutMode(saved.timeoutMode ?? this.settings.timeoutMode)
        this.settings.source = normalizeSource(saved.source ?? this.settings.source)
        this.settings.takeover = normalizeToggle(saved.takeover, this.settings.takeover)
        this.settings.proxyMode = normalizeProxyMode(saved.proxyMode)
        this.settings.proxy = normalizeProxy(saved.proxy)
        this.settings.trustCa = normalizeToggle(saved.trustCa, this.settings.trustCa)
        this.settings.removeAfterInstall = normalizeToggle(saved.removeAfterInstall, this.settings.removeAfterInstall)
        this.settings.fixSource = normalizeToggle(saved.fixSource, this.settings.fixSource)
        /* Old sourceAddress overrides are intentionally ignored: every install
           now uses its own real origin, never one address for unrelated bundles. */
        if (typeof saved.dir === 'string' && saved.dir.trim()) this.settings.dir = path.resolve(saved.dir.trim())
      }
    } catch { /* defaults */ }
  }

  /* ---------------------------------------------------------------- state */

  subscribe(listener) {
    this._listeners.add(listener)
    return () => this._listeners.delete(listener)
  }

  _emit() {
    for (const listener of this._listeners) {
      try { listener() } catch { /* ignore */ }
    }
  }

  _loadState() {
    if (!this.stateFile) return
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
      if (raw && Array.isArray(raw.tasks)) {
        for (const entry of raw.tasks) {
          if (!entry || typeof entry.url !== 'string' || typeof entry.id !== 'string') continue
          const status = entry.status
          const task = {
            id: entry.id,
            url: entry.url,
            dir: typeof entry.dir === 'string' && entry.dir ? entry.dir : '',
            filename: typeof entry.filename === 'string' ? entry.filename : '',
            connections: normalizeConnections(entry.connections),
            status: status === 'completed' ? 'completed' : status === 'paused' ? 'paused' : status === 'canceled' ? 'canceled' : 'failed',
            total: Number(entry.total) || 0,
            done: Number(entry.done) || 0,
            speed: 0,
            phase: '',
            _retry: null,
            _lastDataAt: 0,
            _autoWatchdogMs: 0,
            _latencyMs: 0,
            _lostLinks: 0,
            _usefulConnections: 0,
            error: status === 'completed' ? '' : (entry.error || (status === 'paused' ? '' : describeError(new DownloadError('INTERRUPTED'), 'zh'))),
            errorCode: status === 'completed' || status === 'paused' ? '' : (typeof entry.errorCode === 'string' && entry.errorCode ? entry.errorCode : (status === 'canceled' ? '' : 'INTERRUPTED')),
            errorParams: entry.errorParams && typeof entry.errorParams === 'object' ? entry.errorParams : {},
            errorDetail: typeof entry.errorDetail === 'string' ? entry.errorDetail : '',
            filePath: typeof entry.filePath === 'string' ? entry.filePath : '',
            partPath: '',
            createdAt: Number(entry.createdAt) || Date.now(),
            startedAt: Number(entry.startedAt) || 0,
            finishedAt: Number(entry.finishedAt) || 0,
            _chunks: null,
            _resumeTotal: 0,
            _info: null,
            _abort: null,
            _pause: false,
            _cancel: false,
            _singleAttempt: false,
            _reserved: false,
          }
          this.tasks.set(task.id, task)
        }
      }
    } catch { /* fresh state */ }
  }

  _persistSoon() {
    if (this._disposed || !this.stateFile || this._persistTimer !== null) return
    this._persistTimer = setTimeout(() => {
      this._persistTimer = null
      this._persist()
    }, 400)
    if (typeof this._persistTimer.unref === 'function') this._persistTimer.unref()
  }

  _persist() {
    if (this._disposed) return
    this._writeState()
  }

  _writeState() {
    if (!this.stateFile) return
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true })
      const tasks = [...this.tasks.values()].map((task) => ({
        id: task.id,
        url: task.url,
        dir: task.dir,
        filename: task.filename,
        connections: task.connections,
        status: task.status,
        total: task.total,
        done: task.done,
        error: task.error,
        errorCode: task.errorCode,
        errorParams: task.errorParams,
        errorDetail: task.errorDetail,
        filePath: task.filePath,
        createdAt: task.createdAt,
        startedAt: task.startedAt,
        finishedAt: task.finishedAt,
      }))
      writeJsonAtomic(this.stateFile, { version: 1, savedAt: Date.now(), tasks })
    } catch (error) {
      this.logger?.warn?.(`dsh-quick-downloader: 保存任务状态失败: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  view(task) {
    const total = task.total || 0
    const done = Math.min(task.done || 0, total || Number.MAX_SAFE_INTEGER)
    const speed = task.status === 'downloading' ? Math.round(task.speed || 0) : 0
    const percent = total > 0
      ? (task.status === 'completed' ? 100 : Math.min(99.9, Math.round((done / total) * 1000) / 10))
      : 0
    return {
      id: task.id,
      url: task.url,
      filename: task.filename,
      dir: task.dir || this.settings.dir,
      path: task.filePath,
      status: task.status,
      total,
      done,
      percent,
      speed,
      phase: task.phase || '',
      retry: task._retry || null,
      watchdogMs: task._autoWatchdogMs || 0,
      latencyMs: task._latencyMs || 0,
      lostLinks: task._lostLinks || 0,
      usefulConnections: task._usefulConnections || task.connections,
      eta: speed > 0 && total > 0 ? Math.max(0, Math.round((total - done) / speed)) : null,
      connections: task.connections,
      error: task.error,
      errorCode: task.errorCode,
      errorParams: task.errorParams,
      errorDetail: task.errorDetail,
      createdAt: task.createdAt,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      ...(task.folder ? { folder: this.viewFolder(task) } : {}),
    }
  }

  snapshot() {
    return {
      platform: process.platform,
      dir: this.settings.dir,
      connections: this.settings.connections,
      maxTasks: this.settings.maxTasks,
      timeoutSeconds: this.settings.timeoutSeconds,
      timeoutRetries: this.settings.timeoutRetries,
      timeoutMode: this.settings.timeoutMode,
      source: this.settings.source,
      takeover: this.settings.takeover,
      proxyMode: this.settings.proxyMode,
      proxy: this.settings.proxy,
      trustCa: this.settings.trustCa,
      removeAfterInstall: this.settings.removeAfterInstall,
      fixSource: this.settings.fixSource,
      active: this.active,
      tasks: [...this.tasks.values()]
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((task) => this.view(task)),
    }
  }

  /* -------------------------------------------------------------- settings */

  updateSettings(patch = {}) {
    const next = { ...this.settings }
    if (patch.connections !== undefined) next.connections = normalizeConnections(patch.connections)
    if (patch.maxTasks !== undefined) next.maxTasks = normalizeMaxTasks(patch.maxTasks)
    if (patch.timeoutSeconds !== undefined) next.timeoutSeconds = normalizeTimeoutSeconds(patch.timeoutSeconds)
    if (patch.timeoutRetries !== undefined) next.timeoutRetries = normalizeTimeoutRetries(patch.timeoutRetries)
    if (patch.timeoutMode !== undefined) next.timeoutMode = normalizeTimeoutMode(patch.timeoutMode)
    if (patch.source !== undefined) next.source = normalizeSource(patch.source)
    if (patch.takeover !== undefined) next.takeover = normalizeToggle(patch.takeover, next.takeover)
    if (patch.proxy !== undefined || patch.proxyMode !== undefined) {
      const raw = String(patch.proxy ?? next.proxy ?? '').trim()
      const mode = patch.proxyMode !== undefined ? normalizeProxyMode(patch.proxyMode) : next.proxyMode
      const parsed = normalizeProxy(raw)
      /* A non-empty address that cannot be parsed is a mistake worth naming,
         not something to swallow into an empty proxy. */
      if (mode === 'manual' && raw && !parsed) throw new DownloadError('PROXY_INVALID', { value: raw })
      next.proxy = parsed
      next.proxyMode = mode
    }
    if (patch.trustCa !== undefined) next.trustCa = normalizeToggle(patch.trustCa, next.trustCa)
    if (patch.removeAfterInstall !== undefined) next.removeAfterInstall = normalizeToggle(patch.removeAfterInstall, false)
    if (patch.fixSource !== undefined) next.fixSource = normalizeToggle(patch.fixSource, true)
    if (typeof patch.dir === 'string' && patch.dir.trim()) next.dir = path.resolve(patch.dir.trim())
    this.settings = next
    this._saveSettings()
    this.applyTrust()
    this._pump()
    this._emit()
    return this.settings
  }

  _saveSettings() {
    if (this.settingsFile) {
      try {
        fs.mkdirSync(path.dirname(this.settingsFile), { recursive: true })
        writeJsonAtomic(this.settingsFile, this.settings)
      } catch { /* ignore */ }
    }
    try { this.onSettingsChange?.(this.settings) } catch { /* ignore */ }
  }

  /* ----------------------------------------------------------------- tasks */

  add(request = {}) {
    const url = typeof request.url === 'string' ? request.url.trim() : ''
    if (!/^https?:\/\//i.test(url)) throw new DownloadError('BAD_URL')
    const dirInput = typeof request.dir === 'string' ? request.dir.trim() : ''
    const dir = dirInput ? path.resolve(dirInput) : path.resolve(this.settings.dir)
    const filename = typeof request.filename === 'string' ? sanitizeFilename(request.filename) : ''
    const task = {
      id: newTaskId(),
      url,
      dir,
      filename,
      connections: normalizeConnections(request.connections ?? this.settings.connections),
      status: 'queued',
      total: 0,
      done: 0,
      speed: 0,
      phase: '',
      _retry: null,
      _lastDataAt: 0,
      _autoWatchdogMs: 0,
      _latencyMs: 0,
      _lostLinks: 0,
      _usefulConnections: 0,
      error: '',
      errorCode: '',
      errorParams: {},
      errorDetail: '',
      filePath: '',
      partPath: '',
      createdAt: Date.now(),
      startedAt: 0,
      finishedAt: 0,
      _chunks: null,
      _resumeTotal: 0,
      _info: null,
      _abort: null,
      _pause: false,
      _cancel: false,
      _singleAttempt: false,
      _reserved: false,
    }
    this.tasks.set(task.id, task)
    this._persistSoon()
    this._emit()
    this._pump()
    return this.view(task)
  }

  /**
   * Queue a whole folder: one task per file, keeping the folder structure.
   *
   * A folder task owns no bytes itself, so it is not counted against maxTasks;
   * its file children are and are paced by the normal queue. Browser downloads
   * disagree on how to name a downloaded folder, so the root name is fixed
   * here instead of guessed from the URL.
   */
  addFolder(request = {}) {
    const url = typeof request.url === 'string' ? request.url.trim() : ''
    if (!/^https?:\/\//i.test(url)) throw new DownloadError('BAD_URL')
    const files = Array.isArray(request.files) ? request.files : []
    const archiveUrl = typeof request.archiveUrl === 'string' && /^https?:\/\//i.test(request.archiveUrl) ? request.archiveUrl : ''
    /* Either a file list, or one archive that already carries the whole tree. */
    if (!files.length && !archiveUrl) throw new DownloadError('SELECTION_INVALID')
    if (files.length > MAX_FOLDER_FILES) throw new DownloadError('RESOLVE_LIMIT', { limit: MAX_FOLDER_FILES })
    const parent = typeof request.dir === 'string' && request.dir.trim() ? path.resolve(request.dir.trim()) : path.resolve(this.settings.dir)
    const folder = sanitizeFilename(request.name || filenameFromUrl(url) || 'folder') || 'folder'
    const children = []
    for (const file of files) {
      const target = typeof file?.url === 'string' ? file.url.trim() : ''
      if (!/^https?:\/\//i.test(target)) throw new DownloadError('SELECTION_INVALID')
      const relative = typeof file.path === 'string' && file.path ? file.path : ''
      if (relative && !isSafeRelative(relative)) throw new DownloadError('INVALID_NAME')
      children.push({
        url: target,
        path: relative || sanitizeFilename(file.name || '') || filenameFromUrl(target) || 'download',
        size: Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : 0,
      })
    }
    const task = {
      id: newTaskId(),
      url,
      dir: parent,
      filename: folder,
      connections: normalizeConnections(request.connections ?? this.settings.connections),
      status: 'queued',
      total: children.length,
      done: 0,
      speed: 0,
      phase: 'expanding',
      folder: {
        name: folder,
        root: '',
        children,
        archiveUrl,
        scanned: Number.isSafeInteger(request.scanned) ? request.scanned : children.length,
        truncated: request.truncated === true,
      },
      error: '',
      errorCode: '',
      errorParams: {},
      errorDetail: '',
      filePath: '',
      partPath: '',
      createdAt: Date.now(),
      startedAt: 0,
      finishedAt: 0,
      _retry: null,
      _lastDataAt: 0,
      _autoWatchdogMs: 0,
      _latencyMs: 0,
      _lostLinks: 0,
      _usefulConnections: 0,
      _chunks: null,
      _resumeTotal: 0,
      _info: null,
      _abort: null,
      _pause: false,
      _cancel: false,
      _singleAttempt: false,
      _reserved: false,
      _ids: [],
    }
    this.tasks.set(task.id, task)
    this._persistSoon()
    this._emit()
    this._pump()
    return this.view(task)
  }

  /**
   * The files a folder task owns. Each id is the real child task id once that
   * child has been created; before expansion it is empty, which the sync code
   * reads as "still queued". Never invent ids here: a fresh id would never
   * match a task in the map and every child would look permanently pending.
   */
  folderChildren(task) {
    if (!task.folder) return []
    if (!Array.isArray(task._ids) || task._ids.length !== task.folder.children.length) {
      task._ids = new Array(task.folder.children.length).fill('')
    }
    return task.folder.children.map((child, index) => ({ ...child, id: task._ids[index] || '' }))
  }

  viewFolder(task) {
    const children = this.folderChildren(task).map((child) => {
      const live = this.tasks.get(child.id)
      return {
        id: child.id,
        path: child.path,
        size: child.size,
        status: live ? live.status : 'queued',
        done: live ? live.done : 0,
        total: live ? live.total : 0,
        speed: live && live.status === 'downloading' ? Math.round(live.speed || 0) : 0,
        error: live ? live.error : '',
        errorCode: live ? live.errorCode : '',
      }
    })
    const done = children.filter((child) => child.status === 'completed').length
    const failed = children.filter((child) => child.status === 'failed').length
    const total = children.length
    return {
      name: task.folder.name,
      root: task.folder.root,
      archiveUrl: task.folder.archiveUrl,
      total,
      done,
      failed,
      scanned: task.folder.scanned,
      truncated: task.folder.truncated,
      percent: total ? Math.min(100, Math.round((done / total) * 1000) / 10) : 0,
      children: children.slice(0, 400),
    }
  }

  _syncFolder(task) {
    if (!task.folder || task.status === 'canceled') return
    const children = this.folderChildren(task)
    let done = 0
    let failed = 0
    let downloading = false
    let speed = 0
    let firstFailure = null
    for (const child of children) {
      const live = this.tasks.get(child.id)
      const status = live ? live.status : 'queued'
      if (status === 'completed') done += 1
      else if (status === 'failed') { failed += 1; firstFailure = firstFailure || live }
      else if (status === 'canceled') {
        /* A child cancelled on its own stays as a failure of the folder: the
           user asked for the whole folder, so it did not finish. */
        failed += 1
        firstFailure = firstFailure || live
      }
      if (status === 'downloading') { downloading = true; speed += Math.round(live.speed || 0) }
    }
    task.done = done
    task.total = children.length
    /* An archive folder owns exactly one child (the tarball) and finishes in
       _unpackArchive, never by counting children. */
    if (task.folder.archiveUrl) return
    if (done === children.length) {
      task.status = 'completed'
      task.phase = ''
      task.speed = 0
      task.finishedAt = Date.now()
    } else if (done + failed === children.length && !children.some((child) => {
      const live = this.tasks.get(child.id)
      return !live || ['queued', 'downloading', 'paused'].includes(live.status)
    })) {
      task.status = 'failed'
      task.phase = ''
      task.speed = 0
      task.finishedAt = Date.now()
      const coded = firstFailure || {}
      task.errorCode = coded.errorCode || 'UNKNOWN'
      task.errorParams = coded.errorParams || {}
      task.errorDetail = coded.errorDetail || ''
      task.error = coded.error || describeError(new DownloadError(task.errorCode, task.errorParams), 'zh')
    } else {
      task.status = downloading ? 'downloading' : 'queued'
      task.phase = ''
      task.speed = speed
    }
  }

  async _expandFolder(task) {
    const folder = task.folder
    task.status = 'downloading'
    task.phase = 'expanding'
    this._emit()
    const name = await this._freeFolderName(task.dir, folder.name)
    folder.name = name
    task.filename = name
    folder.root = path.join(task.dir, name)
    await fsp.mkdir(folder.root, { recursive: true })
    const children = this.folderChildren(task)
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index]
      if (task._cancel) return
      const resolved = path.resolve(folder.root, child.path)
      if (!resolved.startsWith(folder.root + path.sep)) throw new DownloadError('INVALID_NAME')
      await fsp.mkdir(path.dirname(resolved), { recursive: true })
      const view = this.add({
        url: child.url,
        dir: path.dirname(resolved),
        filename: path.basename(resolved),
        connections: task.connections,
      })
      const live = this.tasks.get(view.id)
      if (live) live._folderParent = task.id
      /* Record the REAL child id: pause/cancel/status all look tasks up by it. */
      task._ids[index] = view.id
    }
    this._syncFolder(task)
    this._persistSoon()
  }


  /**
   * Download a whole repository as one archive, then unpack it on disk.
   *
   * This is the no-quota route: codeload answers one request with the whole
   * tree, so it works when every per-file CDN or API call is throttled. The
   * archive's own top-level folder name is replaced by the requested one.
   */
  async _expandArchive(task) {
    const folder = task.folder
    task.status = 'downloading'
    task.phase = 'expanding'
    task.speed = 0
    this._emit()
    const name = await this._freeFolderName(task.dir, folder.name)
    folder.name = name
    task.filename = name
    const work = path.join(task.dir, '.' + name + '.archive-' + task.id)
    await fsp.mkdir(work, { recursive: true })
    try {
      const file = path.join(work, 'download.tgz')
      const view = this.add({ url: folder.archiveUrl, dir: work, filename: 'download.tgz', connections: task.connections })
      const child = this.tasks.get(view.id)
      if (child) child._folderParent = task.id
      task._archiveChild = view.id
      this._archiveWait = this._archiveWait || new Map()
      this._archiveWait.set(task.id, { work, file })
      this._syncFolder(task)
    } catch (error) {
      task.status = 'failed'
      task.phase = ''
      const coded = errorFromUnknown(error)
      task.errorCode = coded.code
      task.errorParams = coded.params
      task.errorDetail = coded.detail
      task.error = describeError(coded, 'zh')
      task.finishedAt = Date.now()
      await fsp.rm(work, { recursive: true, force: true }).catch(() => {})
    }
  }
  async _freeFolderName(dir, base) {
    for (let index = 0; index < 999; index += 1) {
      const candidate = index ? numberedName(base, index) : base
      const target = path.join(dir, candidate)
      try {
        const entries = await fsp.readdir(target)
        /* An empty leftover directory is reusable. */
        if (!entries.length) return candidate
      } catch (error) {
        if (error && error.code === 'ENOENT') return candidate
        if (error && error.code === 'ENOTDIR') continue
        return candidate
      }
    }
    return base + '-' + Date.now().toString(36)
  }

  _cancelFolder(task) {
    for (const child of this.folderChildren(task)) {
      const live = this.tasks.get(child.id)
      if (!live) continue
      if (live.status === 'queued' || live.status === 'paused') {
        live.status = 'canceled'
        void this._removePart(live)
      } else if (live.status === 'downloading') {
        live._cancel = true
        try { live._abort?.abort() } catch { /* ignore */ }
      }
    }
    task.status = 'canceled'
    task.phase = ''
    task.speed = 0
  }

  _resumeFolder(task) {
    for (const child of this.folderChildren(task)) {
      const live = this.tasks.get(child.id)
      if (!live || !['paused', 'canceled', 'failed'].includes(live.status)) continue
      live.status = 'queued'
      live.error = ''
      live.errorCode = ''
      live.errorParams = {}
      live.errorDetail = ''
      live._pause = false
      live._cancel = false
    }
    task.status = 'queued'
    task.phase = ''
    task.speed = 0
    task.finishedAt = 0
    this._persistSoon()
    this._emit()
    this._pump()
  }

  _pauseFolder(task) {
    for (const child of this.folderChildren(task)) {
      const live = this.tasks.get(child.id)
      if (!live) continue
      if (live.status === 'queued') { live.status = 'paused'; live._pause = false }
      else if (live.status === 'downloading') { live._pause = true; try { live._abort?.abort() } catch { /* ignore */ } }
    }
    task.status = 'paused'
    task.phase = ''
    task.speed = 0
    this._persistSoon()
    this._emit()
  }

  _pump() {
    if (this._disposed) return
    /* A folder task is a container, not a transfer: expanding it does not
       consume a download slot, and its children are paced by the loop below. */
    for (const task of [...this.tasks.values()]) {
      if (!task.folder || task.status !== 'queued' || task._expanded || task._expanding) continue
      task._expanding = true
      task._expanded = true
      const expander = task.folder.archiveUrl ? this._expandArchive.bind(this) : this._expandFolder.bind(this)
      void expander(task).catch((error) => {
        task.status = 'failed'
        task.phase = ''
        const coded = errorFromUnknown(error)
        task.errorCode = coded.code
        task.errorParams = coded.params
        task.errorDetail = coded.detail
        task.error = describeError(coded, 'zh')
        task.finishedAt = Date.now()
        this.logger?.warn?.(`dsh-quick-downloader: ${task.url} 展开失败: ${coded.code}`)
      }).finally(() => {
        task._expanding = false
        this._persistSoon()
        this._emit()
        this._pump()
      })
    }
    while (this.active < this.settings.maxTasks) {
      const next = [...this.tasks.values()].find((task) => task.status === 'queued' && !task.folder)
      if (!next) break
      this.active += 1
      void this._run(next).finally(() => {
        this.active -= 1
        this._syncOwner(next)
        this._persistSoon()
        this._emit()
        this._pump()
      })
    }
  }

  /** A child task settled: tell the folder that owns it. */
  _syncOwner(task) {
    if (!task._folderParent) return
    const owner = this.tasks.get(task._folderParent)
    if (!owner || !owner.folder) return
    if (owner._archiveChild === task.id) { void this._unpackArchive(owner, task); return }
    this._syncFolder(owner)
  }

  /** One archive arrived: unpack it into the folder and finish the task. */
  async _unpackArchive(owner, child) {
    const state = this._archiveWait && this._archiveWait.get(owner.id)
    const work = state ? state.work : ''
    try {
      if (!state || child.status !== 'completed') {
        throw new DownloadError(child.errorCode || 'PLUGIN_INSTALL_FAILED', child.errorParams || {}, child.errorDetail || 'archive download failed')
      }
      const target = path.join(owner.dir, owner.folder.name)
      await fsp.mkdir(target, { recursive: true })
      /* The archive has one top-level directory named after the repository;
         strip it so the requested folder name is what the user sees. */
      const result = await extractArchive(state.file, target)
      if (!result.ok) throw new DownloadError('ARCHIVE_FAILED', {}, result.detail)
      owner.folder.root = target
      owner.folder.total = 1
      owner.done = 1
      owner.status = 'completed'
      owner.phase = ''
      owner.speed = 0
      owner.finishedAt = Date.now()
    } catch (error) {
      owner.status = 'failed'
      owner.phase = ''
      owner.speed = 0
      owner.finishedAt = Date.now()
      const coded = errorFromUnknown(error)
      owner.errorCode = coded.code
      owner.errorParams = coded.params
      owner.errorDetail = coded.detail
      owner.error = describeError(coded, 'zh')
    } finally {
      if (work) await fsp.rm(work, { recursive: true, force: true }).catch(() => {})
      if (this._archiveWait) this._archiveWait.delete(owner.id)
      this._persistSoon()
      this._emit()
      this._pump()
    }
  }

  pause(id) {
    const task = this._find(id)
    if (task.folder) { this._pauseFolder(task); return this.view(task) }
    if (task.status === 'queued') {
      task.status = 'paused'
      task._pause = false
    } else if (task.status === 'downloading') {
      task._pause = true
      try { task._abort?.abort() } catch { /* ignore */ }
    } else {
      throw new DownloadError('TASK_STATE')
    }
    this._persistSoon()
    this._emit()
    return this.view(task)
  }

  resume(id) {
    const task = this._find(id)
    if (task.folder) { this._resumeFolder(task); return this.view(task) }
    if (!['paused', 'failed'].includes(task.status)) throw new DownloadError('TASK_STATE')
    task.status = 'queued'
    task.error = ''
    task.errorCode = ''
    task.errorParams = {}
    task.errorDetail = ''
    task._pause = false
    task._cancel = false
    this._persistSoon()
    this._emit()
    this._pump()
    return this.view(task)
  }

  cancel(id) {
    const task = this._find(id)
    if (task.folder) { this._cancelFolder(task); this._persistSoon(); this._emit(); return this.view(task) }
    if (task.status === 'queued' || task.status === 'paused') {
      task.status = 'canceled'
      void this._removePart(task)
    } else if (task.status === 'downloading') {
      task._cancel = true
      try { task._abort?.abort() } catch { /* ignore */ }
    } else {
      throw new DownloadError('TASK_STATE')
    }
    this._persistSoon()
    this._emit()
    return this.view(task)
  }

  retry(id) {
    const task = this._find(id)
    if (task.folder) {
      if (!['failed', 'canceled'].includes(task.status)) throw new DownloadError('TASK_STATE')
      this._resumeFolder(task)
      return this.view(task)
    }
    if (task.status !== 'failed' && task.status !== 'canceled') throw new DownloadError('TASK_STATE')
    task.status = 'queued'
    task.error = ''
    task.errorCode = ''
    task.errorParams = {}
    task.errorDetail = ''
    task.done = 0
    task.total = 0
    task.finishedAt = 0
    task._chunks = null
    task._resumeTotal = 0
    task._info = null
    task._pause = false
    task._cancel = false
    task._singleAttempt = false
    task._lostLinks = 0
    task._usefulConnections = 0
    task._autoWatchdogMs = 0
    task._latencyMs = 0
    this._persistSoon()
    this._emit()
    this._pump()
    return this.view(task)
  }

  /** Resolve once a task reaches a terminal state (completed/failed/canceled). */
  waitFor(id, { timeoutMs = 0, signal } = {}) {
    return new Promise((resolve, reject) => {
      const read = () => {
        const task = this.tasks.get(id)
        if (!task) return { missing: true }
        return { task: this.view(task) }
      }
      const first = read()
      if (first.missing) return reject(new DownloadError('TASK_NOT_FOUND'))
      if (['completed', 'failed', 'canceled'].includes(first.task.status)) return resolve(first.task)
      let timer = null
      let unsubscribe = null
      const finish = (fn, value) => {
        if (timer !== null) clearTimeout(timer)
        try { unsubscribe?.() } catch { /* ignore */ }
        try { signal?.removeEventListener?.('abort', onAbort) } catch { /* ignore */ }
        fn(value)
      }
      const check = () => {
        const current = read()
        if (current.missing) return finish(reject, new DownloadError('TASK_NOT_FOUND'))
        if (['completed', 'failed', 'canceled'].includes(current.task.status)) finish(resolve, current.task)
      }
      const onAbort = () => finish(reject, abortError())
      unsubscribe = this.subscribe(check)
      if (timeoutMs > 0) {
        timer = setTimeout(() => finish(reject, new DownloadError('TIMEOUT')), timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
      }
      if (signal) {
        if (signal.aborted) return finish(reject, abortError())
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  /**
   * Forget one task. `deleteFile` also removes what it already downloaded:
   * both the `.part` scratch file and the finished file, so "delete the task"
   * can mean "and free the space" in one confirmed step.
   */
  remove(id, options = {}) {
    const task = this._find(id)
    if (task.status === 'downloading') throw new DownloadError('TASK_RUNNING')
    this.tasks.delete(id)
    void this._removePart(task)
    if (options.deleteFile) void this._removeFile(task)
    this._persistSoon()
    this._emit()
    return { ok: true }
  }

  /** Remove a finished download from disk (never the folder, only our file). */
  async _removeFile(task) {
    const target = task.filePath
    if (!target) return
    try { await fsp.unlink(target) } catch { /* already gone, or never written */ }
  }

  /**
   * Drop a task and start the same download again with the same options.
   * Used by the delete dialog's "download again": the user wants a clean
   * retry, not a resume of a broken file.
   */
  redownload(id) {
    const task = this._find(id)
    if (task.status === 'downloading') throw new DownloadError('TASK_RUNNING')
    const request = {
      url: task.url,
      dir: task.dir,
      filename: task.filename,
      connections: task.connections,
    }
    this.tasks.delete(id)
    void this._removePart(task)
    void this._removeFile(task)
    const fresh = this.add(request)
    this._persistSoon()
    this._emit()
    return fresh
  }

  clearFinished() {
    for (const task of [...this.tasks.values()]) {
      if (['completed', 'canceled', 'failed'].includes(task.status)) {
        this.tasks.delete(task.id)
        void this._removePart(task)
      }
    }
    this._persistSoon()
    this._emit()
    return { ok: true }
  }

  _find(id) {
    const task = this.tasks.get(id)
    if (!task) throw new DownloadError('TASK_NOT_FOUND')
    return task
  }

  async _removePart(task) {
    const part = task.partPath || (task.filePath ? `${task.filePath}.part` : '')
    if (!part) return
    try { await fsp.unlink(part) } catch { /* ignore */ }
    task._reserved = false
  }

  /* ------------------------------------------------------------ download */

  async _reserve(task) {
    const dir = task.dir || path.resolve(this.settings.dir)
    await fsp.mkdir(dir, { recursive: true })
    const filename = task.filename || 'download'
    for (let index = 0; index < 1000; index += 1) {
      const candidate = path.join(dir, numberedName(filename, index))
      try {
        const handle = await fsp.open(`${candidate}.part`, 'wx')
        task.filePath = candidate
        task.partPath = `${candidate}.part`
        task._reserved = true
        return handle
      } catch (error) {
        if (error && error.code === 'EEXIST') continue
        throw error
      }
    }
    throw new DownloadError('FILE_NAME')
  }

  async _finalize(task) {
    const source = task.partPath
    const dir = path.dirname(task.filePath)
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      try {
        await fsp.link(source, task.filePath)
        await fsp.unlink(source)
        task._reserved = false
        return
      } catch (error) {
        const code = error && error.code
        if (code === 'EEXIST') {
          task.filePath = await this._nextFreeName(dir, task.filename)
          continue
        }
        if (code === 'EPERM' || code === 'EACCES' || code === 'EMLINK' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'EXDEV' || code === 'EINVAL' || code === 'ENOSYS') {
          /* Some Android FUSE mounts reject hard links; rename is same-device
             here, but it overwrites, so pick a name that is still free. */
          try {
            await fsp.access(task.filePath)
            task.filePath = await this._nextFreeName(dir, task.filename)
          } catch { /* target free */ }
          await fsp.rename(source, task.filePath)
          task._reserved = false
          return
        }
        throw error
      }
    }
    throw new DownloadError('FILE_NAME')
  }

  async _nextFreeName(dir, filename) {
    for (let index = 1; index < 1000; index += 1) {
      const candidate = path.join(dir, numberedName(filename || 'download', index))
      try {
        await fsp.access(candidate)
      } catch {
        return candidate
      }
    }
    return path.join(dir, `${filename}-${Date.now()}`)
  }

  async _run(task) {
    const controller = new AbortController()
    task._abort = controller
    task._pause = false
    task._cancel = false
    task._singleAttempt = false
    task.status = 'downloading'
    task.phase = 'connecting'
    task._lastTick = Date.now()
    task._lastDone = task.done
    task._retry = null
    task.startedAt = task.startedAt || Date.now()
    this._emit()
    let handle = null
    try {
      let info
      if (task._info) info = task._info
      else {
        try {
          info = await probe(task.url, {
            signal: controller.signal,
            userAgent: this.settings.userAgent,
            timeoutMs: this.settings.timeoutSeconds * 1000,
          })
          /* An unreachable CDN host (DNS poisoned to 0.0.0.0) looks exactly
             like a file with no size; only a repository raw URL has a real
             second route, so switch to it before queueing the transfer. */
          if (!info.size && !info.ranges) {
            const fallback = rawFallbackUrl(task.url)
            if (fallback) {
              const retry = await probe(fallback, {
                signal: controller.signal,
                userAgent: this.settings.userAgent,
                timeoutMs: this.settings.timeoutSeconds * 1000,
                extraHeaders: RAW_API_HEADERS,
              })
              if (retry.size || retry.ranges) {
                task.url = fallback
                task._rawFallback = true
                /* The API returns file bytes only for this Accept value; without
                   it the same URL answers with JSON metadata instead. */
                task._extraHeaders = RAW_API_HEADERS
                info = retry
              }
            }
          }
        } catch (error) {
          const fallback = rawFallbackUrl(task.url)
          if (!fallback) throw error
          info = await probe(fallback, {
            signal: controller.signal,
            userAgent: this.settings.userAgent,
            timeoutMs: this.settings.timeoutSeconds * 1000,
            extraHeaders: RAW_API_HEADERS,
          })
          task.url = fallback
          task._rawFallback = true
          task._extraHeaders = RAW_API_HEADERS
        }
        task._info = info
      }
      task.total = info.size || 0
      /* Auto mode: the test packet we just sent told us the round-trip time,
         so the first watchdog budget is twice that instead of a guessed
         constant. Fixed mode keeps the number the user typed. */
      if (this.settings.timeoutMode === 'auto') {
        /* One probe packet is a coin toss. Give every connection its own
           packet, take the slowest answer as the link's real round trip, and
           treat a packet that is still missing five seconds behind it as
           lost — both the budget and the number of usable connections come
           out of that one measurement. */
        if (info.ranges && task.connections > 1) {
          const battle = await probeLinks(task.url, {
            count: task.connections,
            userAgent: this.settings.userAgent,
            timeoutMs: Math.max(1000, this.settings.timeoutSeconds * 1000),
            signal: controller.signal,
          })
          task._lostLinks = battle.lost
          task._usefulConnections = Math.max(1, battle.answered || task.connections)
          task._latencyMs = battle.answered > 0 ? battle.latencyMs : (info.latencyMs || 0)
        } else {
          task._latencyMs = info.latencyMs || 0
        }
        task._autoWatchdogMs = autoTimeoutMs(task._latencyMs) || Math.max(1000, this.settings.timeoutSeconds * 1000)
      }
      if (!task.filename) task.filename = info.filename || filenameFromUrl(task.url) || `download-${Date.now()}`

      if (task._reserved) {
        try {
          handle = await fsp.open(task.partPath, 'r+')
        } catch {
          task._reserved = false
          task._chunks = null
          task._resumeTotal = 0
          task.done = 0
        }
      }
      if (handle === null && !task._reserved && task.filePath) {
        const leftover = `${task.filePath}.part`
        try {
          await fsp.access(leftover)
          task.partPath = leftover
          task._reserved = true
          handle = await fsp.open(leftover, 'r+')
        } catch { /* no usable leftover */ }
      }
      if (handle === null) {
        handle = await this._reserve(task)
        task._chunks = null
        task._resumeTotal = 0
        task.done = 0
      }
      if (task.total > 0) await handle.truncate(task.total)

      const multi = task.total > 0 && info.ranges
      if (multi) {
        let chunks = task._chunks
        if (!chunks || task._resumeTotal !== task.total) {
          chunks = buildChunks(task.total, this._connectionBudget(task))
          task._chunks = chunks
          task._resumeTotal = task.total
          task.done = 0
        } else {
          task.done = completedBytes(chunks) + partialBytes(chunks)
        }
        try {
          await this._downloadChunks(task, handle, chunks, controller.signal)
        } catch (error) {
          if (error && error.code === 'RANGE_UNSUPPORTED' && !task._singleAttempt) {
            task._singleAttempt = true
            task._chunks = null
            task._resumeTotal = 0
            task.done = 0
            await handle.truncate(0)
            await this._downloadStream(task, handle, controller.signal)
          } else {
            throw error
          }
        }
      } else {
        task._chunks = null
        task._resumeTotal = 0
        await handle.truncate(0)
        task.done = 0
        await this._downloadStream(task, handle, controller.signal)
      }

      await handle.close()
      handle = null
      if (controller.signal.aborted) throw abortError()
      if (task._cancel) throw abortError()
      await this._finalize(task)
      task.status = 'completed'
      task.total = task.total || task.done
      task.done = task.total
      task.finishedAt = Date.now()
      task.speed = 0
      task.phase = ''
      task._retry = null
      task._chunks = null
      task._info = null
      task._resumeTotal = 0
    } catch (error) {
      try { if (handle) await handle.close() } catch { /* ignore */ }
      handle = null
      task.speed = 0
      if (task._cancel) {
        task.status = 'canceled'
        task.error = ''
        task.errorCode = ''
        task.errorParams = {}
        task.errorDetail = ''
        await this._removePart(task)
      } else if (task._pause || isAbort(error)) {
        task.status = 'paused'
        task.phase = ''
        task._retry = null
        task.done = completedBytes(task._chunks) + partialBytes(task._chunks)
      } else {
        task.status = 'failed'
        task.phase = ''
        task._retry = null
        const coded = errorFromUnknown(error)
        task.errorCode = coded.code
        task.errorParams = coded.params
        task.errorDetail = coded.detail
        task.error = describeError(coded, 'zh')
        task.done = task._chunks ? completedBytes(task._chunks) + partialBytes(task._chunks) : 0
        if (this.logger?.warn) this.logger.warn(`dsh-quick-downloader: ${task.url} 失败: ${task.errorCode} ${task.error}`)
      }
    } finally {
      task._abort = null
      this._emit()
    }
  }

  /**
   * The watchdog budget for one attempt.
   *
   * `auto` starts from twice the measured latency and doubles after every
   * consecutive timeout — a slow server that keeps answering is not declared
   * unstable just because the user's fixed 20 s was too tight for it.
   * `fixed` honours the number in the settings.
   */
  _watchdogMs(task, timeoutCount) {
    if (this.settings.timeoutMode !== 'auto') return Math.max(1000, this.settings.timeoutSeconds * 1000)
    const base = task._autoWatchdogMs || Math.max(1000, this.settings.timeoutSeconds * 1000)
    return Math.min(AUTO_TIMEOUT_MAX_MS, Math.round(base * AUTO_TIMEOUT_GROWTH ** timeoutCount))
  }

  /** Auto mode always allows this many timeouts; fixed mode uses the setting. */
  _timeoutRetries() {
    return this.settings.timeoutMode === 'auto' ? AUTO_TIMEOUT_RETRIES : this.settings.timeoutRetries
  }

  async _downloadStream(task, handle, signal) {
    const headers = { 'user-agent': this.settings.userAgent, accept: '*/*', ...task._extraHeaders }
    const timeoutRetries = this._timeoutRetries()
    let timeoutCount = 0
    let errorCount = 0
    let lastError = null
    for (let attempt = 0; ; attempt += 1) {
      if (signal.aborted) throw abortError()
      const dog = makeWatchdog(this._watchdogMs(task, timeoutCount), signal)
      let position = 0
      try {
        dog.arm()
        const response = await fetch(task.url, { headers, signal: dog.signal, redirect: 'follow' })
        if (!response.ok) throw httpError(response.status)
        dog.arm()
        task._retry = null
        /* The retry succeeded: from here on this is a normal download, not a
           reconnect, so the badge must stop saying "retrying". */
        task.phase = 'downloading'
        await handle.truncate(0)
        task.done = 0
        for await (const piece of response.body) {
          if (signal.aborted) throw abortError()
          if (!piece || piece.length === 0) {
            dog.arm()
            continue
          }
          dog.arm()
          await handle.write(piece, 0, piece.length, position)
          position += piece.length
          task.done = position
          task.phase = 'downloading'
          task._lastDataAt = Date.now()
          task._retry = null
        }
        dog.clear()
        if (task.total > 0 && position !== task.total) {
          throw new DownloadError('SIZE_MISMATCH', { expected: task.total, got: position })
        }
        task.done = position
        if (task.total === 0) task.total = position
        return
      } catch (error) {
        dog.clear()
        if (isAbort(error) && !dog.isTimedOut()) throw error
        if (dog.isTimedOut()) {
          timeoutCount += 1
          lastError = new DownloadError('TIMEOUT')
          if (timeoutCount >= timeoutRetries) throw new DownloadError('LINK_UNSTABLE')
          task.phase = 'retrying'
          task._retry = { kind: 'timeout', attempt: timeoutCount, max: timeoutRetries, nextMs: this._watchdogMs(task, timeoutCount) }
        } else {
          errorCount += 1
          lastError = error
          if (errorCount >= MAX_RETRIES) throw errorFromUnknown(error)
        }
        try { await sleep(400 * Math.min(attempt + 1, 5), signal) } catch (aborted) { throw aborted }
        try { await handle.truncate(0) } catch { /* ignore */ }
        task.done = 0
        if (attempt > 100) throw errorFromUnknown(lastError || new Error('stream failed'))
      }
    }
  }

  /** Connections worth opening: what the test packets proved reachable. */
  _connectionBudget(task) {
    const useful = Number(task._usefulConnections)
    if (!Number.isFinite(useful) || useful < 1) return task.connections
    return Math.min(task.connections, useful)
  }

  async _downloadChunks(task, handle, chunks, signal) {
    const queue = chunks.filter((chunk) => !chunk.done)
    const workerCount = Math.max(1, Math.min(this._connectionBudget(task), queue.length))
    const group = new AbortController()
    const combined = AbortSignal.any([signal, group.signal])
    let cursor = 0
    const takeNext = () => {
      while (cursor < queue.length) {
        const chunk = queue[cursor]
        cursor += 1
        if (!chunk.done) return chunk
      }
      return null
    }
    const worker = async () => {
      for (;;) {
        if (combined.aborted) throw abortError()
        const chunk = takeNext()
        if (!chunk) return
        await this._downloadChunk(task, chunk, handle, combined)
      }
    }
    const workers = []
    for (let index = 0; index < workerCount; index += 1) workers.push(worker())
    try {
      await Promise.all(workers)
    } catch (error) {
      group.abort()
      /* Let the other workers unwind before the caller closes the handle. */
      await Promise.allSettled(workers)
      throw error
    }
  }

  async _downloadChunk(task, chunk, handle, signal) {
    const expected = chunk.end - chunk.start + 1
    const timeoutRetries = this._timeoutRetries()
    let timeoutCount = 0
    let errorCount = 0
    let lastError = null
    for (let attempt = 0; ; attempt += 1) {
      if (signal.aborted) throw abortError()
      const start = chunk.start + (chunk.written || 0)
      if (start > chunk.end) {
        chunk.done = true
        return
      }
      const dog = makeWatchdog(this._watchdogMs(task, timeoutCount), signal)
      try {
        dog.arm()
        const response = await fetch(task.url, {
          headers: {
            'user-agent': this.settings.userAgent,
            accept: '*/*',
            ...task._extraHeaders,
            range: `bytes=${start}-${chunk.end}`,
          },
          signal: dog.signal,
          redirect: 'follow',
        })
        if (response.status === 200) {
          try { await response.body?.cancel() } catch { /* ignore */ }
          throw new RangeUnsupportedError()
        }
        if (response.status !== 206) {
          try { await response.body?.cancel() } catch { /* ignore */ }
          throw httpError(response.status)
        }
        const contentRange = response.headers.get('content-range') || ''
        const match = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(contentRange)
        if (!match || Number(match[1]) !== start || Number(match[2]) !== chunk.end) {
          try { await response.body?.cancel() } catch { /* ignore */ }
          throw new DownloadError('RANGE_MISMATCH', { expected: `${start}-${chunk.end}`, got: contentRange || '-' })
        }
        if (match[3] !== '*' && Number(match[3]) !== task.total) {
          try { await response.body?.cancel() } catch { /* ignore */ }
          throw new DownloadError('RANGE_MISMATCH', { expected: task.total, got: match[3] })
        }
        task._retry = null
        /* Reconnected: clear the "retrying" badge as soon as this chunk is back. */
        task.phase = 'downloading'
        dog.arm()
        let position = start
        for await (const piece of response.body) {
          if (signal.aborted) throw abortError()
          if (!piece || piece.length === 0) {
            dog.arm()
            continue
          }
          dog.arm()
          const free = chunk.end + 1 - position
          const slice = piece.length > free ? piece.subarray(0, free) : piece
          await handle.write(slice, 0, slice.length, position)
          position += slice.length
          chunk.written += slice.length
          task.done += slice.length
          task.phase = 'downloading'
          task._lastDataAt = Date.now()
          task._retry = null
          if (position > chunk.end) break
        }
        dog.clear()
        if (position !== chunk.end + 1) throw new DownloadError('SIZE_MISMATCH', { expected, got: position - chunk.start })
        chunk.done = true
        return
      } catch (error) {
        dog.clear()
        if (isAbort(error) && !dog.isTimedOut()) throw error
        if (error && error.code === 'RANGE_UNSUPPORTED') { chunk.written = 0; throw error }
        if (dog.isTimedOut()) {
          timeoutCount += 1
          lastError = new DownloadError('TIMEOUT')
          if (timeoutCount >= timeoutRetries) throw new DownloadError('LINK_UNSTABLE')
          task.phase = 'retrying'
          task._retry = { kind: 'timeout', attempt: timeoutCount, max: timeoutRetries, nextMs: this._watchdogMs(task, timeoutCount) }
        } else {
          errorCount += 1
          lastError = error
          if (errorCount >= MAX_RETRIES) throw errorFromUnknown(error)
        }
        try { await sleep(400 * Math.min(attempt + 1, 5), signal) } catch (aborted) { throw aborted }
        if (attempt > 100) throw errorFromUnknown(lastError || new Error('chunk failed'))
      }
    }
  }

  /* ----------------------------------------------------------------- tick */

  tick() {
    if (this._disposed) return
    const now = Date.now()
    for (const task of this.tasks.values()) {
      if (task.status !== 'downloading') {
        task.speed = 0
        continue
      }
      /* Several workers share one badge: while ANY of them is receiving, the
         task is downloading, not reconnecting. Without this a single stalled
         chunk kept the whole task reading "retrying" forever. */
      if (task.phase === 'retrying' && task._lastDataAt && now - task._lastDataAt < 2500) {
        task.phase = 'downloading'
        task._retry = null
      }
      if (!task._lastTick) {
        task._lastTick = now
        task._lastDone = task.done
        continue
      }
      const last = task._lastTick
      const dt = (now - last) / 1000
      if (dt >= 0.25) {
        const delta = Math.max(0, task.done - (task._lastDone || 0))
        const instant = delta / dt
        task.speed = task.speed > 0 ? task.speed * 0.55 + instant * 0.45 : instant
        task._lastTick = now
        task._lastDone = task.done
      }
    }
  }

  dispose() {
    if (this._disposed) return
    this._disposed = true
    clearInterval(this._ticker)
    if (this._persistTimer !== null) {
      clearTimeout(this._persistTimer)
      this._persistTimer = null
    }
    for (const task of this.tasks.values()) {
      if (task.status === 'downloading') {
        task._pause = true
        task.status = 'failed'
        task.errorCode = 'INTERRUPTED'
        task.errorParams = {}
        task.errorDetail = ''
        task.error = describeError(new DownloadError('INTERRUPTED'), 'zh')
        task.done = task._chunks ? completedBytes(task._chunks) : 0
        task.speed = 0
        try { task._abort?.abort() } catch { /* ignore */ }
      }
    }
    this._writeState()
    this._listeners.clear()
  }
}

/** List sub-directories of a path for the directory chooser. */
/**
 * Every filesystem root the picker may jump to.
 *
 * On POSIX there is exactly one ('/'), so the picker stays a plain tree walk.
 * On Windows the drive letters are separate trees: `dirname('C:\\') === 'C:\\'`,
 * so a parent-only walk can never leave the drive it started on. Listing the
 * mounted drives lets the picker offer them as jump targets — the same set the
 * system folder dialog shows.
 * @returns Absolute root paths, drive order first on Windows.
 */
export function filesystemRoots() {
  if (process.platform !== 'win32') return [path.parse(process.cwd()).root || '/']
  const roots = []
  for (let code = 65; code <= 90; code += 1) {
    const drive = `${String.fromCharCode(code)}:\\`
    try {
      if (fs.statSync(drive).isDirectory()) roots.push(drive)
    } catch { /* drive not mounted */ }
  }
  return roots.length > 0 ? roots : [path.parse(process.cwd()).root]
}

export async function browseDirectories(target) {
  const directory = path.resolve(target || platformDownloadDir())
  const entries = await fsp.readdir(directory, { withFileTypes: true })
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ name: entry.name, path: path.join(directory, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  const parent = path.dirname(directory)
  return {
    path: directory,
    parent: parent === directory ? null : parent,
    roots: filesystemRoots(),
    dirs,
    writable: await (async () => {
      try { await fsp.access(directory, fs.constants.W_OK); return true } catch { return false }
    })(),
  }
}

export async function makeDirectory(target, name) {
  const clean = sanitizeFilename(name)
  if (!clean) throw new DownloadError('INVALID_NAME')
  const created = path.join(path.resolve(target), clean)
  await fsp.mkdir(created, { recursive: false })
  return created
}

/** Verify an arbitrary directory is usable as a download destination. */
export async function ensureWritableDir(target) {
  const directory = path.resolve(target)
  await fsp.mkdir(directory, { recursive: true })
  await fsp.access(directory, fs.constants.W_OK)
  return directory
}

export function checksumOfFileSync(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}