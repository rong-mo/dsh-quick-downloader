/**
 * dsh-quick-downloader — takeover of the Harness' own plugin downloads.
 *
 * When the settings page toggle is on, every `pluginManager.installBundle`
 * call (the add-plugin dialog, the marketplace, the `plugin_manager` tool, an
 * update's install step) is intercepted here:
 *
 *   registry tarball / .tgz link
 *     → downloaded through the multi-connection engine, verified, then handed
 *       to the original installer as a local `file:` spec;
 *   Git repositories and local paths
 *     → the original installer runs untouched (it already has GitHub
 *       connectivity checks and proper `prepare` handling).
 *
 * Any failure on the accelerated path is logged and the original call runs
 * with its original spec, so a takeover can never make an install impossible.
 * Toggling the setting off turns the wrapper into a pass-through.
 */
import { randomUUID } from 'node:crypto'
import { types as utilTypes } from 'node:util'
import { parsePluginSpec, prepareInstall, toCodedError } from './installer.js'
import { describeError } from './errors.js'

/* The plugin manager is created by other plugins during boot, so the takeover
   keeps knocking: a strict window (fast retries for two minutes) and then a
   slow background retry forever, so a late start still gets taken over. */
const PATCH_RETRY_MS = 1000
const PATCH_FAST_ATTEMPTS = 120
const PATCH_SLOW_RETRY_MS = 15000
const CORDIS_ORIGINAL = Symbol.for('cordis.original')

/**
 * `ctx.get()` hands out a per-context traceable Proxy, and assigning a method
 * through it only writes a temporary shadow object. The real service target
 * sits behind the proxy's `cordis.original` symbol; patching that one is what
 * every reader (the dialog, the tools, `updateBundle`) actually calls.
 */
function realService(value) {
  if (!value || typeof value !== 'object') return value
  try {
    const original = value[CORDIS_ORIGINAL]
    return original && typeof original === 'object' ? original : value
  } catch {
    return value
  }
}

export class InstallTakeover {
  constructor(options = {}) {
    this.ctx = options.ctx
    this.engine = options.engine || null
    this.installer = options.installer || null
    this.logger = options.logger
    this.manager = null
    this.real = null
    this.original = null
    this.patched = false
    this.managerFound = false
    this.lastError = ''
    this.diagnostic = null
    this.accelerated = 0
    this.fallbacks = 0
    this.lastFallback = null
    /** Newest-first record of what the takeover did, for the settings page. */
    this.events = []
    this._timer = null
    this._attempts = 0
    this._disposed = false
  }

  enabled() {
    return !!(this.engine && this.engine.settings && this.engine.settings.takeover)
  }

  status() {
    return {
      enabled: this.enabled(),
      patched: this.patched,
      managerFound: this.managerFound,
      lastError: this.lastError,
      diagnostic: this.diagnostic,
      accelerated: this.accelerated,
      fallbacks: this.fallbacks,
      lastFallback: this.lastFallback,
      events: this.events.slice(0, 10),
    }
  }

  start() {
    this._tryPatch()
    if (!this.patched && !this._disposed) this._schedule()
  }

  stop() {
    this._disposed = true
    this._clearTimer()
    if (this.patched && this.real) {
      try {
        if (this.real.installBundle === this.patchedFunction) {
          if (this.hadOwnInstall) this.real.installBundle = this.original
          else delete this.real.installBundle
        }
      } catch { /* the manager may already be gone */ }
    }
    this.patched = false
    this.patchedFunction = null
    this.manager = null
    this.real = null
    this.original = null
  }

  _schedule() {
    if (this._disposed || this.patched) return
    this._clearTimer()
    const delay = this._attempts < PATCH_FAST_ATTEMPTS ? PATCH_RETRY_MS : PATCH_SLOW_RETRY_MS
    if (this._attempts === PATCH_FAST_ATTEMPTS) {
      this.logger?.warn?.('dsh-quick-downloader: pluginManager still not found; download takeover keeps retrying in the background')
    }
    this._timer = setTimeout(() => {
      this._timer = null
      this._tryPatch()
      if (!this.patched && !this._disposed) this._schedule()
    }, delay)
    if (typeof this._timer.unref === 'function') this._timer.unref()
  }

  _clearTimer() {
    if (this._timer) {
      clearTimeout(this._timer)
      this._timer = null
    }
  }

