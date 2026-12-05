/**
 * dsh-quick-downloader — Host half.
 *
 * Owns one DownloaderEngine (multi-connection HTTP(S) downloads) and one
 * PluginInstaller (registry tarball through the engine, then local install,
 * with the normal pnpm install as fallback). It exposes them through:
 *   - the Web GUI route `/dsh-quick-downloader/api` used by the settings page,
 *   - the `download_file` agent tool,
 *   - the `install_plugin` agent tool.
 *
 * Both callers share the same engine methods, so the page and the model see
 * identical queue entries, progress and failures.
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { DownloaderEngine, DEFAULT_CONNECTIONS, DEFAULT_MAX_TASKS, platformDownloadDir, browseDirectories, makeDirectory, ensureWritableDir } from './engine.js'
import { DownloadError, errorPayload, describeError, errorFromUnknown } from './errors.js'
import { PluginInstaller, DEFAULT_REGISTRY, DEFAULT_MIRROR } from './installer.js'
import { InstallTakeover } from './takeover.js'
import { registryLabel } from './source.js'
import { resetProxyCache } from './network.js'
import { DownloadSelection } from './selection.js'
import { resolveForPicker } from './resolver.js'
import { createResolutionFetch } from './resolution-fetch.js'

export const inject = ['webServer']
/* `directoryPicker` is deliberately absent: a host composition without a
   picker backend must still load this plugin. The Host half reports which
   interaction (native OS chooser or in-app browse) is composed so the settings
   page can offer the matching affordance instead of a button that always fails. */

const NS = 'dsh-quick-downloader'
const LEGACY_NS = 'dsh-downloader'
const ROUTE = `/${NS}/api`
const INSTALL_WAIT_MS = 5 * 60 * 1000

function dshHome() {
  if (process.env.DSH_HOME) return process.env.DSH_HOME
  return path.join(os.homedir(), '.dsh')
}

/** Keep the downloads/settings from the previous plugin name, once. */
function storageDir() {
  const base = path.join(dshHome(), 'storages')
  const current = path.join(base, NS)
  const legacy = path.join(base, LEGACY_NS)
  try {
    if (!fs.existsSync(current) && fs.existsSync(legacy)) fs.renameSync(legacy, current)
  } catch { /* a fresh directory is fine */ }
  return current
}

function writeJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function writeFailure(res, error, status = 400) {
  const coded = error instanceof DownloadError ? error : errorFromUnknown(error)
  const payload = errorPayload(coded)
  writeJson(res, status, { ok: false, ...payload, message: describeError(coded, 'zh') })
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 1024 * 1024) {
        reject(new DownloadError('BAD_ACTION', { action: 'body-too-large' }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(new DownloadError('BAD_ACTION', { action: 'invalid-json' }, error instanceof Error ? error.message : String(error)))
      }
    })
    req.on('error', reject)
  })
}

/** Host/Origin fence + authenticated browser session, when the service exists. */
function gate(ctx, handler) {
  return (req, res) => {
    let connection
    try { connection = ctx.get('connection') } catch { connection = undefined }
    if (connection && typeof connection.requestRejection === 'function') {
      let rejection
      try { rejection = connection.requestRejection(req) } catch { rejection = 403 }
      if (rejection !== undefined) {
        res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
        return
      }
      handler(req, res)
      return
    }
    // No connection service (non-web profile): only loopback hosts may call.
    const host = String(req.headers.host || '')
    const hostname = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
    if (!['127.0.0.1', 'localhost', '::1'].includes(hostname)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('forbidden')
      return
    }
    handler(req, res)
  }
}

/**
 * Which directory-picking interaction this Host composition serves.
 *
 * The picker seam is a discriminated capability, not one method set: a `native`
 * backend opens one OS chooser on the host display, while `browse` serves the
 * listing primitives an in-app browser needs. These two are mutually exclusive —
 * calling `pick` on a browse backend is refused, not approximated — so the
 * settings page has to know which one it has before offering a button.
 * @returns the composed kind, or null when no picker is mounted at all.
 */
function directoryPickerCapability(ctx) {
  let service
  try { service = ctx.get('directoryPicker') } catch { service = undefined }
  if (!service || typeof service.capability !== 'function') return null
  try {
    const capability = service.capability()
    return capability && typeof capability.kind === 'string' ? { kind: capability.kind } : null
  } catch {
    return null
  }
}

/**
 * Open the host's own directory chooser, when the composed backend is a native one.
 *
 * Returning null rather than throwing on every unavailable path is deliberate:
 * the caller (`pickDirectory` route) turns null into a typed failure the settings
 * page already knows how to render, so a missing backend never surfaces as a
 * stack trace in the browser console.
 * @param ctx - Host context carrying the composed picker.
 * @returns the chosen absolute path, or null when cancelled or unavailable.
 */
