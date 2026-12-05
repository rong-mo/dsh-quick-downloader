/**
 * Browser-half smoke test without a browser. Uses a small persistent React
 * hook stub and the real module/locale/slot entry; no HTML or visual preview.
 * Run: node tests/client.smoke.test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.join(root, '..', 'client.js'), 'utf8')

/* Persistent hooks let handlers be exercised across real component renders. */
let rendering = null
const renderers = []
const sameDeps = (a, b) => !!a && !!b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
function getHook(kind, initial) {
  assert.ok(rendering, 'hooks must run inside the settings component')
  const index = rendering.cursor++
  if (!rendering.hooks[index]) rendering.hooks[index] = { kind, value: initial() }
  assert.equal(rendering.hooks[index].kind, kind, 'hook order must remain stable')
  return rendering.hooks[index]
}
function createElement(type, props, ...children) {
  return { type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } }
}
const React = {
  createElement,
  useState(initial) {
    const runner = rendering
    const hook = getHook('state', () => typeof initial === 'function' ? initial() : initial)
    if (!hook.set) hook.set = (value) => {
      if (!runner.mounted) { runner.lateWrites += 1; return }
      hook.value = typeof value === 'function' ? value(hook.value) : value
    }
    return [hook.value, hook.set]
  },
  useRef(value) { return getHook('ref', () => ({ current: value })).value },
  useCallback(fn, deps) {
    const hook = getHook('callback', () => fn)
    if (!sameDeps(hook.deps, deps)) { hook.value = fn; hook.deps = deps }
    return hook.value
  },
  useEffect(fn, deps) {
    const hook = getHook('effect', () => null)
    if (!sameDeps(hook.deps, deps)) {
      hook.deps = deps
      hook.fn = fn
      rendering.pending.add(hook)
    }
  },
}
function createRenderer(component, props) {
  const runner = {
    hooks: [], cursor: 0, pending: new Set(), mounted: true, lateWrites: 0, tree: null, props,
    render() {
      assert.ok(this.mounted)
      rendering = this
      this.cursor = 0
      try { this.tree = component(this.props); return this.tree } finally { rendering = null }
    },
    flushEffects() {
      for (const hook of [...this.pending]) {
        this.pending.delete(hook)
        if (typeof hook.cleanup === 'function') hook.cleanup()
        hook.cleanup = hook.fn()
      }
    },
    async settle() {
      /* Drain bounded microtasks, not real timers or a network poll. */
      for (let index = 0; index < 12; index += 1) {
        await Promise.resolve()
        if (this.mounted) { this.render(); this.flushEffects() }
      }
    },
    unmount() {
      if (!this.mounted) return
      this.mounted = false
      for (const hook of this.hooks) if (typeof hook.cleanup === 'function') hook.cleanup()
      this.pending.clear()
    },
  }
  renderers.push(runner)
  runner.render()
  return runner
}

let captured = null
const previousWindow = globalThis.window
const previousFetch = globalThis.fetch
const previousInterval = globalThis.setInterval
const previousClear = globalThis.clearInterval
const intervals = new Set()
let timerId = 0
/* No real pollers are created by the hook effects. */
globalThis.setInterval = () => { const id = ++timerId; intervals.add(id); return id }
globalThis.clearInterval = (id) => intervals.delete(id)
globalThis.window = { __ModuleLoader__: { load(definition) { captured = definition } } }

const moduleUrl = pathToFileURL(path.join(root, '..', 'client.js')).href + '?t=' + Date.now()
await import(moduleUrl)
assert.ok(captured, 'client.js must call the module loader')
assert.equal(captured.id, 'dsh-quick-downloader')
const plugin = captured.factory((id) => {
  if (id === 'react') return React
  throw new Error('unexpected module ' + id)
})
assert.equal(typeof plugin.apply, 'function')
assert.deepEqual(plugin.inject, ['slots', 'locale'])