  /**
   * Try to wrap the manager right now. Safe to call from a request handler:
   * it is the cheap way to catch a manager that appeared after boot.
   */
  ensurePatched() {
    if (this._disposed || this.patched) return this.patched
    this._tryPatch()
    return this.patched
  }

  _tryPatch() {
    if (this._disposed || this.patched) {
      this._clearTimer()
      return
    }
    this._attempts += 1
    let manager = null
    try { manager = this.installer ? this.installer.manager() : null } catch (error) { manager = null; this.lastError = `manager lookup: ${error instanceof Error ? error.message : String(error)}` }
    this.managerFound = !!manager
    if (!manager) {
      if (!this._timer) this._schedule()
      return
    }
    const real = realService(manager)
    if (real !== manager && real.installBundle === undefined) return
    const original = real.installBundle
    if (typeof original !== 'function') return
    this.manager = manager
    this.real = real
    this.original = original
    this.hadOwnInstall = Object.hasOwn(real, 'installBundle')
    this.managerFound = true
    const takeover = this
    const patched = function patchedInstallBundle(spec, options) {
      return takeover._install(original, manager, spec, options)
    }
    try {
      real.installBundle = patched
      this.patched = real.installBundle === patched
      this.patchedFunction = this.patched ? patched : null
      if (!this.patched) this.lastError = 'installBundle could not be replaced on the service instance'
      this.diagnostic = {
        isProxy: utilTypes.isProxy ? utilTypes.isProxy(manager) : null,
        patchedReal: this.patched,
        ctor: real.constructor ? real.constructor.name : '',
      }
    } catch (error) {
      this.patched = false
      this.lastError = error instanceof Error ? error.message : String(error)
      this.logger?.warn?.(`dsh-quick-downloader: could not wrap pluginManager.installBundle: ${this.lastError}`)
    }
    if (this.patched) {
      this._clearTimer()
      this.logger?.info?.('dsh-quick-downloader: plugin download takeover is active')
    } else {
      this._clearTimer()
      this._schedule()
    }
  }

  _install(original, manager, spec, options) {
    if (!this.enabled()) return original.call(manager, spec, options)
    let parsed
    try {
      parsed = parsePluginSpec(spec)
    } catch {
      /* Let the original installer explain a spec it understands better. */
      return original.call(manager, spec, options)
    }
    if (parsed.kind !== 'registry' && parsed.kind !== 'tarball') {
      const requestId = options && options.requestId
      this._record(manager, {
        spec: parsed.spec,
        kind: parsed.kind,
        name: parsed.name || parsed.repo || '',
        status: 'passthrough',
        requestId,
      })
      /* Say so in the install details instead of staying silent: a Git or
         local address keeps the original installer, which is a decision, not
         a failure. */
      this._log(
        manager,
        requestId,
        parsed.kind === 'git'
          ? `高速下载器：${parsed.spec} 是 Git 仓库地址，交给原版流程克隆安装（想用高速通道请到设置页「安装插件」里填同一地址）。`
          : `高速下载器：${parsed.spec} 是本机路径，直接交给原版安装流程。`,
      )
      return original.call(manager, spec, options)
    }
    return this._accelerated(original, manager, parsed, options)
  }

  /** Remember one intercepted install so the settings page can show it. */
  _record(manager, entry) {
    const row = {
      at: Date.now(),
      spec: entry.spec || '',
      kind: entry.kind || '',
      name: entry.name || '',
      version: entry.version || '',
      status: entry.status || 'accelerated',
      code: entry.code || '',
      message: entry.message || '',
      requestId: entry.requestId || '',
      source: entry.source || '',
    }
    this.events.unshift(row)
    if (this.events.length > 30) this.events.length = 30
    const context = this._owner(manager)
    try { context && context.emit && context.emit('dsh-quick-downloader/takeover', row) } catch { /* best effort */ }
    return row
  }

  _owner(manager) {
    return (manager && manager.ownerContext) || this.ctx
  }

  _emitState(manager, requestId, phase, attempt) {
    if (requestId === undefined) return
    try {
      ;(this._owner(manager)).emit('plugin-manager/install-state', {
        requestId,
        phase,
        ...(attempt === undefined ? {} : { attempt }),
      })
    } catch { /* progress is best effort */ }
  }