async function pickDirectory(ctx) {
  let service
  try { service = ctx.get('directoryPicker') } catch { service = undefined }
  if (!service || typeof service.capability !== 'function') {
    throw new DownloadError('PICKER_UNAVAILABLE', { mode: 'none' })
  }
  const capability = service.capability()
  if (!capability || capability.kind !== 'native' || typeof capability.pick !== 'function') {
    throw new DownloadError('PICKER_UNAVAILABLE', { mode: capability ? capability.kind : 'none' })
  }
  try {
    const picked = await capability.pick(new AbortController().signal)
    return typeof picked === 'string' && picked ? picked : null
  } catch (error) {
    /* An abort here can only be ours, and a closed chooser is a cancellation
       rather than a broken environment, so it keeps the "cancelled" outcome. */
    if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) return null
    throw error instanceof DownloadError ? error : errorFromUnknown(error)
  }
}

function platformDirectories(currentDefault) {
  const list = []
  const push = (value) => {
    if (typeof value !== 'string' || !value) return
    if (!list.some((row) => row.path === value)) list.push({ path: value, label: path.basename(value) || value })
  }
  push(currentDefault)
  push(platformDownloadDir())
  if (fs.existsSync('/storage/emulated/0')) push('/storage/emulated/0')
  if (fs.existsSync('/storage/emulated/0/Download')) push('/storage/emulated/0/Download')
  const workspace = process.env.DSH_WORKSPACE
  if (workspace) push(workspace)
  push(os.homedir())
  return list
}

function describeForTool(error) {
  const coded = error instanceof DownloadError ? error : errorFromUnknown(error)
  return {
    code: coded.code,
    zh: describeError(coded, 'zh'),
    en: describeError(coded, 'en'),
    detail: coded.detail,
  }
}

/**
 * Flatten one engine task view into the tool-visible progress fields.
 *
 * The settings page reads `snapshot()` directly, but a tool result has to be a
 * flat object. Every download_file return path goes through here so a model
 * never receives a bare id while the download is actually running — that gap
 * is what let a caller mistake a preallocated .part file for a finished one.
 */
function progressFields(task) {
  const view = {
    ok: task.status !== 'failed' && task.status !== 'canceled',
    id: task.id,
    status: task.status,
    filename: task.filename,
    path: task.path,
    total: task.total || 0,
    done: task.done || 0,
    percent: typeof task.percent === 'number' ? task.percent : 0,
    speed: task.speed || 0,
    connections: task.connections || 0,
    phase: task.phase || '',
  }
  if (typeof task.eta === 'number' && task.eta > 0) view.eta = task.eta
  return view
}

/**
 * Arrange for this session to be woken after an engine restart.
 *
 * Restarting the engine kills the very process that is running the agent, so a
 * tool call that needs a restart (or may outlive one) has no way to report back:
 * the call simply never returns. The Host Schedule service is the one place that
 * survives that gap — it writes the task to $DSH_HOME/storages/schedule.json
 * before the restart and delivers it to this session once a new engine is up.
 *
 * Timing is deliberately relative (`after`), not a wall-clock point: it is
 * measured from creation, so it stays correct no matter when the restart
 * actually happens. Writing an absolute DTSTART instead means guessing how long
 * the restart takes, which is what forced a manual fix in an earlier attempt.
 *
 * Returns the schedule id, or null when the service is unavailable (the caller
 * then says so instead of silently losing the wake-up).
 */
async function scheduleResume(ctx, sessionId, { title, prompt, afterSeconds = 25 }) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null
  const schedule = ctx.get('schedule')
  if (schedule === undefined || typeof schedule.create !== 'function') return null
  try {
    const task = await schedule.create({
      title: String(title).slice(0, 120),
      prompt,
      timing: { kind: 'after', after_seconds: afterSeconds },
      target: { kind: 'session', sessionId },
    })
    return task?.id ?? null
  } catch {
    return null
  }
}

/** One line describing a download task, used by the status tool renderer. */
function describeTaskLine(task) {
  const size = task.total > 0 ? `${(task.total / 1048576).toFixed(1)} MiB` : '大小未知'
  const pct = typeof task.percent === 'number' ? `${task.percent}%` : '0%'
  const speed = task.speed > 0 ? ` · ${(task.speed / 1048576).toFixed(1)} MiB/s` : ''
  const eta = typeof task.eta === 'number' && task.eta > 0 ? ` · 剩余 ${task.eta}s` : ''
  const phase = task.phase && task.status === 'downloading' ? ` · ${task.phase}` : ''
  const prefix = task.status === 'completed' ? '✅' : task.status === 'failed' ? '❌' : task.status === 'canceled' ? '⛔' : task.status === 'paused' ? '⏸️' : '⏬'
  const name = task.filename || task.url || task.id
  if (task.status === 'failed' || task.status === 'canceled') {
    return `${prefix} ${name} · ${task.status}${task.errorCode ? ` · ${task.errorCode}` : ''}`
  }
  return `${prefix} ${name}（${size} · ${pct}${speed}${eta}${phase}）`
}

/** One line describing an install job. */
function describeJobLine(job) {
  const prefix = job.phase === 'done' ? '✅' : job.phase === 'failed' ? '❌' : '⏳'
  const name = job.name ? `${job.name}${job.version ? '@' + job.version : ''}` : job.spec
  const pct = job.progress && job.progress.percent ? ` · ${job.progress.percent}%` : ''
  const text = job.progressText ? ` · ${job.progressText}` : ''
  return `${prefix} ${name} · ${job.phase}${pct}${text}`
}