const dictionaries = new Map()
const registrations = []
let injectedSlot = null
const ctx = {
  locale: {
    bind: (ns) => (key) => (dictionaries.get(ns)?.zh || {})[key] || key,
    register: (ns, dict) => { dictionaries.set(ns, dict); return () => dictionaries.delete(ns) },
  },
  slots: {
    inject: (slot, callback) => { injectedSlot = slot; callback(); return () => {} },
    register: (options, component) => { registrations.push({ options, component }); return () => {} },
  },
  effect: (factory) => factory(),
}
plugin.apply(ctx)
assert.equal(injectedSlot, 'settings.section')
assert.equal(registrations.length, 1)
const { options, component } = registrations[0]
assert.equal(options.name, 'settings.section')
assert.equal(options.id, 'dsh-quick-downloader')
assert.equal(options.order, 33)
assert.equal(typeof options.label, 'function')
const bundle = dictionaries.get('dshQuickDownloader')
assert.ok(bundle?.zh && bundle?.en, 'both language dictionaries are required')
const zh = bundle.zh
const translations = []
const translate = (language) => (key, params = {}) => {
  translations.push({ key, params })
  return (bundle[language][key] || key).replace(/\{(\w+)\}/g, (match, name) => Object.hasOwn(params, name) ? String(params[name]) : match)
}

/* Expand only stateless real components, never construct a DOM/mock page. */
function visit(node, onNode, onText) {
  if (node === null || node === undefined || node === false) return
  if (typeof node === 'string' || typeof node === 'number') { onText?.(String(node)); return }
  if (Array.isArray(node)) { node.forEach((item) => visit(item, onNode, onText)); return }
  if (typeof node !== 'object' || !node.props) return
  onNode?.(node)
  if (typeof node.type === 'function' && ['Toggle', 'Pill', 'FileSelection', 'FancyProgress'].includes(node.type.name)) {
    visit(node.type(node.props), onNode, onText)
  } else visit(node.props.children, onNode, onText)
}
const nodes = (tree) => { const result = []; visit(tree, (node) => result.push(node)); return result }
const texts = (tree) => { const result = []; visit(tree, null, (text) => result.push(text)); return result }
const text = (tree) => texts(tree).join(' ')
const findNode = (tree, predicate) => {
  const node = nodes(tree).find(predicate)
  assert.ok(node, 'expected control was not rendered')
  return node
}
const form = (runner) => findNode(runner.tree, (node) => node.props['data-download-form'])
const field = (runner, name) => findNode(form(runner), (node) => node.props['data-download-field'] === name)
const start = (runner) => findNode(form(runner), (node) => node.props['data-download-start'])
const download = (runner) => findNode(form(runner), (node) => node.props['data-download-selected'])
const button = (runner, label) => findNode(form(runner), (node) => node.type === 'button' && text(node) === label)
const fileInputs = (runner) => nodes(form(runner)).filter((node) => node.props['data-resolve-file'])
const chosenIds = (runner) => fileInputs(runner).filter((node) => node.props.checked).map((node) => node.props.value)
const editField = (runner, name, value) => { field(runner, name).props.onChange({ target: { value } }); runner.render() }
const choose = (runner, id, checked = true) => {
  findNode(form(runner), (node) => node.props['data-resolve-file'] === id).props.onChange({ target: { checked } })
  runner.render()
}
function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const hostSettings = {
  connections: 16, maxTasks: 2, timeoutSeconds: 20, timeoutRetries: 3, timeoutMode: 'auto',
  source: 'auto', takeover: true, proxyMode: 'auto', proxy: '', trustCa: true,
  fixSource: true, removeAfterInstall: false, dir: '/downloads',
}
let hostState = { ok: true, ...hostSettings, tasks: [], installs: [] }
const requests = []
/* Which picking interaction the stubbed Host reports; tests flip this. */
let pickerKind = null
const baseHandler = (action, payload) => {
  if (action === 'state') return hostState
  if (action === 'capability') return { ok: true, directoryPicker: pickerKind === null ? null : { kind: pickerKind } }
  if (action === 'pickDirectory') {
    if (pickerKind !== 'native') return { ok: false, code: 'PICKER_UNAVAILABLE', params: { mode: pickerKind || 'none' } }
    return { ok: true, path: '/system/picked' }
  }
  if (action === 'browse') return { ok: true, path: '/downloads', parent: '/', roots: ['/'], dirs: [], writable: true }
  if (action === 'settings') {
    const { action: ignored, ...settings } = payload
    const saved = { ...hostSettings, ...settings, dir: settings.dir || hostSettings.dir }
    hostState = { ...hostState, ...saved }
    return { ok: true, settings: saved }
  }
  throw new Error('unexpected API action ' + action)
}
let handler = baseHandler
globalThis.fetch = async (url, options = {}) => {
  assert.ok(String(url).startsWith('/dsh-quick-downloader/api'), 'smoke must not access a remote website')
  const payload = options.method === 'POST'
    ? JSON.parse(options.body)
    : Object.fromEntries(new URL(url, 'https://stub.invalid').searchParams)
  requests.push(payload)
  const result = await handler(payload.action, payload)
  return { status: result.ok === false ? 400 : 200, json: async () => result }
}
const calls = (action) => requests.filter((request) => request.action === action)
const reset = () => { requests.length = 0; handler = baseHandler; pickerKind = null; hostState = { ok: true, ...hostSettings, tasks: [], installs: [] } }
async function mount(language = 'zh') {
  const runner = createRenderer(component, { t: translate(language) })
  runner.flushEffects()
  await runner.settle()
  return runner
}
function listing(selectionId, url, items, extra = {}) {
  return { ok: true, selectionId, listing: { type: 'github', url, title: selectionId, items, parentUrl: null, views: [], warnings: [], truncated: false, nextUrl: null, ...extra } }
}
function direct(url = 'https://files.example/a.bin') {
  return listing('direct', url, [{ id: 'direct-file', name: 'a.bin', url, kind: 'file', size: 0, source: 'files.example' }], { type: 'direct' })
}
function added(ids) {
  const tasks = ids.map((id) => ({ id: 'task-' + id, filename: id + '.bin', url: 'https://files.example/' + id, status: 'queued', connections: 16, total: 0, done: 0 }))
  hostState = { ...hostState, tasks: [...hostState.tasks, ...tasks] }
  return { ok: true, tasks, count: tasks.length }
}
const repoUrl = 'https://github.com/owner/repo'
const dirUrl = repoUrl + '/tree/main/src'
const releaseUrl = repoUrl + '/releases'
const nextUrl = 'https://files.example/list?page=2'
const views = [{ id: 'files', url: repoUrl }, { id: 'releases', url: releaseUrl }]
const repo = listing('repo-list', repoUrl, [
  { id: 'dir', name: 'src', path: 'src/', url: dirUrl, kind: 'directory', source: 'GitHub', group: 'Repository files' },
  { id: 'a', name: 'zero-byte.bin', path: 'build/zero-byte.bin', url: 'https://files.example/a', kind: 'file', size: 0, source: 'GitHub', group: 'Repository files' },
  { id: 'b', name: 'unknown-size.zip', path: 'build/unknown-size.zip', url: 'https://files.example/b', kind: 'file', source: 'GitHub', group: 'Repository files' },
], { views, nextUrl, truncated: true, warnings: [{ code: 'RESOLVE_LIMIT', params: { limit: 3 } }] })
const child = listing('child-list', dirUrl, [
  { id: 'child', name: 'child.lua', path: 'src/child.lua', url: 'https://files.example/child.lua', kind: 'file', size: 123, source: 'GitHub' },
], { parentUrl: repoUrl, views })
const releases = listing('release-list', releaseUrl, [
  { id: 'r2', name: 'release-two.zip', path: 'release-two.zip', url: 'https://files.example/r2', kind: 'file', size: 2048, source: 'GitHub Releases', group: 'v2.0.0' },
  { id: 'r1', name: 'release-one.zip', path: 'release-one.zip', url: 'https://files.example/r1', kind: 'file', size: 1024, source: 'GitHub Releases', group: 'v1.0.0' },
], { parentUrl: repoUrl, views })
const nextPage = listing('next-page', nextUrl, [{ id: 'next', name: 'next.zip', url: 'https://files.example/next', kind: 'file', size: null, source: 'Public page' }], { type: 'page' })
const fixtures = new Map([[repoUrl, repo], [dirUrl, child], [releaseUrl, releases], [nextUrl, nextPage]])

