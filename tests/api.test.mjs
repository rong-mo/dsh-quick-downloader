/**
 * Host route tests, run with `node tests/api.test.mjs`.
 *
 * Mounts the real `apply()` with stub Cordis services, then drives the
 * /dsh-quick-downloader/api route like the settings page does: state,
 * settings (including the timeout fields), and the friendly error payloads.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { Readable } from 'node:stream'
import http from 'node:http'
import { once } from 'node:events'

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-qd-api-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = tmpRoot

const { apply } = await import('../index.js')

let route = null
const tools = []
const disposers = []
const ctx = {
  logger: { info() {}, warn() {}, error() {} },
  effect(factory) { const dispose = factory(); if (typeof dispose === 'function') disposers.push(dispose) }
  ,
  get(name) {
    if (name === 'tools') return { register: (tool) => { tools.push(tool); return () => {} } }
    return undefined
  },
  webServer: {
    register(definition) {
      route = definition.handler
      return () => {}
    },
  },
}

apply(ctx, { defaultConnections: 16, maxTasks: 2, timeoutSeconds: 20, timeoutRetries: 3 })

function fakeResponse() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || {} },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk) },
  }
}

async function request(method, query, payload) {
  const res = fakeResponse()
  const req = method === 'POST'
    ? Object.assign(Readable.from([Buffer.from(JSON.stringify(payload || {}))]), {
      method, url: `/dsh-quick-downloader/api${query || ''}`, headers: { host: '127.0.0.1:41373' },
    })
    : { method, url: `/dsh-quick-downloader/api${query || ''}`, headers: { host: '127.0.0.1:41373' } }
  route(req, res)
  for (let index = 0; index < 200 && !res.body; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.ok(res.body, `${method} ${query} produced no response`)
  return { status: res.status, body: JSON.parse(res.body) }
}

try {
  const state = await request('GET', '?action=state')
  assert.equal(state.status, 200)
  assert.equal(state.body.ok, true)
  assert.equal(state.body.timeoutSeconds, 20)
  assert.equal(state.body.timeoutRetries, 3)
  assert.ok(Array.isArray(state.body.dirs))
  assert.ok(Array.isArray(state.body.installs))
  assert.equal(state.body.source, 'auto')
  assert.equal(state.body.takeover, true)
  assert.equal(state.body.registries.official, 'https://registry.npmjs.org')
  assert.equal(state.body.registries.mirror, 'https://registry.npmmirror.com')
  assert.equal(state.body.takeoverStatus.enabled, true)
  assert.equal(state.body.takeoverStatus.patched, false, 'no pluginManager is mounted in this stub')
  assert.ok(Array.isArray(state.body.takeoverStatus.events), 'the state must carry what the takeover did')
  assert.equal(state.body.proxyMode, 'auto')
  assert.equal(state.body.proxy, '')
  assert.equal(state.body.proxyStatus.mode, 'auto')
  assert.equal(state.body.trustCa, true, 'device certificates are trusted by default')
  assert.ok(state.body.trustStatus && state.body.trustStatus.done, 'the state must report the applied CA trust')

  const saved = await request('POST', '', {
    action: 'settings',
    timeoutSeconds: 7,
    timeoutRetries: 4,
    connections: 8,
    source: 'mirror',
    takeover: false,
    proxyMode: 'manual',
    proxy: '127.0.0.1:7890',
  })
  assert.equal(saved.body.ok, true)
  assert.equal(saved.body.settings.timeoutSeconds, 7)
  assert.equal(saved.body.settings.timeoutRetries, 4)
  assert.equal(saved.body.settings.connections, 8)
  assert.equal(saved.body.settings.source, 'mirror')
  assert.equal(saved.body.settings.takeover, false)
  assert.equal(saved.body.settings.proxyMode, 'manual')
  assert.equal(saved.body.settings.proxy, 'http://127.0.0.1:7890', 'the proxy must be normalized')
  const persisted = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'storages', 'dsh-quick-downloader', 'settings.json'), 'utf8'))
  assert.equal(persisted.timeoutSeconds, 7)
  assert.equal(persisted.source, 'mirror')
  assert.equal(persisted.takeover, false)
  assert.equal(persisted.proxyMode, 'manual')
  const afterSave = await request('GET', '?action=state')
  assert.equal(afterSave.body.source, 'mirror')
  assert.equal(afterSave.body.takeover, false)
  assert.equal(afterSave.body.proxyMode, 'manual')

  /* an unparsable manual proxy must be explained, not silently dropped */
  const badProxy = await request('POST', '', { action: 'settings', proxyMode: 'manual', proxy: 'ftp://1.2.3.4:21' })
  assert.equal(badProxy.body.ok, false, 'an unusable manual proxy is a failure, not a silent empty value')
  assert.equal(badProxy.body.code, 'PROXY_INVALID')
  const kept = await request('GET', '?action=state')
  assert.equal(kept.body.proxy, 'http://127.0.0.1:7890', 'a rejected save must keep the previous proxy')

  /* the proxy probe action always answers, even with nothing listening */
  const probed = await request('POST', '', { action: 'proxy' })
  assert.equal(probed.body.ok, true)
  assert.ok(probed.body.proxy, 'the action must return a proxy status')
  assert.ok(['manual-empty', 'manual'].includes(probed.body.proxy.source) || typeof probed.body.proxy.source === 'string')

  /* the certificate store can be re-read at runtime (a CA installed while
     DSH was running must start working without a restart) */
  const trust = await request('POST', '', { action: 'trust' })
  assert.equal(trust.body.ok, true)
  assert.ok(trust.body.trust, 'trust action returns a status')
  assert.equal(trust.body.trust.enabled, true)

  /* the setting is persisted and can be turned off */
  const trustOff = await request('POST', '', { action: 'settings', trustCa: false })
  assert.equal(trustOff.body.ok, true)
  assert.equal(trustOff.body.settings.trustCa, false)
  assert.equal(trustOff.body.settings.proxy, 'http://127.0.0.1:7890', 'saving one setting must not clear another')
  const trustOffState = await request('GET', '?action=state')
  assert.equal(trustOffState.body.trustCa, false)
  assert.equal(trustOffState.body.trustStatus.enabled, false)
  assert.equal(trustOffState.body.trustStatus.bundlePath, '', 'no bundle while the switch is off')
  await request('POST', '', { action: 'settings', trustCa: true })

  /* deleting a task can also delete the file it downloaded; the flag is opt-in */
  const removable = await request('POST', '', { action: 'add', url: 'http://127.0.0.1:1/never.bin' })
  assert.equal(removable.body.ok, true)
  /* A task that is still downloading refuses deletion; settle it first. */
  /* A refused connection still goes through the engine's retry backoff, so
     give it a real deadline before concluding it settled. */
  const settle = async (id) => {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const state = await request('GET', '?action=state')
      const task = (state.body.tasks || []).find((row) => row.id === id)
      if (!task || !['downloading', 'queued'].includes(task.status)) return task
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    return null
  }
  await request('POST', '', { action: 'cancel', id: removable.body.task.id })
  await settle(removable.body.task.id)
  const plainRemove = await request('POST', '', { action: 'remove', id: removable.body.task.id })
  assert.equal(plainRemove.body.ok, true, `remove failed: ${JSON.stringify(plainRemove.body)}`)
  assert.equal(plainRemove.body.deleted, undefined, 'a plain remove reports no file deletion')

  /* "download again" drops the old task and queues a fresh one with the same URL */
  const again = await request('POST', '', { action: 'add', url: 'http://127.0.0.1:1/again.bin' })
  await request('POST', '', { action: 'cancel', id: again.body.task.id })
  await settle(again.body.task.id)
  const redone = await request('POST', '', { action: 'redownload', id: again.body.task.id })
  assert.equal(redone.body.ok, true)
  assert.notEqual(redone.body.task.id, again.body.task.id, 'redownload creates a new task id')
  assert.equal(redone.body.task.url, 'http://127.0.0.1:1/again.bin')
  await request('POST', '', { action: 'cancel', id: redone.body.task.id })

  /* The visual enhancement is a component, not a setting: state reports
     whether that row is mounted, and the settings route must not accept it. */
  assert.equal(state.body.visualFx, false, 'the visual enhancement is off while its component is not mounted')
  const fx = await request('POST', '', { action: 'settings', visualFx: true })
  assert.equal(fx.body.ok, true)
  assert.equal(fx.body.settings.visualFx, undefined, 'the visual enhancement is no longer a setting')
  const fxState = await request('GET', '?action=state')
  assert.equal(fxState.body.visualFx, false, 'a settings write cannot switch the component on')

  /* removeAfterInstall is a real switch: off by default, and it survives. */
  assert.equal(state.body.removeAfterInstall, false, 'the downloaded file is kept by default')
  const drop = await request('POST', '', { action: 'settings', removeAfterInstall: true })
  assert.equal(drop.body.ok, true)
  assert.equal(drop.body.settings.removeAfterInstall, true)
  assert.equal(drop.body.settings.trustCa, true, 'turning on one toggle must not clear another')
  const dropState = await request('GET', '?action=state')
  assert.equal(dropState.body.removeAfterInstall, true)
  await request('POST', '', { action: 'settings', removeAfterInstall: false })

  /* Source correction remains on by default; removed address overrides are
     not exposed, accepted or persisted, even by an old client. */
  assert.equal(state.body.fixSource, true, 'the source is corrected by default')
  assert.equal(Object.hasOwn(state.body, 'sourceAddress'), false)
  const fix = await request('POST', '', { action: 'settings', fixSource: false, sourceAddress: ' my-plugin@1.2.3 ' })
  assert.equal(fix.body.ok, true)
  assert.equal(fix.body.settings.fixSource, false)
  assert.equal(Object.hasOwn(fix.body.settings, 'sourceAddress'), false)
  const fixState = await request('GET', '?action=state')
  assert.equal(fixState.body.fixSource, false, 'the switch survives')
  assert.equal(Object.hasOwn(fixState.body, 'sourceAddress'), false)
  const storedFix = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'storages', 'dsh-quick-downloader', 'settings.json'), 'utf8'))
  assert.equal(Object.hasOwn(storedFix, 'sourceAddress'), false)
  await request('POST', '', { action: 'settings', fixSource: true })

  const badUrl = await request('POST', '', { action: 'add', url: 'ftp://example.com/x' })
  assert.equal(badUrl.status, 400)
  assert.equal(badUrl.body.ok, false)
  assert.equal(badUrl.body.code, 'BAD_URL')
  assert.match(badUrl.body.message, /http/)

  const badSpec = await request('POST', '', { action: 'install', spec: 'not a valid spec!!' })
  assert.equal(badSpec.body.ok, false)
  assert.equal(badSpec.body.code, 'PLUGIN_SPEC')

  const badCheck = await request('POST', '', { action: 'check', spec: 'not a valid spec!!' })
  assert.equal(badCheck.status, 400)
  assert.equal(badCheck.body.ok, false)
  assert.equal(badCheck.body.code, 'PLUGIN_SPEC')

  const badAction = await request('POST', '', { action: 'nonsense' })
  assert.equal(badAction.body.code, 'BAD_ACTION')

  assert.ok(tools.some((tool) => tool.name === 'download_file'), 'download_file tool must register')
  const installTool = tools.find((tool) => tool.name === 'install_plugin')
  assert.ok(installTool, 'install_plugin tool must register')
  assert.equal(installTool.parameters.properties.fallback, undefined, 'the removed npm fallback must not be advertised')
  const downloadTool = tools.find(tool => tool.name === 'download_file')
  assert.deepEqual(downloadTool.parameters.properties.action.enum, ['download', 'resolve'])
  assert.ok(downloadTool.parameters.properties.selectionId)
  assert.ok(downloadTool.parameters.properties.ids, 'agent and UI both support explicit file selection')
  assert.match(installTool.description, /GitHub/)

  /* A model must be able to read progress instead of guessing from file sizes:
     a multi-connection downloader preallocates the whole file, so "the .part
     file is full size" proves nothing. Reading and control are separate tools
     so a read-only call can never cancel work by accident. */
  const statusTool = tools.find((tool) => tool.name === 'download_status')
  assert.ok(statusTool, 'download_status tool must register')
  assert.match(statusTool.description, /preallocate/i, 'download_status must warn about preallocated sizes')
  const controlTool = tools.find((tool) => tool.name === 'download_control')
  assert.ok(controlTool, 'download_control tool must register')
  assert.deepEqual(
    [...controlTool.parameters.properties.action.enum].sort(),
    ['cancel', 'pause', 'remove', 'resume', 'retry'],
    'download_control must expose exactly the supported actions',
  )

  /* Reads are safe and unfiltered: the listing covers every task, including ones
     the user started from the settings page, because "what is running right now"
     is exactly the question this tool exists to answer. */
  const initialList = await statusTool.execute({})
  assert.equal(initialList.ok, true)
  assert.ok(Array.isArray(initialList.tasks), 'listing must return an array')

  /* An unknown id is a clean failure, not a throw. */
  const missing = await statusTool.execute({ id: 'nope' })
  assert.equal(missing.ok, false)
  const controlMissing = await controlTool.execute({ id: 'nope', action: 'pause' })
  assert.equal(controlMissing.ok, false)
  assert.equal(controlMissing.errorCode, 'TASK_NOT_FOUND')

  /* A queued download must be visible with live fields, and pause must move it. */
  const started = await tools.find((tool) => tool.name === 'download_file')
    .execute({ url: 'http://127.0.0.1:1/never.bin', filename: 'probe.bin' })
  assert.equal(started.ok, true)
  assert.ok(typeof started.percent === 'number', 'a started download must report percent, not just an id')
  assert.ok(started.id, 'download_file must still return the task id')
  const listed = await statusTool.execute({ kind: 'download' })
  assert.equal(listed.ok, true)
  assert.ok(listed.tasks.some((row) => row.id === started.id), 'the new task must be listed')
  await controlTool.execute({ id: started.id, action: 'cancel' })
  await controlTool.execute({ id: started.id, action: 'remove' })

  /* A restart kills the process running the tool call, so the continuation has to
     be durable before the restart. That is what schedule_resume exists for. */
  const resumeTool = tools.find((tool) => tool.name === 'schedule_resume')
  assert.ok(resumeTool, 'schedule_resume tool must register')
  assert.match(resumeTool.description, /restart/i)
  const noSession = await resumeTool.execute({ prompt: 'continue' }, {})
  assert.equal(noSession.ok, false, 'arming without a session must fail loudly, not silently')
  /* No schedule service in this stub host: the tool must refuse rather than pretend. */
  const noService = await resumeTool.execute({ prompt: 'continue' }, { agent: { session: { id: 'session-test' } } })
  assert.equal(noService.ok, false)
  assert.match(noService.error, /Schedule/)

  /* download_file must be able to arm the same wake-up in one call. */
  const armed = await tools.find((tool) => tool.name === 'download_file')
    .execute({ url: 'http://127.0.0.1:1/arm.bin', filename: 'arm.bin', notifyAfterRestart: true },
      { agent: { session: { id: 'session-test' } } })
  assert.equal(armed.ok, true)
  assert.equal(armed.resumeScheduled, 'unavailable', 'with no Schedule service it must report unavailable, not claim success')
  await tools.find((tool) => tool.name === 'download_control').execute({ id: armed.id, action: 'remove' })

  /* Discovery is read-only; selected downloads use the exact same queue from
     the HTTP route and the agent tool. All files stay in this test's directory. */
  await request('POST', '', { action: 'settings', proxyMode: 'off' })
  const files = Buffer.from('selection payload')
  const fixture = http.createServer((req, res) => {
    if (req.url === '/files/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<title>Downloads</title><a href="a.bin">a.bin</a><a href="b.bin">b.bin</a><a href="nested/">nested/</a>')
      return
    }
    /* A real listing has sub-pages: the folder expansion must follow them. */
    if (req.url === '/files/nested/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<title>Index of /files/nested</title><a href="../">Parent directory</a><a href="c.bin">c.bin</a>')
      return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': files.length })
    res.end(req.method === 'HEAD' ? undefined : files)
  })
  fixture.listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  try {
    const address = 'http://127.0.0.1:' + fixture.address().port + '/files/'
    const before = (await request('GET', '?action=state')).body.tasks.length
    const resolved = await request('POST', '', { action: 'resolve', url: address })
    assert.equal(resolved.body.ok, true, JSON.stringify(resolved.body))
    assert.ok(resolved.body.selectionId)
    const choices = resolved.body.listing.items.filter(item => item.kind === 'file')
    assert.equal(choices.length, 2)
    assert.equal((await request('GET', '?action=state')).body.tasks.length, before, 'listing must not start a download')
    const invalid = await request('POST', '', { action: 'downloadSelected', selectionId: resolved.body.selectionId, ids: [choices[0].id, 'not-selected'] })
    assert.equal(invalid.body.code, 'SELECTION_INVALID')
    assert.equal((await request('GET', '?action=state')).body.tasks.length, before, 'bad selection cannot partly enqueue')
    const expired = await request('POST', '', { action: 'downloadSelected', selectionId: 'no-snapshot', ids: [choices[0].id] })
    assert.equal(expired.body.code, 'SELECTION_EXPIRED')
    const chosen = await request('POST', '', { action: 'downloadSelected', selectionId: resolved.body.selectionId, ids: [choices[0].id], dir: path.join(tmpRoot, 'selected') })
    assert.equal(chosen.body.ok, true)
    assert.equal(chosen.body.count, 1)
    assert.equal(chosen.body.tasks[0].filename, choices[0].name)
    const readBack = await statusTool.execute({ id: chosen.body.tasks[0].id, wait: true })
    assert.equal(readBack.ok, true)

    /* expand=true turns the whole directory into ONE downloadable row */
    const asFolder = await request('POST', '', { action: 'resolve', url: address, expand: true })
    assert.equal(asFolder.body.ok, true, JSON.stringify(asFolder.body))
    assert.ok(asFolder.body.folder, 'a whole folder is offered as one row')
    assert.equal(asFolder.body.folder.count, 3, 'nested files are included, folders are not files')
    assert.ok(asFolder.body.folder.files.some((file) => file.path.includes('nested/')), 'structure is preserved')
    assert.equal(asFolder.body.listing.items.length, 1)
    assert.equal(asFolder.body.listing.items[0].folder, true)
    const beforeFolder = (await request('GET', '?action=state')).body.tasks.length
    const folderJob = await request('POST', '', { action: 'downloadSelected', selectionId: asFolder.body.selectionId, ids: [asFolder.body.listing.items[0].id], dir: path.join(tmpRoot, 'folders') })
    assert.equal(folderJob.body.ok, true, JSON.stringify(folderJob.body))
    assert.equal(folderJob.body.tasks[0].folder.total, 3, 'one container task owns every file')
    const folderSettled = await statusTool.execute({ id: folderJob.body.tasks[0].id, wait: true })
    assert.equal(folderSettled.ok, true, JSON.stringify(folderSettled))
    const folderView = (await request('GET', '?action=state')).body.tasks.find((task) => task.id === folderJob.body.tasks[0].id)
    assert.equal(folderView.status, 'completed')
    assert.equal(folderView.folder.done, 3)
    assert.ok((await request('GET', '?action=state')).body.tasks.length > beforeFolder)

    const toolListing = await downloadTool.execute({ action: 'resolve', url: address })
    assert.equal(toolListing.ok, true)
    const ids = toolListing.listing.items.filter(item => item.kind === 'file').map(item => item.id)
    const toolBad = await downloadTool.execute({ selectionId: toolListing.selectionId, ids: [ids[0], 'bad'] })
    assert.equal(toolBad.errorCode, invalid.body.code, 'tool and UI share selection errors')
    const batch = await downloadTool.execute({ selectionId: toolListing.selectionId, ids, dir: path.join(tmpRoot, 'selected'), wait: true })
    assert.equal(batch.ok, true, JSON.stringify(batch))
    assert.equal(batch.count, 2)
    assert.ok(batch.tasks.every(task => task.status === 'completed'), 'all chosen files use the existing engine')
    /* +1 selected file, +1 folder container, +3 files inside it, +2 batch files */
    assert.equal((await request('GET', '?action=state')).body.tasks.length, before + 7)
  } finally {
    fixture.closeAllConnections()
    await new Promise(resolve => fixture.close(resolve))
  }
  console.log('ok api: state/settings persistence, source override removal, resolve, single/multi selected queue, HTTP/tool parity, errors, tools and status/control')
} finally {
  for (const dispose of disposers.reverse()) await dispose()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await fsp.rm(tmpRoot, { recursive: true, force: true })
}