  _log(manager, requestId, text) {
    if (requestId === undefined) return
    try {
      let cwd = process.cwd()
      try {
        const profile = manager && manager.profile
        if (profile && typeof profile.dir === 'string' && profile.dir) cwd = profile.dir
      } catch { /* keep process.cwd */ }
      ;(this._owner(manager)).emit('plugin-manager/install-log', {
        requestId,
        jobId: randomUUID(),
        argv: ['dsh-quick-downloader'],
        cwd,
        stream: 'stdout',
        text: `${text}\n`,
      })
    } catch { /* logs are best effort */ }
  }

  async _accelerated(original, manager, parsed, options) {
    const requestId = options && options.requestId
    const settings = (this.engine && this.engine.settings) || {}
    /* Acknowledge the install so the dialog leaves "starting" and its cancel
       window opens — but without an `attempt`: the registry list belongs to
       the original installer, and inventing one would show a wrong "2 of 1". */
    this._emitState(manager, requestId, 'installing')
    this._log(manager, requestId, `高速下载器：开始接管 ${parsed.spec}（多线程下载后本地安装）…`)
    /* Stream coarse progress into the same log the dialog shows, so a long
       download never looks frozen. */
    let lastStep = ''
    const report = (text) => {
      if (!text || text === lastStep) return
      lastStep = text
      this._log(manager, requestId, `高速下载器：${text}`)
    }
    try {
      const prepared = await prepareInstall({
        spec: parsed,
        engine: this.engine,
        cacheDir: this.installer ? this.installer.cacheDir : undefined,
        source: settings.source,
        official: this.installer ? this.installer.official : undefined,
        mirror: this.installer ? this.installer.mirror : undefined,
        fetchImpl: this.installer ? this.installer.fetchImpl : undefined,
        runProcessImpl: this.installer ? this.installer.runProcessImpl : undefined,
        connections: settings.connections,
        proxyMode: settings.proxyMode,
        proxy: settings.proxy,
        onProgress: (event) => {
          if (!event || typeof event !== 'object') return
          if (event.phase === 'checking') report('正在检查插件信息…')
          else if (event.phase === 'downloading') {
            if (event.text === 'clone') report('git 直连不通或较慢，正在克隆仓库…')
            else if (event.text === 'archive') report('正在改用 GitHub 压缩包下载…')
            else if (event.text === 'pack') report('正在打包成安装文件…')
            else if (event.view && event.view.total > 0) {
              const percent = Math.floor((event.view.percent || 0) / 20) * 20
              const speed = event.view.speed > 0 ? `，${(event.view.speed / 1048576).toFixed(1)} MiB/s` : ''
              report(`下载中 ${percent}%${speed}`)
            }
          } else if (event.phase === 'verifying') report('正在校验安装包…')
        },
      })
      const installOptions = { ...(options || {}) }
      if (prepared.registry && installOptions.registry === undefined) installOptions.registry = prepared.registry
      this._log(
        manager,
        requestId,
        `高速下载器：已下载 ${prepared.name || parsed.spec}${prepared.version ? `@${prepared.version}` : ''}，开始本地安装`,
      )
      this.accelerated += 1
      this._record(manager, {
        spec: parsed.spec,
        kind: prepared.kind || parsed.kind,
        name: prepared.name || '',
        version: prepared.version || '',
        status: 'accelerated',
        source: prepared.via === 'archive' ? 'archive' : (prepared.registry || prepared.host || ''),
        requestId,
      })
      return await original.call(manager, prepared.installSpec, installOptions)
    } catch (error) {
      const coded = toCodedError(error)
      this.fallbacks += 1
      this.lastFallback = {
        spec: parsed.spec,
        code: coded.code,
        message: describeError(coded, 'zh'),
        detail: coded.detail || '',
        at: Date.now(),
      }
      this.logger?.warn?.(
        `dsh-quick-downloader: takeover fast path failed for ${parsed.spec} (${coded.code}); using the original installer`,
      )
      this._log(manager, requestId, `高速下载器：高速路径失败（${describeError(coded, 'zh')}），改用原版安装流程…`)
      this._record(manager, {
        spec: parsed.spec,
        kind: parsed.kind,
        name: parsed.name || parsed.repo || '',
        status: 'fallback',
        code: coded.code,
        message: describeError(coded, 'zh'),
        requestId,
      })
      return original.call(manager, parsed.spec, options)
    }
  }
}