try {
  /* Every literal/dynamic UI key and every Host error is bilingual. */
  const usedKeys = [...new Set([...source.matchAll(/t\('([^']+)'\)/g)].map((match) => match[1]))]
  const { ERROR_MESSAGES } = await import('../errors.js')
  const keys = [...usedKeys, ...Object.keys(ERROR_MESSAGES).map((code) => 'err.' + code)]
  for (const phase of ['queued', 'checking', 'resolving', 'downloading', 'verifying', 'removing', 'installing', 'restoring', 'done', 'failed']) keys.push('install.phase.' + phase)
  for (const name of ['multiple', 'single', 'view.files', 'view.releases']) keys.push('files.' + name)
  for (const code of ['RESOLVE_EMPTY', 'RESOLVE_LIMIT', 'RESOLVE_TIMEOUT', 'RESOLVE_GITHUB_AUTH', 'RESOLVE_RATE_LIMIT', 'SELECTION_EXPIRED', 'SELECTION_INVALID']) keys.push('err.' + code)
  for (const key of keys) for (const language of ['zh', 'en']) assert.ok(bundle[language][key], language + ' dictionary is missing ' + key)
  assert.ok(!source.includes('sourceAddress'), 'no source-address dictionary, state, initialization, request or input may remain')
  for (const language of ['zh', 'en']) {
    assert.equal(bundle[language]['settings.sourceAddress'], undefined)
    assert.equal(bundle[language]['settings.sourceAddressHint'], undefined)
  }
  assert.ok(zh['settings.fixSourceHint'].includes('本次安装的真实远程来源'))
  assert.ok(zh['settings.fixSourceHint'].includes('无需手填'))
  assert.ok(bundle.en['settings.fixSourceHint'].includes('no manual address'))
  assert.ok(!/URL\.(?:canParse|parse)\s*\(/.test(source), 'WebView 116 must not use newer static URL APIs')

  /* The initial tree preserves the original section and source sliding switch. */
  reset()
  for (const language of ['zh', 'en']) {
    const runner = createRenderer(component, { t: translate(language) })
    for (const key of ['page.title', 'settings.title', 'form.title', 'form.start', 'install.title', 'tasks.title', 'tasks.empty']) assert.ok(texts(runner.tree).includes(bundle[language][key]), 'initial tree is missing ' + key)
    const fixToggle = findNode(runner.tree, (node) => node.type.name === 'Toggle' && node.props.label === bundle[language]['settings.fixSource'])
    assert.equal(fixToggle.props.checked, true, 'fixSource defaults on')
    assert.equal(start(runner).props.disabled, true, 'empty URL cannot be submitted')
    assert.equal(nodes(form(runner)).some((node) => node.props['data-file-selection']), false)
    runner.unmount()
  }
  const saved = await mount()
  /* The status line occupies its row before any save: inserting it later used to
     shift every card below and read as the whole page jumping on save. */
  const statusBefore = findNode(saved.tree, (node) => node.props['data-settings-status'])
  assert.ok(statusBefore, 'the status line must render before the first save')
  await findNode(saved.tree, (node) => node.type === 'button' && text(node) === zh['settings.save']).props.onClick()
  await saved.settle()
  assert.equal(calls('settings')[0].fixSource, true)
  assert.ok(!Object.hasOwn(calls('settings')[0], 'sourceAddress'), 'source address must not reach settings API')
  const statusAfter = findNode(saved.tree, (node) => node.props['data-settings-status'])
  assert.equal(statusAfter.props.style.minHeight, '18px', 'the status row keeps its height so saving cannot shift the page')
  assert.equal(text(statusAfter), zh['settings.saved'], 'the saved notice survives the refresh that follows it')
  saved.unmount()

  /* No switch may change the document's node count: the removal note used to be
     a `? : null` row, so flipping its switch inserted a line and pushed every
     card below it down mid-click. Ride all four combinations of the two switches
     that decide that note and demand an identical tree shape throughout. */
  reset()
  const stable = await mount()
  const shape = (tree) => {
    const acc = { elements: 0, texts: 0 }
    visit(tree, (node) => { if (typeof node.type !== 'function' || node.type.name !== 'Toggle') acc.elements += 1 }, () => { acc.texts += 1 })
    return acc
  }
  const toggleOf = (label) => findNode(stable.tree, (node) => node.type.name === 'Toggle' && node.props.label === label)
  const noteText = () => text(findNode(stable.tree, (node) => node.props['data-remove-note']))
  const shapes = []
  const seen = []
  for (const [remove, fix] of [[false, true], [true, true], [true, false], [false, false]]) {
    toggleOf(zh['settings.removeAfterInstall']).props.onChange(remove)
    stable.render()
    toggleOf(zh['settings.fixSource']).props.onChange(fix)
    stable.render()
    shapes.push(shape(stable.tree))
    seen.push(noteText())
    assert.ok(noteText().length > 0, 'the note keeps a visible explanation in every state')
    assert.equal(findNode(stable.tree, (node) => node.props['data-remove-note']).props.style.minHeight, '38px')
  }
  assert.equal(new Set(shapes.map((s) => s.elements)).size, 1, 'no switch may add or remove an element')
  assert.equal(new Set(shapes.map((s) => s.texts)).size, 1, 'no switch may add or remove a text node')
  assert.equal(seen[1], zh['settings.removeAfterInstallWarn'], 'removal with source correction explains it stays updatable')
  assert.equal(seen[2], zh['settings.removeAfterInstallWarnNoFix'], 'removal without source correction warns about the npm fallback')
  const save2 = findNode(stable.tree, (node) => node.type === 'button' && text(node) === zh['settings.save'])
  const beforeSave = shape(stable.tree)
  await save2.props.onClick()
  await stable.settle()
  assert.deepEqual(shape(stable.tree), beforeSave, 'saving must not change the tree shape either')
  stable.unmount()

  /* Invalid protocols remain BAD_URL, shown inside the download card. */
  reset()
  const bad = await mount()
  editField(bad, 'url', 'ftp://files.example/a.zip')
  await start(bad).props.onClick()
  bad.render()
  assert.equal(calls('resolve').length, 0)
  assert.equal(text(findNode(form(bad), (node) => node.props.role === 'alert')), zh['err.BAD_URL'])
  editField(bad, 'url', 'https://')
  await start(bad).props.onClick()
  bad.render()
  assert.equal(calls('resolve').length, 0)
  bad.unmount()

  /* Direct downloads resolve once, then queue exactly the unique ID. */
  reset()
  const fast = await mount()
  const pendingResolve = deferred()
  handler = (action, payload) => action === 'resolve' ? pendingResolve.promise : action === 'downloadSelected' ? added(payload.ids) : baseHandler(action, payload)
  editField(fast, 'url', 'https://files.example/a.bin')
  editField(fast, 'dir', '/picked')
  editField(fast, 'filename', 'renamed.bin')
  const fastStart = start(fast)
  const fastWork = fastStart.props.onClick()
  fast.render()
  assert.equal(text(start(fast)), zh['form.resolving'])
  assert.equal(start(fast).props.disabled, true)
  await fastStart.props.onClick()
  field(fast, 'url').props.onKeyDown({ key: 'Enter', preventDefault() {} })
  assert.equal(calls('resolve').length, 1, 'ref lock prevents duplicate clicks/Enter before state commits')
  assert.deepEqual(calls('resolve')[0], { action: 'resolve', url: 'https://files.example/a.bin', expand: true }, 'a folder-capable address asks for folder expansion')
  pendingResolve.resolve(direct())
  await fastWork
  await fast.settle()
  assert.deepEqual(calls('downloadSelected')[0], { action: 'downloadSelected', selectionId: 'direct', ids: ['direct-file'], dir: '/picked', filename: 'renamed.bin' })
  assert.equal(calls('add').length, 0, 'old add endpoint must not be used by the form')
  assert.equal(field(fast, 'url').props.value, '')
  assert.equal(field(fast, 'filename').props.value, '')
  assert.equal(field(fast, 'dir').props.value, '/picked')
  assert.ok(text(form(fast)).includes('已加入下载队列：1 个任务。'))
  assert.equal(nodes(fast.tree).filter((node) => node.props['data-download-task']).length, 1)
  fast.unmount()

  /* Repository selection, safe batch names, retry and navigation. */
  reset()
  const picker = await mount()
  handler = (action, payload) => action === 'resolve' ? fixtures.get(payload.url) : action === 'downloadSelected' ? added(payload.ids) : baseHandler(action, payload)
  editField(picker, 'url', repoUrl)
  await start(picker).props.onClick()
  picker.render()
  assert.equal(calls('downloadSelected').length, 0, 'a repository never downloads automatically')
  assert.deepEqual(chosenIds(picker), [])
  assert.equal(download(picker).props.disabled, true)
  assert.equal(text(download(picker)), '下载选中（0）')
  assert.ok(fileInputs(picker).every((node) => node.props.type === 'checkbox'))
  for (const expected of ['zero-byte.bin', '路径：build/zero-byte.bin', '大小：0 B', '大小：大小未知', '来源：GitHub', 'Repository files']) assert.ok(text(form(picker)).includes(expected), 'file metadata missing ' + expected)
  assert.ok(text(form(picker)).includes(zh['err.RESOLVE_LIMIT']))
  assert.ok(translations.some((call) => call.key === 'err.RESOLVE_LIMIT' && call.params.limit === 3), 'warning params must be forwarded')
  assert.ok(!text(form(picker)).includes('{limit}'))
  assert.equal(fileInputs(picker).some((node) => node.props.value === 'dir'), false, 'directories cannot be selected')
  button(picker, zh['files.all']).props.onClick()
  picker.render()
  assert.deepEqual(chosenIds(picker), ['a', 'b'], 'select-all includes visible files only')
  assert.equal(field(picker, 'filename').props.disabled, true)
  button(picker, zh['files.clear']).props.onClick()
  picker.render()
  assert.deepEqual(chosenIds(picker), [])
  await download(picker).props.onClick()
  assert.equal(calls('downloadSelected').length, 0, 'empty selection must not send a request')
  button(picker, zh['files.single']).props.onClick()
  picker.render()
  assert.ok(fileInputs(picker).every((node) => node.props.type === 'radio'))
  assert.ok(nodes(form(picker)).some((node) => node.props.role === 'radiogroup'))
  assert.equal(nodes(form(picker)).some((node) => node.type === 'button' && text(node) === zh['files.all']), false)
  choose(picker, 'a')
  choose(picker, 'b')
  assert.deepEqual(chosenIds(picker), ['b'], 'single mode replaces the old choice')
  assert.equal(field(picker, 'filename').props.disabled, false)
  editField(picker, 'filename', 'single.zip')
  await download(picker).props.onClick()
  await picker.settle()
  assert.deepEqual(calls('downloadSelected')[0].ids, ['b'])
  assert.equal(calls('downloadSelected')[0].filename, 'single.zip')
  assert.deepEqual(chosenIds(picker), [])
  button(picker, zh['files.multiple']).props.onClick()
  picker.render()
  choose(picker, 'a')
  editField(picker, 'filename', 'must-not-rename-batch.zip')
  choose(picker, 'b')
  assert.equal(field(picker, 'filename').props.disabled, true)
  assert.ok(text(form(picker)).includes(zh['form.filenameSingleHint']))
  const pendingBatch = deferred()
  handler = (action, payload) => action === 'downloadSelected' ? pendingBatch.promise : baseHandler(action, payload)
  const batchButton = download(picker)
  const batchWork = batchButton.props.onClick()
  picker.render()
  assert.equal(download(picker).props.disabled, true)
  assert.equal(start(picker).props.disabled, true)
  assert.equal(text(download(picker)), zh['files.adding'])
  assert.ok(fileInputs(picker).every((node) => node.props.disabled))
  await batchButton.props.onClick()
  assert.equal(calls('downloadSelected').length, 2, 'one single + one batch, never a duplicate batch')
  assert.ok(!Object.hasOwn(calls('downloadSelected')[1], 'filename'), 'batch filenames must not be overwritten')
  editField(picker, 'url', 'https://must-not-change.invalid/')
  assert.equal(field(picker, 'url').props.value, repoUrl, 'an already-submitted queue request cannot be invalidated by disabled inputs')
  pendingBatch.resolve({ ok: false, code: 'NETWORK' })
  await batchWork
  picker.render()
  assert.deepEqual(chosenIds(picker), ['a', 'b'], 'failed action preserves the choice')
  assert.equal(field(picker, 'filename').props.value, 'must-not-rename-batch.zip')
  assert.equal(text(findNode(form(picker), (node) => node.props.role === 'alert')), zh['err.NETWORK'])
  assert.equal(download(picker).props.disabled, false)
  handler = (action, payload) => action === 'resolve' ? fixtures.get(payload.url) : action === 'downloadSelected' ? added(payload.ids) : baseHandler(action, payload)
  await download(picker).props.onClick()
  await picker.settle()
  assert.deepEqual(calls('downloadSelected')[2].ids, ['a', 'b'])
  assert.ok(!Object.hasOwn(calls('downloadSelected')[2], 'filename'))
  assert.deepEqual(chosenIds(picker), [], 'successful batch clears the choice but keeps the list for further browsing')
  assert.ok(text(form(picker)).includes('已加入下载队列：2 个任务。'))
  choose(picker, 'a')
  await findNode(form(picker), (node) => node.props['data-resolve-directory'] === 'dir').props.onClick()
  picker.render()
  assert.equal(calls('resolve').at(-1).url, dirUrl)
  assert.equal(field(picker, 'url').props.value, dirUrl)
  assert.deepEqual(chosenIds(picker), [], 'directory navigation resets the selection')
  assert.equal(calls('downloadSelected').length, 3, 'one-file directories still require selection')
  choose(picker, 'child')
  await button(picker, zh['files.view.releases']).props.onClick()
  picker.render()
  assert.equal(calls('resolve').at(-1).url, releaseUrl)
  assert.deepEqual(chosenIds(picker), [])
  for (const expected of ['v2.0.0', 'v1.0.0', '来源：GitHub Releases']) assert.ok(text(form(picker)).includes(expected), 'release metadata missing ' + expected)
  choose(picker, 'r2')
  await button(picker, zh['files.parent']).props.onClick()
  picker.render()
  assert.equal(calls('resolve').at(-1).url, repoUrl)
  assert.deepEqual(chosenIds(picker), [])
  choose(picker, 'b')
  await button(picker, zh['files.next']).props.onClick()
  picker.render()
  assert.equal(calls('resolve').at(-1).url, nextUrl)
  assert.deepEqual(chosenIds(picker), [])
  assert.equal(calls('downloadSelected').length, 3, 'one-file pages also require selection')
  picker.props.t = translate('en')
  picker.render()
  assert.ok(text(form(picker)).includes('Choose files to download'))
  assert.ok(text(form(picker)).includes('Size: Unknown size'))
  picker.unmount()

  /* A failed automatic direct action offers the same selection for retry. */
  reset()
  const directRetry = await mount()
  handler = (action, payload) => action === 'resolve' ? direct() : action === 'downloadSelected' ? { ok: false, code: 'SELECTION_EXPIRED' } : baseHandler(action, payload)
  editField(directRetry, 'url', 'https://files.example/a.bin')
  await start(directRetry).props.onClick()
  directRetry.render()
  assert.deepEqual(chosenIds(directRetry), ['direct-file'])
  assert.equal(field(directRetry, 'url').props.value, 'https://files.example/a.bin')
  assert.equal(text(findNode(form(directRetry), (node) => node.props.role === 'alert')), zh['err.SELECTION_EXPIRED'])
  handler = (action, payload) => action === 'downloadSelected' ? added(payload.ids) : baseHandler(action, payload)
  await download(directRetry).props.onClick()
  await directRetry.settle()
  assert.equal(field(directRetry, 'url').props.value, '')
  directRetry.unmount()

  /* Editing the address invalidates both the old list and an old direct reply. */
  reset()
  const racing = await mount()
  const oldReply = deferred()
  const oldUrl = 'https://files.example/old.bin'
  handler = (action, payload) => action === 'resolve' ? payload.url === oldUrl ? oldReply.promise : child : baseHandler(action, payload)
  editField(racing, 'url', oldUrl)
  const oldWork = start(racing).props.onClick()
  racing.render()
  editField(racing, 'url', dirUrl)
  assert.equal(start(racing).props.disabled, false)
  await start(racing).props.onClick()
  racing.render()
  assert.ok(text(form(racing)).includes('child-list'))
  oldReply.resolve(direct(oldUrl))
  await oldWork
  racing.render()
  assert.equal(field(racing, 'url').props.value, dirUrl)
  assert.ok(text(form(racing)).includes('child-list'), 'old reply must not replace the latest listing')
  assert.equal(calls('downloadSelected').length, 0, 'stale direct replies must not auto-download')
  for (const name of ['dir', 'filename']) {
    const reply = deferred()
    handler = (action, payload) => action === 'resolve' ? reply.promise : baseHandler(action, payload)
    editField(racing, 'url', oldUrl)
    const work = start(racing).props.onClick()
    racing.render()
    editField(racing, name, name === 'dir' ? '/new-destination' : 'new-name.bin')
    reply.resolve(direct(oldUrl))
    await work
    racing.render()
    assert.equal(nodes(form(racing)).some((node) => node.props['data-file-selection']), false, name + ' edits must invalidate pending resolution')
    assert.equal(calls('downloadSelected').length, 0)
    assert.equal(start(racing).props.disabled, false)
  }
  const pickerReply = deferred()
  handler = (action, payload) => action === 'resolve' ? pickerReply.promise : baseHandler(action, payload)
  const pickerWork = start(racing).props.onClick()
  racing.render()
  button(racing, zh['form.choose']).props.onClick()
  racing.render()
  findNode(racing.tree, (node) => node.type.name === 'DirectoryPicker').props.onPick('/picker-destination')
  racing.render()
  pickerReply.resolve(direct(oldUrl))
  await pickerWork
  racing.render()
  assert.equal(field(racing, 'dir').props.value, '/picker-destination')
  assert.equal(calls('downloadSelected').length, 0)
  racing.unmount()

  /* Parse errors stay local and late replies must not write after unmount. */
  reset()
  const failed = await mount()
  handler = (action, payload) => action === 'resolve' ? { ok: false, code: 'RESOLVE_TIMEOUT', params: { seconds: 10 } } : baseHandler(action, payload)
  editField(failed, 'url', repoUrl)
  await start(failed).props.onClick()
  failed.render()
  assert.equal(text(findNode(form(failed), (node) => node.props.role === 'alert')), zh['err.RESOLVE_TIMEOUT'])
  assert.equal(start(failed).props.disabled, false)
  failed.unmount()
  const gone = await mount()
  const goneReply = deferred()
  handler = (action, payload) => action === 'resolve' ? goneReply.promise : baseHandler(action, payload)
  editField(gone, 'url', oldUrl)
  const goneWork = start(gone).props.onClick()
  gone.unmount()
  goneReply.resolve(direct(oldUrl))
  await goneWork
  assert.equal(gone.lateWrites, 0, 'resolve cleanup must prevent state writes after unmount')
  assert.equal(calls('downloadSelected').length, 0)
  const pollReply = deferred()
  handler = (action, payload) => action === 'state' ? pollReply.promise : baseHandler(action, payload)
  const pollGone = createRenderer(component, { t: translate('zh') })
  pollGone.flushEffects()
  pollGone.unmount()
  pollReply.resolve(hostState)
  await pollGone.settle()
  assert.equal(pollGone.lateWrites, 0, 'polling response must not write after unmount either')

  /* Preserve the prior component-owned progress effect and settings switches. */
  for (const needle of ['FancyProgress', 'linear-gradient', 'progressbar', '? visualFx']) assert.ok(source.includes(needle), 'client.js must contain ' + needle)
  assert.ok(!source.includes('setVisualFx'))
  assert.ok(source.includes('state.visualFx === true'))
  assert.ok(!/visualFx[\s\S]{0,400}?engine\.settings/.test(source))
  assert.ok(source.includes('function Toggle('))
  assert.ok(source.includes("role: 'switch'"))
  assert.ok(source.includes('settings.removeAfterInstallWarnNoFix'))
  /* The removal note is a fixed slot, not a conditional row: rendering it only
     while the switch was on inserted a line and shifted every card below it.
     Its colour is what varies, so the regex pins the condition to the values. */
  assert.ok(/removeAfterInstall\s*&&\s*!fixSource[\s\S]{0,120}?'var\(--dsw-alias-state-warn-primary\)'/.test(source), 'the note warns only when removal can lose the source')
  const fileComponent = source.slice(source.indexOf('function FileSelection('), source.indexOf('/* -------------------------------------------------------------- section */'))
  assert.ok(!/#(?:[a-f\d]{3}|[a-f\d]{6})\b|rgba?\(|hsla?\(/i.test(fileComponent), 'new file UI must use theme tokens rather than fixed colors')
  assert.ok(!source.includes('@deepseek-ai/dsh-client-ui-primitives'))
  assert.ok(renderers.every((runner) => runner.lateWrites === 0))

  /* The directory seam is either an OS chooser or in-app browsing, never both.
     A "choose folder" button therefore has to promise what it will actually do,
     and must fall back to our own picker instead of calling a verb the composed
     backend cannot serve (`directory-picker/unavailable`). */
  for (const [kind, expected] of [['native', zh['picker.system']], ['browse', zh['form.choose']]]) {
    reset()
    pickerKind = kind
    const runner = await mount()
    const pick = findNode(runner.tree, (node) => node.props['data-pick-directory'] === 'default')
    assert.equal(text(pick), expected, kind + ' composition must label the button for what it does')
    await pick.props.onClick()
    await runner.settle()
    if (kind === 'native') {
      assert.equal(calls('pickDirectory').length, 1, 'a native composition uses the system dialog')
      assert.equal(calls('browse').length, 0)
      assert.equal(nodes(runner.tree).some((node) => node.type.name === 'DirectoryPicker'), false, 'no custom dialog over a system one')
      assert.equal(calls('settings').length, 0, 'picking a folder alone never saves settings')
    } else {
      assert.equal(calls('pickDirectory').length, 0, 'a browse composition must not call an unsupported verb')
      assert.ok(nodes(runner.tree).some((node) => node.type.name === 'DirectoryPicker'), 'browse falls back to the in-app picker')
    }
    runner.unmount()
  }
  console.log('ok client smoke: slot/order, bilingual locales, source removal, direct fast path, checkbox/radio selection, batch/retry/navigation, request races, layout stability and picker compositions')
} finally {
  for (const runner of renderers) runner.unmount()
  assert.equal(intervals.size, 0, 'every stub polling interval must be disposed')
  globalThis.fetch = previousFetch
  globalThis.setInterval = previousInterval
  globalThis.clearInterval = previousClear
  if (previousWindow === undefined) delete globalThis.window
  else globalThis.window = previousWindow
}