export function apply(ctx, config = {}) {
  const dataDir = storageDir()
  fs.mkdirSync(dataDir, { recursive: true })
  const settingsFile = path.join(dataDir, 'settings.json')
  const stateFile = path.join(dataDir, 'tasks.json')

  const engine = new DownloaderEngine({
    dir: typeof config.downloadDir === 'string' && config.downloadDir ? config.downloadDir : undefined,
    connections: config.defaultConnections ?? DEFAULT_CONNECTIONS,
    maxTasks: config.maxTasks ?? DEFAULT_MAX_TASKS,
    timeoutSeconds: config.timeoutSeconds,
    timeoutRetries: config.timeoutRetries,
    timeoutMode: config.timeoutMode,
    source: config.source,
    takeover: config.takeover,
    /* These three were missing here, so the first boot ignored the cordis
       config and only a later settings save applied them. */
    proxyMode: config.proxyMode,
    proxy: config.proxy,
    trustCa: config.trustCa,
    removeAfterInstall: config.removeAfterInstall,
    fixSource: config.fixSource,
    settingsFile,
    stateFile,
    logger: ctx.logger,
  })
  ctx.effect(() => () => engine.dispose(), `${NS}: engine lifetime`)

  const selection = new DownloadSelection({
    engine,
    fetchImpl: createResolutionFetch(() => engine.settings),
    /* One resolver for both modes: expand=true turns a folder/repository into
       a single downloadable row instead of a browsing list. */
    resolveImpl: resolveForPicker,
  })
  ctx.effect(() => () => selection.dispose(), `${NS}: address discovery lifetime`)

  const officialRegistry = typeof config.registry === 'string' && config.registry ? config.registry : DEFAULT_REGISTRY
  const mirrorRegistry = typeof config.mirrorRegistry === 'string' && config.mirrorRegistry ? config.mirrorRegistry : DEFAULT_MIRROR
  const installer = new PluginInstaller({
    ctx,
    engine,
    cacheDir: path.join(dataDir, 'plugin-cache'),
    logger: ctx.logger,
    official: officialRegistry,
    mirror: mirrorRegistry,
  })
  ctx.effect(() => () => installer.dispose(), `${NS}: installer lifetime`)

  /* Take over the Harness' own plugin installs when the toggle is on. */
  const takeover = new InstallTakeover({ ctx, engine, installer, logger: ctx.logger })
  takeover.start()
  ctx.effect(() => () => takeover.stop(), `${NS}: install takeover`)
  ctx.logger.info?.(`${NS}: ready (dir=${engine.settings.dir}, connections=${engine.settings.connections}, maxTasks=${engine.settings.maxTasks})`)

  /** Whether the visual-enhancement component is currently mounted. */
  const visualFxEnabled = () => {
    try { return ctx.get('quickDownloaderVisualFx') != null } catch { return false }
  }

  const handle = async (req, res, body) => {
    const url = new URL(req.url || '/', 'http://localhost')
    const params = url.searchParams
    const action = body?.action || params.get('action') || 'state'
    try {
      switch (action) {
        case 'state': {
          /* A manager that appeared after boot must not leave the badge
             saying "unavailable" forever. */
          takeover.ensurePatched()
          writeJson(res, 200, {
            ok: true,
            ...engine.snapshot(),
            installs: installer.snapshot(),
            takeoverStatus: takeover.status(),
            proxyStatus: installer.proxyStatus(),
            trustStatus: engine.trustStatus(),
            /* The visual enhancement is a component, not a setting: it is on
               exactly while the `dsh-quick-downloader/visual-fx` row runs. Its
               service presence is therefore the switch, and no stale saved flag
               can ever disagree with the component list. */
            visualFx: visualFxEnabled(),
            registries: {
              official: officialRegistry,
              mirror: mirrorRegistry,
              officialLabel: registryLabel(officialRegistry),
              mirrorLabel: registryLabel(mirrorRegistry),
            },
            dirs: platformDirectories(engine.settings.dir),
          })
          return
        }
        case 'capability': {
          writeJson(res, 200, { ok: true, directoryPicker: directoryPickerCapability(ctx) })
          return
        }
        case 'pickDirectory': {
          /* A cancelled chooser is an ordinary outcome, not a failure: `path: null`
             lets the page keep whatever the field already held. */
          const picked = await pickDirectory(ctx)
          writeJson(res, 200, { ok: true, path: picked })
          return
        }
        case 'browse': {
          const listing = await browseDirectories(params.get('path') || body?.path || engine.settings.dir)
          writeJson(res, 200, { ok: true, ...listing })
          return
        }
        case 'mkdir': {
          const created = await makeDirectory(body?.path || engine.settings.dir, body?.name || '')
          writeJson(res, 200, { ok: true, path: created })
          return
        }
        case 'ensureDir': {
          const resolved = await ensureWritableDir(body?.path || engine.settings.dir)
          writeJson(res, 200, { ok: true, path: resolved })
          return
        }
        case 'resolve': {
          const wantExpand = body?.expand === true || params.get('expand') === '1' || params.get('expand') === 'true'
          const result = await selection.resolve(body?.url || params.get('url'), { expand: wantExpand })
          writeJson(res, 200, result)
          return
        }
        case 'downloadSelected': {
          writeJson(res, 200, selection.download({
            selectionId: body?.selectionId,
            ids: body?.ids,
            dir: body?.dir,
            filename: body?.filename,
            connections: body?.connections,
          }))
          return
        }
        case 'add': {
          const task = engine.add({
            url: body?.url,
            dir: body?.dir,
            filename: body?.filename,
            connections: body?.connections,
          })
          writeJson(res, 200, { ok: true, task })
          return
        }
        case 'pause': writeJson(res, 200, { ok: true, task: engine.pause(body?.id) }); return
        case 'resume': writeJson(res, 200, { ok: true, task: engine.resume(body?.id) }); return
        case 'cancel': writeJson(res, 200, { ok: true, task: engine.cancel(body?.id) }); return
        case 'retry': writeJson(res, 200, { ok: true, task: engine.retry(body?.id) }); return
        case 'remove': {
          engine.remove(body?.id, { deleteFile: body?.deleteFile === true })
          writeJson(res, 200, { ok: true })
          return
        }
        case 'cleanCache': {
          const cleaned = await installer.cleanCache()
          writeJson(res, 200, { ok: true, ...cleaned })
          return
        }
        case 'retryInstall': {
          const view = await installer.retry(body?.id)
          writeJson(res, 200, { ok: true, job: view })
          return
        }
        case 'redownload': {
          writeJson(res, 200, { ok: true, task: engine.redownload(body?.id) })
          return
        }
        case 'clear': engine.clearFinished(); writeJson(res, 200, { ok: true }); return
        case 'proxy': {
          const status = await installer.detectProxyNow()
          writeJson(res, 200, { ok: true, proxy: status })
          return
        }
        case 'trust': {
          /* Re-read the device store: a CA installed while DSH was running
             should start working without a full restart. */
          const status = engine.applyTrust()
          resetProxyCache()
          writeJson(res, 200, { ok: true, trust: status })
          return
        }
        case 'check': {
          if (typeof body?.spec !== 'string' || !body.spec.trim()) throw new DownloadError('PLUGIN_SPEC')
          const info = await installer.inspect(body.spec)
          writeJson(res, 200, { ok: true, info })
          return
        }
        case 'install': {
          if (typeof body?.spec !== 'string' || !body.spec.trim()) throw new DownloadError('PLUGIN_SPEC')
          /* `inspected` comes from the check the settings page already ran, so
             the pipeline does not ask the registry / GitHub a second time. */
          const job = installer.start(body.spec, { connections: body?.connections, inspected: body?.inspected })
          writeJson(res, 200, { ok: true, job })
          return
        }
        case 'settings': {
          const settings = engine.updateSettings({
            connections: body?.connections,
            maxTasks: body?.maxTasks,
            timeoutSeconds: body?.timeoutSeconds,
            timeoutRetries: body?.timeoutRetries,
            timeoutMode: body?.timeoutMode,
            source: body?.source,
            takeover: body?.takeover,
            proxyMode: body?.proxyMode,
            proxy: body?.proxy,
            trustCa: body?.trustCa,
            removeAfterInstall: body?.removeAfterInstall,
            fixSource: body?.fixSource,
            dir: body?.dir,
          })
          writeJson(res, 200, { ok: true, settings })
          return
        }
        default:
          throw new DownloadError('BAD_ACTION', { action })
      }
    } catch (error) {
      writeFailure(res, error)
    }
  }

  const routeHandler = gate(ctx, (req, res) => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      void handle(req, res, null)
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, POST' })
      res.end('method not allowed')
      return
    }
    void readJsonBody(req)
      .then((body) => handle(req, res, body))
      .catch((error) => writeFailure(res, error))
  })

  try {
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: ROUTE, handler: routeHandler }), `${NS}: api route`)
  } catch (error) {
    ctx.logger.warn?.(`${NS}: 路由注册失败: ${error instanceof Error ? error.message : String(error)}`)
  }

  /* --------------------------------------------------------------- tool */
  const downloadTool = {
    name: 'download_file',
    description: 'Download an http(s) file with parallel connections, or inspect a GitHub repository / public file-list page with action=resolve without downloading. Resolve returns listing and selectionId; choose file ids and call again with selectionId and ids to download one or many files. Direct url downloads keep the original behavior. Returns observable progress; use download_status instead of file sizes.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['download', 'resolve'], description: 'Default download. resolve only reads file choices; it never adds downloads.' },
        url: { type: 'string', description: 'The http(s) file URL, or repository / public file-list URL with action=resolve. Required unless selectionId and ids are supplied.' },
        selectionId: { type: 'string', description: 'File-list snapshot id returned by action=resolve (valid for 10 minutes; engine restart expires it).' },
        ids: { type: 'array', items: { type: 'string' }, description: 'One or more file ids from the resolved listing; directory ids are not downloadable. A whole-folder id downloads every file inside it.' },
        expand: { type: 'boolean', description: 'With action=resolve, expand a GitHub repository or public directory into one downloadable folder row instead of a browsing list.' },
        dir: { type: 'string', description: 'Absolute destination directory. Defaults to the downloader default directory (Android: /storage/emulated/0/Download).' },
        filename: { type: 'string', description: 'Optional file name. Defaults to the server-provided name or the URL path.' },
        connections: { type: 'integer', minimum: 1, maximum: 64, description: 'Parallel connections for this task. Defaults to the configured value (16).' },
        wait: { type: 'boolean', description: 'When true, wait up to 120 seconds for the download to finish and return the saved path.' },
        notifyAfterRestart: { type: 'boolean', description: 'When true, arrange a Host scheduled message that wakes this session after an engine restart. Use it when the next step needs a restart, because a restart kills the process running this call and the call never returns.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          status: { type: 'string' },
          filename: { type: 'string' },
          path: { type: 'string' },
          total: { type: 'integer' },
          done: { type: 'integer' },
          percent: { type: 'number' },
          speed: { type: 'integer' },
          eta: { type: 'integer' },
          phase: { type: 'string' },
          connections: { type: 'integer' },
          resumeScheduled: { type: 'string' },
          selectionId: { type: 'string' },
          listing: { type: 'object', additionalProperties: true },
          count: { type: 'integer' },
          tasks: { type: 'array', items: { type: 'object', additionalProperties: true } },
          errorCode: { type: 'string' },
          error: { type: 'string' },
          errorEn: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.listing
          ? `已解析 ${value.listing.items.filter(item => item.kind === 'file').length} 个可下载文件；请选择文件 id，再传 selectionId 与 ids 开始下载。`
          : value.tasks
            ? `已加入 ${value.count} 个下载任务；使用 download_status 查看各文件的进度与错误。`
            : value.ok
          ? `${value.status === 'completed' ? '✅ 下载完成' : `⏬ ${value.status === 'downloading' ? '下载中' : '已加入下载队列'}`}：${value.path || value.filename || ''}${value.total ? `（${(value.total / 1048576).toFixed(1)} MiB${value.percent ? ` · ${value.percent}%` : ''}${value.speed ? ` · ${(value.speed / 1048576).toFixed(1)} MiB/s` : ''}）` : ''}`
          : `下载失败：${value.error || '未知错误'}${value.errorEn ? `\nDownload failed: ${value.errorEn}` : ''}`,
      }],
    },
    async execute(args, exec) {
      const request = args || {}
      const action = request.action || 'download'
      if (action !== 'download' && action !== 'resolve') {
        const described = describeForTool(new DownloadError('BAD_ACTION', { action }))
        return { ok: false, errorCode: described.code, error: described.zh, errorEn: described.en }
      }
      if (action === 'resolve') {
        try { return await selection.resolve(request.url, { expand: request.expand === true }) } catch (error) {
          const described = describeForTool(error)
          return { ok: false, errorCode: described.code, error: described.zh, errorEn: described.en }
        }
      }
      let resumeScheduled = ''
      if (request.notifyAfterRestart === true) {
        const sessionId = exec && exec.agent ? exec.agent.session?.id : undefined
        const id = await scheduleResume(ctx, sessionId, {
          title: `下载器：重启后继续（${request.filename || request.url || '下载'}）`,
          prompt: [
            '【高速线程下载器】引擎已重启完成，请继续之前未完成的工作。',
            '',
            `下载任务已由本插件持久化，用 download_status 查看它的实时进度；` +
              `不要用文件大小判断是否完成（多线程下载器会预分配整个文件）。`,
          ].join('\n'),
        })
        resumeScheduled = id || 'unavailable'
      }
      let task
      try {
        if (request.selectionId !== undefined || request.ids !== undefined) {
          const result = selection.download(request)
          if (result.tasks.length > 1) {
            const tasks = request.wait === true
              ? await Promise.all(result.tasks.map(row => engine.waitFor(row.id, { timeoutMs: 120000 })))
              : result.tasks
            return { ok: !tasks.some(row => row.status === 'failed' || row.status === 'canceled'), count: tasks.length, tasks, ...(resumeScheduled ? { resumeScheduled } : {}) }
          }
          task = result.tasks[0]
        } else {
          task = engine.add({
            url: request.url,
            dir: request.dir,
            filename: request.filename,
            connections: request.connections,
          })
        }
      } catch (error) {
        const described = describeForTool(error)
        return { ok: false, errorCode: described.code, error: described.zh, errorEn: described.en }
      }
      if (request.wait !== true) {
        return { ...progressFields(task), ...(resumeScheduled ? { resumeScheduled } : {}) }
      }
      let current
      try {
        current = await engine.waitFor(task.id, { timeoutMs: 120000 })
      } catch (error) {
        const described = describeForTool(error)
        return { ok: false, id: task.id, errorCode: described.code, error: described.zh, errorEn: described.en }
      }
      if (current.status === 'completed') {
        return progressFields(current)
      }
      if (current.status === 'failed' || current.status === 'canceled') {
        const described = current.errorCode
          ? describeForTool(new DownloadError(current.errorCode, current.errorParams, current.errorDetail))
          : { code: 'UNKNOWN', zh: current.error || '未知错误', en: '' }
        return {
          ok: false,
          id: current.id,
          status: current.status,
          filename: current.filename,
          path: current.path,
          total: current.total,
          errorCode: described.code,
          error: described.zh,
          errorEn: described.en,
        }
      }
      return { ...progressFields(current), ...(resumeScheduled ? { resumeScheduled } : {}) }
    },
  }

  const installTool = {
    name: 'install_plugin',
    description: 'Install a DSH plugin from npm, a GitHub repository, or a .tgz link. The package is first downloaded with the multi-connection downloader (a GitHub repository is cloned and packed locally), verified against the registry sha512 when one is published, then installed from the local file only — there is no fallback that downloads through npm again. An already-installed plugin is removed first, so this also updates it. Use this instead of plugin_manager install_bundle when the accelerated path is wanted. Requires full-access permission.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['target'],
      properties: {
        target: { type: 'string', description: 'npm package name with an optional version/range (e.g. dsh-plugin-whale-pet or dsh-plugin-whale-pet@0.2.9), a GitHub address (e.g. github:MeteorNOX/DeepSeek-Balance-Whale-Widget), a .tgz link, or a local folder.' },
        wait: { type: 'boolean', description: 'When true (default), wait up to 5 minutes for the installation to finish.' },
        connections: { type: 'integer', minimum: 1, maximum: 64, description: 'Parallel connections for the tarball download.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          jobId: { type: 'string' },
          phase: { type: 'string' },
          method: { type: 'string' },
          kind: { type: 'string' },
          name: { type: 'string' },
          version: { type: 'string' },
          description: { type: 'string' },
          removedVersion: { type: 'string' },
          application: { type: 'string' },
          restartRequired: { type: 'boolean' },
          progress: { type: 'string' },
          errorCode: { type: 'string' },
          error: { type: 'string' },
          errorEn: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: !value.ok
          ? `插件安装失败：${value.error || '未知错误'}${value.errorEn ? `\nPlugin install failed: ${value.errorEn}` : ''}`
          : value.phase === 'done'
            ? `✅ 插件安装完成：${value.name || ''}${value.version ? `@${value.version}` : ''}（${value.method === 'git' ? 'GitHub 下载 + 本地打包安装' : value.method === 'local' ? '本地目录安装' : '高速下载 + 本地安装'}）${value.removedVersion ? `\n已先移除旧版本 ${value.removedVersion}。` : ''}${value.description ? `\n${value.description}` : ''}${value.restartRequired ? '\n需要重启 DSH 后生效。' : ''}`
            : `⏳ 已开始安装：${value.name || ''}${value.version ? `@${value.version}` : ''}${value.progress ? `（${value.progress}）` : ''}。设置页「安装插件」里可以看进度。`,
      }],
    },
    async execute(args, exec) {
      const request = args || {}
      let policy = null
      try {
        const service = ctx.get('sandboxPolicy')
        if (service && typeof service.resolve === 'function') {
          policy = service.resolve(exec && exec.agent ? { session: exec.agent.session } : {})
        }
      } catch { policy = null }
      if (policy && policy.mode !== 'danger-full-access') {
        const described = describeForTool(new DownloadError('PLUGIN_APPROVAL'))
        return { ok: false, errorCode: described.code, error: described.zh, errorEn: described.en }
      }
      let job
      try {
        job = installer.start(request.target, { connections: request.connections })
      } catch (error) {
        const described = describeForTool(error)
        return { ok: false, errorCode: described.code, error: described.zh, errorEn: described.en }
      }
      if (request.wait === false) {
        return {
          ok: true,
          jobId: job.id,
          phase: job.phase,
          method: job.method,
          kind: job.kind,
          name: job.name,
          version: job.version,
          description: job.description,
        }
      }
      const deadline = Date.now() + INSTALL_WAIT_MS
      let current = job
      for (;;) {
        current = installer.snapshot().find((row) => row.id === job.id) || current
        if (current.phase === 'done') {
          return {
            ok: true,
            jobId: current.id,
            phase: current.phase,
            method: current.method,
            kind: current.kind,
            name: current.name,
            version: current.version,
            description: current.description,
            removedVersion: current.removedVersion,
            application: current.result?.application || '',
            restartRequired: current.result?.restartRequired === true,
          }
        }
        if (current.phase === 'failed') {
          const described = current.errorCode
            ? describeForTool(new DownloadError(current.errorCode, current.errorParams, current.errorDetail))
            : { code: 'UNKNOWN', zh: current.message || '安装失败', en: '' }
          return { ok: false, jobId: current.id, phase: current.phase, errorCode: described.code, error: described.zh, errorEn: described.en }
        }
        if (Date.now() > deadline) {
          return {
            ok: true,
            jobId: current.id,
            phase: current.phase,
            method: current.method,
            name: current.name,
            version: current.version,
            progress: current.progress ? `${current.progress.percent || 0}%` : '',
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
    },
  }

  const registerTool = (tool, attempt) => {
    let tools
    try { tools = ctx.get('tools') } catch { tools = undefined }
    if (tools && typeof tools.register === 'function') {
      try {
        const dispose = tools.register(tool)
        if (typeof dispose === 'function') ctx.effect(() => dispose, `${NS}: tool ${tool.name}`)
        ctx.logger.info?.(`${NS}: ${tool.name} tool registered`)
      } catch (error) {
        ctx.logger.warn?.(`${NS}: 工具注册失败: ${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    if (attempt < 20) {
      const timer = setTimeout(() => registerTool(tool, attempt + 1), 1000)
      if (typeof timer.unref === 'function') timer.unref()
    }
  }
  /* ------------------------------------------------- task status + control */
  /*
   * Two tools instead of one: reading is always safe and is what a model does
   * most often, while control mutates a running transfer. Splitting them keeps
   * a read-only call from ever being able to cancel work by accident.
   *
   * Both cover downloads (engine tasks) and plugin installs (installer jobs);
   * the kind field tells them apart.
   */
  const KIND_DOWNLOAD = 'download'
  const KIND_INSTALL = 'install'

  /** Normalize one row of either kind into the flat shape the tools return. */
  const downloadRow = (task) => ({ kind: KIND_DOWNLOAD, ...progressFields(task) })
  const installRow = (job) => ({
    kind: KIND_INSTALL,
    id: job.id,
    status: job.phase,
    phase: job.phase,
    name: job.name || '',
    version: job.version || '',
    spec: job.spec,
    method: job.method || '',
    percent: job.progress?.percent || 0,
    speed: job.progress?.speed || 0,
    progressText: job.progressText || '',
    message: job.message || '',
    errorCode: job.errorCode || '',
    removedVersion: job.removedVersion || '',
    restartRequired: job.result?.restartRequired === true,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt || null,
  })

  /** Every tracked task of both kinds, newest first. */
  const allRows = () => [
    ...engine.snapshot().tasks.map(downloadRow),
    ...installer.snapshot().map(installRow),
  ]

  const findRow = (id) => allRows().find((row) => row.id === id)

  const downloadStatusTool = {
    name: 'download_status',
    description: 'Read the live state of downloads and plugin installations started by this plugin. Use it instead of guessing from file sizes: a multi-connection downloader preallocates the whole file, so the size on disk is correct before any data arrives. Read-only; never changes a task.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'One task or install job id. Omit to list everything.' },
        kind: { type: 'string', enum: ['download', 'install', 'all'], description: 'Which kind to list. Defaults to all.' },
        status: { type: 'string', description: 'Optional filter, e.g. downloading, completed, failed, paused, canceled, queued, done.' },
        wait: { type: 'integer', minimum: 1, maximum: 300, description: 'Seconds to keep polling until the task leaves an active state. Returns the current state when time runs out instead of failing. Only meaningful with id.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          tasks: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: !value.tasks || value.tasks.length === 0
          ? '当前没有下载或安装任务。'
          : value.tasks.map((row) => (row.kind === 'install' ? describeJobLine(row) : describeTaskLine(row))).join('\n'),
      }],
    },
    async execute(args) {
      const request = args || {}
      const kind = request.kind || 'all'
      const matches = (row) => {
        if (kind !== 'all' && row.kind !== kind) return false
        if (request.id && row.id !== request.id) return false
        if (request.status && row.status !== request.status) return false
        return true
      }
      const isActive = (row) => ['downloading', 'queued', 'preparing', 'checking', 'resolving', 'connecting', 'verifying', 'starting'].includes(row.status)
      let rows = allRows().filter(matches)
      if (request.wait && request.id) {
        const deadline = Date.now() + Math.min(300, Math.max(1, request.wait)) * 1000
        while (Date.now() < deadline) {
          rows = allRows().filter(matches)
          if (rows.length === 0 || !rows.some(isActive)) break
          await new Promise((resolve) => setTimeout(resolve, 500))
        }
        rows = allRows().filter(matches)
      }
      if (request.id && rows.length === 0) return { ok: false, tasks: [] }
      return { ok: true, tasks: rows }
    },
  }

  const downloadControlTool = {
    name: 'download_control',
    description: 'Pause, resume, cancel, retry or remove a running download, or retry a failed plugin installation. Call download_status first to get the exact id.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'action'],
      properties: {
        id: { type: 'string', description: 'Task or install job id from download_status.' },
        action: { type: 'string', enum: ['pause', 'resume', 'cancel', 'retry', 'remove'], description: 'pause/resume/cancel/retry/remove a download; retry restarts a failed plugin installation.' },
        deleteFile: { type: 'boolean', description: 'Only with action=remove: also delete the partially downloaded file. Defaults to false.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          status: { type: 'string' },
          errorCode: { type: 'string' },
          error: { type: 'string' },
          errorEn: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `已执行：${value.id} · ${value.status}`
          : `操作失败：${value.error || '未知错误'}${value.errorEn ? `\nOperation failed: ${value.errorEn}` : ''}`,
      }],
    },
    async execute(args) {
      const request = args || {}
      const id = String(request.id || '')
      const action = String(request.action || '')
      const row = findRow(id)
      if (!row) {
        const described = describeForTool(new DownloadError('TASK_NOT_FOUND', { id }))
        return { ok: false, id, errorCode: described.code, error: described.zh, errorEn: described.en }
      }
      try {
        if (row.kind === KIND_INSTALL) {
          /* Install jobs expose only retry: pausing or cancelling one would leave
             the package manager mid-transaction, which is worse than finishing. */
          if (action !== 'retry') {
            const described = describeForTool(new DownloadError('UNSUPPORTED_ACTION', { action, kind: row.kind }))
            return { ok: false, id, errorCode: described.code, error: described.zh, errorEn: described.en }
          }
          const view = await installer.retry(id)
          return { ok: view?.phase !== 'failed', id, status: view?.phase || 'installing',
            ...(view?.phase === 'failed' ? { errorCode: view.errorCode || 'UNKNOWN' } : {}) }
        }
        if (action === 'pause') {
          const task = engine.pause(id)
          return { ok: true, id, status: task?.status || 'paused' }
        }
        if (action === 'resume') {
          const task = engine.resume(id)
          return { ok: true, id, status: task?.status || 'downloading' }
        }
        if (action === 'cancel') {
          const task = engine.cancel(id)
          return { ok: true, id, status: task?.status || 'canceled' }
        }
        if (action === 'retry') {
          const task = engine.retry(id)
          return { ok: true, id, status: task?.status || 'downloading' }
        }
        if (action === 'remove') {
          engine.remove(id, { deleteFile: request.deleteFile === true })
          return { ok: true, id, status: 'removed' }
        }
        const described = describeForTool(new DownloadError('UNSUPPORTED_ACTION', { action, kind: row.kind }))
        return { ok: false, id, errorCode: described.code, error: described.zh, errorEn: described.en }
      } catch (error) {
        const described = describeForTool(error)
        return { ok: false, id, errorCode: described.code, error: described.zh, errorEn: described.en }
      }
    },
  }

  /*
   * Restarting the engine kills this process, so any plan that includes a
   * restart loses its own continuation: the tool call never returns and no
   * later step runs. This tool closes that hole by writing a durable wake-up
   * into the Host Schedule store *before* the restart. It is deliberately
   * separate from download_file so any workflow can arm it, not just downloads.
   */
  const scheduleResumeTool = {
    name: 'schedule_resume',
    description: 'Arm a durable wake-up for this session before an engine restart. A restart kills the process running this call, so the call never returns and nothing after it runs; the Host Schedule service writes this task to disk first and delivers the prompt to this session once a new engine is up. Use it immediately before restarting, and pass a prompt that says how to continue.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: 'What this session should do after the restart. Include the concrete next step and any caveat, e.g. that earlier tool calls belong to the previous preset.' },
        title: { type: 'string', description: 'Short task name shown in the schedule list. Defaults to a generic resume title.' },
        afterSeconds: { type: 'integer', minimum: 5, maximum: 600, description: 'Delay counted from now, before the message is delivered. Defaults to 25 seconds (same as the preset-switch plugin): long enough for a restarted engine to mount its plugins, short enough that nobody has to wait. It is relative, not a wall-clock time — never hand-pick a timestamp.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok'],
        properties: {
          ok: { type: 'boolean' },
          scheduleId: { type: 'string' },
          afterSeconds: { type: 'integer' },
          error: { type: 'string' },
          errorEn: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.ok
          ? `已预约重启后唤醒（${value.afterSeconds}s 后投递，任务 ${value.scheduleId}）。现在可以安全重启引擎。`
          : `预约失败：${value.error || '未知错误'}${value.errorEn ? `\nFailed: ${value.errorEn}` : ''}`,
      }],
    },
    async execute(args, exec) {
      const request = args || {}
      const sessionId = exec && exec.agent ? exec.agent.session?.id : undefined
      if (!sessionId) {
        return { ok: false, error: '拿不到当前会话，无法预约唤醒。', errorEn: 'No current session; cannot arm a wake-up.' }
      }
      const afterSeconds = Math.min(600, Math.max(5, Number(request.afterSeconds) || 25))
      const id = await scheduleResume(ctx, sessionId, {
        title: request.title || '重启后继续',
        prompt: request.prompt,
        afterSeconds,
      })
      if (!id) {
        return { ok: false, error: '宿主 Schedule 服务不可用，无法预约唤醒。请重启后手动让我继续。', errorEn: 'Host Schedule service unavailable; resume manually after the restart.' }
      }
      return { ok: true, scheduleId: id, afterSeconds }
    },
  }

  registerTool(downloadTool, 0)
  registerTool(installTool, 0)
  registerTool(downloadStatusTool, 0)
  registerTool(downloadControlTool, 0)
  registerTool(scheduleResumeTool, 0)

  // Tasks live in the engine for the plugin's lifetime; a page reload never
  // stops a download.
}
