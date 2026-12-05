/**
 * 下载地址解析 / Download address resolution.
 * Pure Node HTTP: never executes a page's scripts, clones a repository, writes
 * a file, or recursively visits directories. All requests use fetchImpl.
 */
import { createHash } from 'node:crypto'
import { DownloadError, errorFromUnknown, httpError } from './errors.js'

const DEFAULT_TIMEOUT_MS = 12000
const MAX_ITEMS = 500
const MAX_BODY_BYTES = 2 * 1024 * 1024
const SNIFF_BYTES = 4096
const RELEASES_PER_PAGE = 30
const MAX_REF_PROBES = 16
const API_HEADERS = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' }

function webUrl(raw, base) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 16384 || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new DownloadError('BAD_URL')
  }
  const text = raw.trim()
  if (!base && !/^https?:\/\//i.test(text)) throw new DownloadError('BAD_URL')
  let url
  try { url = new URL(text, base) } catch { throw new DownloadError('BAD_URL') }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
    throw new DownloadError('BAD_URL')
  }
  url.hash = ''
  return url
}

function optionalUrl(raw, base) {
  try { return webUrl(raw, base).href } catch { return null }
}

function positive(value, fallback, maximum) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 1 ? Math.min(maximum, Math.floor(number)) : fallback
}

function abortReason(signal) {
  if (signal?.reason !== undefined) return signal.reason
  return Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
}

// Cleanup is deliberately not awaited: even an injected cancel() may never
// settle. Rejections are observed, and no cleanup can extend the hard deadline.
function disposeBody(response) {
  try { Promise.resolve(response?.body?.cancel?.()).catch(() => {}) } catch { /* locked/already closed */ }
}

function contextFor(options) {
  const timeoutMs = positive(options.timeoutMs, DEFAULT_TIMEOUT_MS, 120000)
  const maxItems = positive(options.maxItems, MAX_ITEMS, MAX_ITEMS)
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  if (typeof fetchImpl !== 'function') throw errorFromUnknown(new Error('fetch is unavailable'), 'NETWORK')
  const controller = new AbortController()
  const responses = new Set()
  let interrupted = false
  let reason
  let closed = false
  let rejectStop
  const stopped = new Promise((_, reject) => { rejectStop = reject })
  stopped.catch(() => {})
  const stop = (error) => {
    if (interrupted || closed) return
    interrupted = true
    reason = error
    rejectStop(error)
    controller.abort(error)
  }
  const onAbort = () => stop(abortReason(options.signal))
  const timer = setTimeout(() => stop(new DownloadError('RESOLVE_TIMEOUT', { seconds: Math.ceil(timeoutMs / 1000) })), timeoutMs)
  options.signal?.addEventListener('abort', onAbort, { once: true })
  if (options.signal?.aborted) onAbort()
  return {
    maxItems,
    get interrupted() { return interrupted },
    get reason() { return reason },
    async wait(operation) {
      if (interrupted) throw reason
      const pending = Promise.resolve().then(operation)
      const value = await Promise.race([pending, stopped])
      if (interrupted) throw reason
      return value
    },
    async request(url, headers = {}) {
      return this.wait(() => Promise.resolve(fetchImpl(url, {
        method: 'GET', headers, signal: controller.signal, redirect: 'follow',
      })).then((response) => {
        if (!response || typeof response !== 'object') throw new Error('fetch returned no response')
        if (interrupted || closed) disposeBody(response)
        else responses.add(response)
        return response
      }))
    },
    close() {
      closed = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      for (const response of responses) disposeBody(response)
      responses.clear()
      if (!controller.signal.aborted) controller.abort(abortReason())
    },
  }
}

function header(response, name) {
  const headers = response?.headers
  if (typeof headers?.get === 'function') return String(headers.get(name) ?? '')
  const key = headers && Object.keys(headers).find((candidate) => candidate.toLowerCase() === name)
  return key ? String(headers[key] ?? '') : ''
}

function statusOf(response) {
  const status = Number(response?.status)
  return Number.isFinite(status) && status > 0 ? status : response?.ok ? 200 : 0
}

function declaredSize(response) {
  const range = /\/([0-9]+)$/.exec(header(response, 'content-range'))
  const raw = range ? range[1] : header(response, 'content-length')
  if (!/^\d+$/.test(raw)) return undefined
  const size = Number(raw)
  return Number.isSafeInteger(size) && size >= 0 ? size : undefined
}

function bodyLimit() { return new DownloadError('RESOLVE_LIMIT', { limit: '2 MiB' }) }
function empty(detail = '') { return new DownloadError('RESOLVE_EMPTY', {}, detail) }
function htmlMime(response) { return /^(?:text\/html|application\/xhtml\+xml)\b/i.test(header(response, 'content-type')) }
function htmlPrefix(bytes) {
  const text = bytes.toString('utf8').replace(/^\uFEFF/, '').trimStart().replace(/^<\?xml[^>]*>\s*/i, '')
  if (!text) return 'unknown'
  if (/^<(?:!doctype\s+html\b|html\b|head\b|body\b|title\b|a\b|pre\b|table\b|form\b|script\b|!--)/i.test(text)) return 'html'
  if (text[0] !== '<' || text.length >= 80) return 'direct'
  // A split '<ht' or XML preamble needs another chunk, not a false direct file.
  return 'unknown'
}

function asBytes(value) {
  if (typeof value === 'string') return Buffer.from(value)
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  throw new Error('Invalid response body chunk')
}

/** Read a small document, or stop after a file's first useful chunk. */
async function readBody(response, ctx, mode = 'document') {
  let document = mode === 'document' || htmlMime(response)
  if (document && declaredSize(response) > MAX_BODY_BYTES) throw bodyLimit()
  const body = response.body
  if (typeof body?.getReader !== 'function') {
    // Non-streaming fetch-compatible facades may supply text/json only. Native
    // Response (and the host proxy adapter) always use the bounded reader path.
    if (!document && header(response, 'content-type') && !/^(?:text\/|application\/(?:xml|json))/i.test(header(response, 'content-type'))) {
      return { bytes: Buffer.alloc(0), html: false }
    }
    let bytes
    if (typeof response.text === 'function') bytes = Buffer.from(String(await ctx.wait(() => response.text())))
    else if (typeof response.json === 'function') bytes = Buffer.from(JSON.stringify(await ctx.wait(() => response.json())))
    else bytes = Buffer.alloc(0)
    if (bytes.length > MAX_BODY_BYTES) throw bodyLimit()
    return { bytes, html: htmlMime(response) || htmlPrefix(bytes.subarray(0, SNIFF_BYTES)) === 'html' }
  }
  const reader = body.getReader()
  const chunks = []
  let count = 0
  let finished = false
  let detectedHtml = htmlMime(response)
  try {
    while (true) {
      const chunk = await ctx.wait(() => reader.read())
      if (chunk.done) { finished = true; break }
      const bytes = asBytes(chunk.value)
      if (!document) {
        const probe = Buffer.concat([...chunks, bytes.subarray(0, Math.max(0, SNIFF_BYTES - count))])
        const classification = htmlPrefix(probe)
        if (classification === 'html') { document = true; detectedHtml = true }
        else if (classification === 'direct') return { bytes: probe, html: false }
        else if (count + bytes.length >= SNIFF_BYTES) throw empty('The response has no identifiable file or HTML prefix')
      }
      if (count + bytes.length > MAX_BODY_BYTES) throw bodyLimit()
      chunks.push(bytes)
      count += bytes.length
    }
    const bytes = Buffer.concat(chunks, count)
    return { bytes, html: detectedHtml || htmlPrefix(bytes.subarray(0, SNIFF_BYTES)) === 'html' }
  } finally {
    if (!finished) {
      try { Promise.resolve(reader.cancel(ctx.interrupted ? ctx.reason : undefined)).catch(() => {}) } catch { /* best effort */ }
    }
    try { reader.releaseLock() } catch { /* an injected reader may refuse release */ }
  }
}

function filename(value) {
  return String(value ?? '').replace(/\\/g, '/').split('/').pop().replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 512)
}

function decoded(value) {
  try { return decodeURIComponent(value) } catch { return value }
}

function urlName(url) { return filename(decoded(new URL(url).pathname.split('/').pop() || '')) }
function dispositionName(response) {
  const value = header(response, 'content-disposition')
  const star = /filename\*\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(value)
  if (star) {
    const raw = (star[1] ?? star[2]).trim().replace(/^[^']*'[^']*'/, '')
    const name = filename(decoded(raw))
    if (name) return name
  }
  const plain = /filename\s*=\s*(?:"((?:\\.|[^"])*)"|([^;]+))/i.exec(value)
  return plain ? filename((plain[1] ?? plain[2]).replace(/\\"/g, '"')) : ''
}

function item(source, kind, name, url, extra = {}) {
  const identity = JSON.stringify([source, kind, url, extra.path ?? '', extra.group ?? ''])
  return { id: createHash('sha256').update(identity).digest('hex').slice(0, 32), name, url, kind, source, ...extra }
}

function result(type, url, title, items, parentUrl = null, views = [], truncated = false, nextUrl = null, limit = MAX_ITEMS) {
  return {
    type, url, title, items, parentUrl, views,
    warnings: truncated ? [{ code: 'RESOLVE_LIMIT', params: { limit } }] : [],
    truncated, nextUrl,
  }
}

function encodePath(value) { return value.split('/').map(encodeURIComponent).join('/') }
function repositoryPath(value) {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) return null
  if (value.startsWith('/') || value.split('/').some((part) => !part || part === '.' || part === '..')) return null
  return value
}

function githubRoute(url) {
  if (!['github.com', 'www.github.com'].includes(url.hostname.toLowerCase()) || url.port) return null
  const raw = url.pathname.split('/').filter(Boolean)
  const parts = raw.map((part) => {
    try { return decodeURIComponent(part) } catch { throw new DownloadError('BAD_URL') }
  })
  if (parts.length < 2) throw empty('Not a GitHub repository address')
  const owner = parts[0]
  const repo = parts[1].replace(/\.git$/i, '')
  if (!/^[a-z0-9_.-]+$/i.test(owner) || !/^[a-z0-9_.-]+$/i.test(repo) || !repo) throw new DownloadError('BAD_URL')
  const base = 'https://github.com/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo)
  const api = 'https://api.github.com/repos/' + encodeURIComponent(owner) + '/' + encodeURIComponent(repo)
  const route = { owner, repo, base, api, offset: positive(url.searchParams.get('offset'), 0, 1000000) }
  if (parts.length === 2) return { ...route, mode: 'files', tokens: [] }
  if (['archive', 'raw'].includes(parts[2]) || (parts[2] === 'releases' && parts[3] === 'download')) return null
  if (['tree', 'blob'].includes(parts[2])) {
    if (!parts[3] || (parts[2] === 'blob' && parts.length < 5)) throw empty('Missing GitHub branch or file path')
    return { ...route, mode: parts[2], tokens: parts.slice(3), encodedRef: /%2f/i.test(raw[3]) }
  }
  if (parts[2] === 'releases') {
    if (parts.length === 3) return { ...route, mode: 'releases', page: positive(url.searchParams.get('page'), 1, 100000) }
    if (parts[3] === 'latest' && parts.length === 4) return { ...route, mode: 'latest' }
    if (parts[3] === 'tag' && parts[4]) return { ...route, mode: 'tag', tag: parts.slice(4).join('/') }
  }
  throw empty('Unsupported GitHub page; use a repository, tree, blob, or releases address')
}

async function apiJson(url, ctx, allowMissing = false) {
  const response = await ctx.request(url, API_HEADERS)
  const status = statusOf(response)
  if (status === 429 || (status === 403 && (header(response, 'x-ratelimit-remaining') === '0' || header(response, 'retry-after')))) {
    throw new DownloadError('RESOLVE_RATE_LIMIT')
  }
  if (status === 401) throw new DownloadError('RESOLVE_GITHUB_AUTH')
  if (status === 404) {
    disposeBody(response)
    if (allowMissing) return null
    throw new DownloadError('RESOLVE_GITHUB_AUTH')
  }
  if (status === 403) {
    const { bytes } = await readBody(response, ctx)
    if (/rate[ -]?limit|abuse detection|secondary limit/i.test(bytes.toString('utf8'))) throw new DownloadError('RESOLVE_RATE_LIMIT')
    throw new DownloadError('RESOLVE_GITHUB_AUTH')
  }
  if (status === 409) throw empty('The repository has no readable contents')
  if (status < 200 || status >= 300) throw httpError(status)
  const { bytes } = await readBody(response, ctx)
  let data
  try { data = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')) } catch { throw empty('GitHub returned invalid JSON') }
  return { data, response }
}

function treeUrl(route, ref, path = '') { return route.base + '/tree/' + encodeURIComponent(ref) + (path ? '/' + encodePath(path) : '') }
function viewsFor(route, filesUrl = route.base) { return [{ id: 'files', url: filesUrl }, { id: 'releases', url: route.base + '/releases' }] }
function offsetUrl(url, offset) {
  const parsed = new URL(url)
  if (offset) parsed.searchParams.set('offset', String(offset))
  else parsed.searchParams.delete('offset')
  return parsed.href
}

async function githubFiles(route, ctx) {
  let ref
  let path = ''
  let contents
  if (route.mode === 'files') {
    const metadata = (await apiJson(route.api, ctx)).data
    ref = typeof metadata?.default_branch === 'string' ? metadata.default_branch : ''
    if (!ref) throw empty('No default branch is available')
    contents = await apiJson(route.api + '/contents?ref=' + encodeURIComponent(ref), ctx)
  } else {
    const tokens = route.tokens
    // Percent-encoded branch slashes are unambiguous. For pasted web URLs,
    // probe the longest ref first: do not silently turn feature/foo into a
    // directory on a different, shorter branch named feature.
    const maximum = route.mode === 'blob' ? tokens.length - 1 : tokens.length
    const candidates = route.encodedRef ? [1] : Array.from({ length: maximum }, (_, index) => maximum - index)
    if (candidates.length > MAX_REF_PROBES) throw new DownloadError('RESOLVE_LIMIT', { limit: MAX_REF_PROBES + ' branch/ref probes' })
    for (const length of candidates) {
      ref = tokens.slice(0, length).join('/')
      path = tokens.slice(length).join('/')
      if (path && !repositoryPath(path)) throw new DownloadError('BAD_URL')
      const request = route.api + '/contents' + (path ? '/' + encodePath(path) : '') + '?ref=' + encodeURIComponent(ref)
      contents = await apiJson(request, ctx, true)
      if (contents) break
    }
    if (!contents) throw new DownloadError('RESOLVE_GITHUB_AUTH')
  }
  const data = contents.data
  const rows = Array.isArray(data) ? data : data && typeof data === 'object' ? [data] : []
  if (route.mode === 'blob' && (rows.length !== 1 || rows[0]?.type !== 'file')) throw empty('The blob address is not a file')
  const listing = []
  const seen = new Set()
  let partial = Array.isArray(data) && data.length >= 1000 // GitHub contents API's own hard ceiling.
  for (const row of rows) {
    if (!row || !['file', 'dir'].includes(row.type)) continue
    const fallback = Array.isArray(data) ? (path ? path + '/' + row.name : row.name) : (path || row.name)
    const entryPath = repositoryPath(row.path ?? fallback)
    const name = filename(row.name ?? entryPath)
    if (!entryPath || !name) { partial = true; continue }
    let url
    const kind = row.type === 'dir' ? 'directory' : 'file'
    if (kind === 'directory') url = treeUrl(route, ref, entryPath)
    else {
      url = row.download_url ? optionalUrl(row.download_url) : null
      if (row.download_url && !url) { partial = true; continue }
      url ||= 'https://raw.githubusercontent.com/' + encodeURIComponent(route.owner) + '/' + encodeURIComponent(route.repo) + '/' + encodeURIComponent(ref) + '/' + encodePath(entryPath)
    }
    const key = kind + ':' + entryPath
    if (seen.has(key)) continue
    seen.add(key)
    const extra = { path: entryPath }
    if (kind === 'file' && Number.isSafeInteger(row.size) && row.size >= 0) extra.size = row.size
    listing.push(item('repository', kind, name, url, extra))
  }
  if (!listing.length) throw empty('The directory has no readable files or subdirectories')
  const current = route.mode === 'files' ? route.base : route.mode === 'blob'
    ? route.base + '/blob/' + encodeURIComponent(ref) + '/' + encodePath(path)
    : treeUrl(route, ref, path)
  const fileView = route.mode === 'blob' ? treeUrl(route, ref, path.split('/').slice(0, -1).join('/')) : current
  const parent = route.mode === 'files' ? null : path ? treeUrl(route, ref, path.split('/').slice(0, -1).join('/')) : route.base
  const sliced = listing.slice(route.offset, route.offset + ctx.maxItems)
  if (!sliced.length) throw empty('No items remain at this list offset')
  const more = route.offset + sliced.length < listing.length
  const nextUrl = more ? offsetUrl(current, route.offset + sliced.length) : null
  return result('github', offsetUrl(current, route.offset), route.owner + '/' + route.repo + ' · ' + ref + (path ? '/' + path : ''), sliced, parent, viewsFor(route, fileView), partial || more, nextUrl, ctx.maxItems)
}

function nextReleasePage(response, route) {
  for (const part of header(response, 'link').split(',')) {
    const match = /<([^>]+)>\s*;[^,]*\brel\s*=\s*"?next"?/i.exec(part)
    if (!match) continue
    const href = optionalUrl(match[1])
    if (!href) continue
    const url = new URL(href)
    if (url.origin !== 'https://api.github.com' || url.pathname !== new URL(route.api + '/releases').pathname) continue
    const page = positive(url.searchParams.get('page'), 0, 100000)
    if (page > route.page) return route.base + '/releases?page=' + page
  }
  return null
}

async function githubReleases(route, ctx) {
  const request = route.api + '/releases' + (route.mode === 'latest' ? '/latest' : route.mode === 'tag' ? '/tags/' + encodeURIComponent(route.tag) : '?per_page=' + RELEASES_PER_PAGE + '&page=' + route.page)
  const { data, response } = await apiJson(request, ctx)
  const releases = route.mode === 'releases' ? data : [data]
  if (!Array.isArray(releases)) throw empty('GitHub returned no release list')
  const listing = []
  const seen = new Set()
  let partial = false
  for (const release of releases) {
    if (!release || typeof release !== 'object' || release.draft) continue
    const tag = typeof release.tag_name === 'string' ? release.tag_name : ''
    const group = tag || String(release.name || release.id || 'Release')
    for (const asset of Array.isArray(release.assets) ? release.assets : []) {
      const url = optionalUrl(asset?.browser_download_url)
      const name = filename(asset?.name)
      if (!url || !name || (asset.state && asset.state !== 'uploaded')) { partial = true; continue }
      if (seen.has(url)) continue
      seen.add(url)
      const extra = { group }
      if (Number.isSafeInteger(asset.size) && asset.size >= 0) extra.size = asset.size
      listing.push(item('release', 'file', name, url, extra))
    }
    for (const [field, suffix] of [['zipball_url', '.zip'], ['tarball_url', '.tar.gz']]) {
      const url = optionalUrl(release[field])
      if (!url || seen.has(url)) continue
      seen.add(url)
      const name = filename(route.repo + '-' + (tag || group).replace(/[\\/]/g, '-') + '-source' + suffix)
      listing.push(item('archive', 'file', name, url, { group }))
    }
  }
  if (!listing.length) throw empty('No public release attachments or source archives were found')
  const current = route.base + '/releases' + (route.mode === 'latest' ? '/latest' : route.mode === 'tag' ? '/tag/' + encodePath(route.tag) : route.page > 1 ? '?page=' + route.page : '')
  const sliced = listing.slice(route.offset, route.offset + ctx.maxItems)
  if (!sliced.length) throw empty('No items remain at this list offset')
  const more = route.offset + sliced.length < listing.length
  const nextPage = route.mode === 'releases' ? nextReleasePage(response, route) : null
  const nextUrl = more ? offsetUrl(current, route.offset + sliced.length) : nextPage
  const parent = route.mode === 'releases' ? route.base : route.base + '/releases'
  return result('github', offsetUrl(current, route.offset), route.owner + '/' + route.repo + ' · ' + (route.mode === 'releases' ? 'Releases' : releases[0]?.name || releases[0]?.tag_name || 'Release'), sliced, parent, viewsFor(route), partial || more || !!nextPage, nextUrl, ctx.maxItems)
}

// Numeric references plus common HTML named references (including scheme-
// significant colon, whitespace and slash). Decoding is a single HTML pass.
const ENTITIES = {
  amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: '\u00a0', colon: ':', sol: '/', bsol: '\\', Tab: '\t', NewLine: '\n',
  ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bull: '•', trade: '™', euro: '€',
}
const LATIN_ENTITIES = 'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml'.split(' ')
LATIN_ENTITIES.forEach((name, index) => { ENTITIES[name] = String.fromCodePoint(160 + index) })
function htmlDecode(text) {
  return String(text ?? '').replace(/&(#x[0-9a-f]+;?|#[0-9]+;?|[a-z][a-z0-9]*;)/gi, (all, entity) => {
    if (entity[0] === '#') {
      const value = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10)
      return value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ? String.fromCodePoint(value) : '\ufffd'
    }
    const name = entity.slice(0, -1)
    return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : Object.hasOwn(ENTITIES, name.toLowerCase()) ? ENTITIES[name.toLowerCase()] : all
  })
}

function plainText(text) { return htmlDecode(String(text ?? '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim() }
function attributes(text) {
  const values = Object.create(null)
  const pattern = /([^\s=\/"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g
  for (const match of text.matchAll(pattern)) {
    const key = match[1].toLowerCase()
    if (!(key in values)) values[key] = htmlDecode(match[2] ?? match[3] ?? match[4] ?? '')
  }
  return values
}

function noExecutableBlocks(html) {
  return html.replace(/<!--[\s\S]*?(?:-->|$)/g, '').replace(/<(script|style|template|noscript)\b(?:[^"'>]|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(?:script|style|template|noscript)\b[\s\S]*$/gi, '')
}
function authPath(url) { return /(?:^|\/)(?:login|log-in|signin|sign-in|signup|sign-up|oauth|authorize|authentication)(?:\/|\.|$)/i.test(new URL(url).pathname) }
function pageFilename(name) { return /\.(?:html?|xhtml|shtml|php\d?|aspx?|jsp|cgi)$/i.test(name) }
function fileNameEvidence(name, index, explicit) {
  if (!name || pageFilename(name) || !/\.[a-z0-9][a-z0-9._+-]{0,15}$/i.test(name)) return false
  if (!index && !explicit && /\.(?:js|mjs|cjs|css|map)$/i.test(name)) return false
  return true
}

function htmlPage(html, current, ctx) {
  const safe = noExecutableBlocks(html)
  const title = plainText(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(safe)?.[1])
  const heading = plainText(/<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(safe)?.[1])
  if (authPath(current) || /\b(?:sign[ -]?in|log[ -]?in|authentication required)\b|登录|登陆/i.test(title + ' ' + heading) || /<input\b[^>]*\btype\s*=\s*(?:["']password["']|password\b)/i.test(safe)) {
    throw empty('The page requires sign-in')
  }
  let base = current
  const baseTag = /<base\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>/i.exec(safe)
  if (baseTag) base = optionalUrl(attributes(baseTag[1]).href, current) || current
  const index = /index\s+of|directory\s+(?:listing|index)|目录(?:索引|列表)|文件列表/i.test(title + ' ' + heading) || /parent directory|last modified/i.test(safe)
  let parentUrl = null
  let nextUrl = null
  for (const match of safe.matchAll(/<(?:a|link)\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi)) {
    const attrs = attributes(match[1])
    if (!/\bnext\b/i.test(attrs.rel ?? '')) continue
    const url = optionalUrl(attrs.href, base)
    if (url && url !== current && new URL(url).origin === new URL(current).origin && !authPath(url)) { nextUrl = url; break }
  }
  const content = safe.replace(/<(nav|header|footer|form|head)\b(?:[^"'>]|"[^"]*"|'[^']*')*>[\s\S]*?<\/\1\s*>/gi, '')
  const listing = []
  const seen = new Set()
  for (const match of content.matchAll(/<a\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/a\s*>/gi)) {
    const attrs = attributes(match[1])
    const href = attrs.href?.trim()
    if (!href || href.startsWith('#') || /\b(?:next|prev|previous|nofollow)\b/i.test(attrs.rel ?? '')) continue
    const url = optionalUrl(href, base)
    if (!url || url === current || authPath(url)) continue
    const parsed = new URL(url)
    const label = plainText(match[2]) || attrs.title || ''
    if (index && (href === '..' || href === '../' || /^(?:parent directory|上级目录|返回上级)/i.test(label))) {
      if (parsed.origin === new URL(current).origin) parentUrl = url
      continue
    }
    const explicit = Object.hasOwn(attrs, 'download')
    let kind = 'file'
    let name = filename(attrs.download || urlName(url) || label)
    if (parsed.pathname.endsWith('/') && !explicit) {
      const listingBase = new URL(base)
      if (parsed.origin !== listingBase.origin || !parsed.pathname.startsWith(listingBase.pathname) || parsed.pathname === listingBase.pathname || !(index || /\/$/.test(label))) continue
      kind = 'directory'
      name = filename(parsed.pathname.split('/').filter(Boolean).pop())
    } else {
      let hint = ''
      for (const key of ['filename', 'file', 'name', 'download']) {
        const value = parsed.searchParams.get(key)
        if (fileNameEvidence(value, index, explicit)) { hint = filename(value); break }
      }
      if (!explicit && !fileNameEvidence(urlName(url), index, false) && !fileNameEvidence(label, index, false) && !hint) continue
      if (/\.(?:html?|xhtml|shtml)$/i.test(urlName(url)) || (pageFilename(urlName(url)) && !explicit)) continue
      if (!explicit && !label) continue // Image-only logos/buttons are not file-list rows.
      if (hint) name = hint
      else if (!fileNameEvidence(urlName(url), index, explicit) && fileNameEvidence(label, index, explicit)) name = filename(label)
      if (pageFilename(name)) continue
    }
    if (!name || seen.has(url)) continue
    seen.add(url)
    listing.push(item('page', kind, name, url))
  }
  if (!listing.length) throw empty('No real file links or public directories were found')
  if (!parentUrl && index && new URL(current).pathname.endsWith('/')) {
    const candidate = optionalUrl('../', current)
    if (candidate !== current) parentUrl = candidate
  }
  const more = listing.length > ctx.maxItems
  // A native next-page link is only safe after the whole current page has been
  // shown. Do not skip hidden same-page files when maxItems truncates a page.
  if (more) nextUrl = null
  return result('page', current, title || heading || new URL(current).hostname, listing.slice(0, ctx.maxItems), parentUrl, [], more || !!nextUrl, nextUrl, ctx.maxItems)
}

async function ordinaryAddress(url, ctx) {
  const response = await ctx.request(url.href, { accept: '*/*' })
  const status = statusOf(response)
  if (status < 200 || status >= 300) throw httpError(status)
  const current = response.url ? webUrl(response.url).href : url.href
  const body = await readBody(response, ctx, 'sniff')
  if (body.html) return htmlPage(body.bytes.toString('utf8'), current, ctx)
  // Even incorrectly labelled HTML/login URLs cannot masquerade as files.
  if (authPath(current) || pageFilename(urlName(current))) throw empty('This address is a page, not a direct file')
  const name = dispositionName(response) || urlName(current) || 'download'
  if (!body.bytes.length && !header(response, 'content-type') && !header(response, 'content-disposition') && declaredSize(response) === undefined) {
    throw empty('The response has no file metadata or body')
  }
  const extra = {}
  const size = declaredSize(response)
  if (size !== undefined) extra.size = size
  return result('direct', current, name, [item('direct', 'file', name, current, extra)])
}

/**
 * Resolve one HTTP(S) address into files or navigable directories. A directory
 * item is navigation only; callers must never enqueue it as a download.
 * timeoutMs is a whole-operation deadline (headers AND body), not an idle timer.
 */
export async function resolveDownloadAddress(raw, options = {}) {
  const url = webUrl(raw)
  const ctx = contextFor(options)
  try {
    if (ctx.interrupted) throw ctx.reason
    const route = githubRoute(url)
    if (!route) return await ordinaryAddress(url, ctx)
    if (['releases', 'tag', 'latest'].includes(route.mode)) return await githubReleases(route, ctx)
    return await githubFiles(route, ctx)
  } catch (error) {
    if (ctx.interrupted) throw ctx.reason
    throw errorFromUnknown(error, 'NETWORK')
  } finally {
    ctx.close()
  }
}

/* ------------------------------------------------------- folder expansion */

const MAX_SCAN_PAGES = 25
const MAX_SCAN_DEPTH = 6

function scanLimit(limit) { return new DownloadError('RESOLVE_LIMIT', { limit }) }

/**
 * Split a GitHub tree/blob route into its ref and the path below it, tolerating
 * slashes inside the ref itself (feature/foo vs a folder named feature). The
 * surviving candidate is remembered, so the path is cut at the SAME length that
 * resolved; taking it from the raw token count would keep the branch name in
 * the path and match nothing.
 */
async function githubRef(route, ctx) {
  if (route.mode === 'files') {
    const metadata = (await apiJson(route.api, ctx)).data
    const ref = typeof metadata?.default_branch === 'string' ? metadata.default_branch : ''
    if (!ref) throw empty('No default branch is available')
    return { ref, path: '' }
  }
  const tokens = route.tokens || []
  const maximum = route.mode === 'blob' ? tokens.length - 1 : tokens.length
  if (maximum < 1) throw empty('Missing GitHub branch')
  const candidates = route.encodedRef ? [1] : Array.from({ length: maximum }, (_, index) => maximum - index)
  if (candidates.length > MAX_REF_PROBES) throw scanLimit(MAX_REF_PROBES + ' branch/ref probes')
  for (const length of candidates) {
    const ref = tokens.slice(0, length).join('/')
    const probe = await apiJson(route.api + '/git/trees/' + encodeURIComponent(ref) + '?recursive=1', ctx, true)
    if (!probe) continue
    const path = tokens.slice(length).join('/')
    if (path && !repositoryPath(path)) throw new DownloadError('BAD_URL')
    return { ref, path }
  }
  throw new DownloadError('RESOLVE_GITHUB_AUTH')
}

/** Every file under one GitHub directory (or the whole repository). */
async function githubFolder(route, ctx) {
  /* A repository root downloads as one archive: no API call at all, so it
     works even when the anonymous quota is exhausted. */
  if (route.mode === 'files') {
    const archive = 'https://codeload.github.com/' + encodeURIComponent(route.owner) + '/' + encodeURIComponent(route.repo) + '/tar.gz/HEAD'
    return {
      type: 'github',
      root: route.base,
      ref: '',
      archiveUrl: archive,
      files: [],
      truncated: false,
      scanned: 0,
      pages: 0,
    }
  }
  const found = await githubRef(route, ctx)
  const ref = found.ref
  const prefix = found.path
  const { data } = await apiJson(route.api + '/git/trees/' + encodeURIComponent(ref) + '?recursive=1', ctx)
  const tree = Array.isArray(data?.tree) ? data.tree : []
  if (!tree.length) throw empty('This directory has no readable files')
  const cut = prefix ? prefix.replace(/\/+$/, '') + '/' : ''
  const files = []
  const seen = new Set()
  const capped = data?.truncated === true
  for (const row of tree) {
    if (!row || row.type !== 'blob' || typeof row.path !== 'string') continue
    if (cut && !row.path.startsWith(cut)) continue
    const relative = cut ? row.path.slice(cut.length) : row.path
    if (!relative || !repositoryPath(relative) || seen.has(relative)) continue
    seen.add(relative)
    const url = 'https://raw.githubusercontent.com/' + encodeURIComponent(route.owner) + '/' + encodeURIComponent(route.repo) + '/' + encodeURIComponent(ref) + '/' + encodePath(row.path)
    const extra = { path: relative }
    if (Number.isSafeInteger(row.size) && row.size >= 0) extra.size = row.size
    files.push(item('repository', 'file', filename(relative), url, extra))
  }
  if (!files.length) throw empty('This directory has no files to download')
  const bounded = files.slice(0, ctx.maxItems)
  return {
    type: 'github',
    root: route.base + (prefix ? '/tree/' + encodeURIComponent(ref) + '/' + encodePath(prefix) : ''),
    ref,
    /* A whole repository is one archive request: no per-file CDN fetch, no
       API quota per file, and the structure comes out of the tarball. Only a
       sub-folder still needs the file list. */
    archiveUrl: prefix ? '' : 'https://codeload.github.com/' + encodeURIComponent(route.owner) + '/' + encodeURIComponent(route.repo) + '/tar.gz/' + encodeURIComponent(ref),
    files: bounded,
    truncated: capped || bounded.length < files.length,
    scanned: files.length,
    pages: 1,
  }
}

function relativePath(rootPath, target) {
  try {
    const pathname = new URL(target).pathname
    const base = rootPath.endsWith('/') ? rootPath : rootPath + '/'
    const raw = pathname.startsWith(base) ? pathname.slice(base.length) : pathname.split('/').pop() || ''
    return raw.split('/').filter((part) => part && part !== '.' && part !== '..').join('/')
  } catch { return '' }
}

/** Crawl a public file listing, breadth first and bounded on every axis. */
async function pageFolder(startUrl, ctx, options) {
  const maxPages = positive(options.maxPages, MAX_SCAN_PAGES, 100)
  const maxDepth = positive(options.maxDepth, MAX_SCAN_DEPTH, MAX_SCAN_DEPTH)
  const root = new URL(startUrl)
  const rootPath = root.pathname.endsWith('/') ? root.pathname : root.pathname + '/'
  const queued = new Set([root.href])
  const queue = [{ url: root.href, depth: 0 }]
  const seenFiles = new Set()
  const files = []
  let pages = 0
  let truncated = false
  let unreadable = 0
  while (queue.length && pages < maxPages && files.length < ctx.maxItems) {
    const next = queue.shift()
    pages += 1
    let listing
    try {
      const response = await ctx.request(next.url, { accept: 'text/html,application/xhtml+xml,*/*' })
      const status = statusOf(response)
      if (status < 200 || status >= 300) { disposeBody(response); unreadable += 1; continue }
      const current = response.url ? webUrl(response.url).href : next.url
      const body = await readBody(response, ctx, 'document')
      if (!body.html) continue
      listing = htmlPage(body.bytes.toString('utf8'), current, ctx)
    } catch (error) {
      if (ctx.interrupted) throw ctx.reason
      unreadable += 1
      continue
    }
    for (const row of listing.items) {
      if (files.length >= ctx.maxItems) { truncated = true; break }
      if (row.kind === 'directory') {
        if (next.depth + 1 > maxDepth) { truncated = true; continue }
        if (queued.has(row.url) || queued.size >= maxPages * 8) continue
        queued.add(row.url)
        queue.push({ url: row.url, depth: next.depth + 1 })
        continue
      }
      if (seenFiles.has(row.url)) continue
      seenFiles.add(row.url)
      const relative = relativePath(rootPath, row.url) || filename(row.name || row.url)
      files.push({ ...row, path: relative })
    }
    if (listing.truncated) truncated = true
  }
  if (!files.length) {
    throw empty(unreadable ? 'The directory pages could not be read' : 'No downloadable files were found in this directory')
  }
  if (queue.length) truncated = true
  return { type: 'page', root: startUrl, files, truncated, scanned: files.length, pages }
}

/**
 * Expand one directory (or a whole repository) into its files, so a folder can
 * be queued file by file while keeping its structure. Read-only: it never adds
 * a download by itself, and every wait is bounded by the operation deadline.
 */
export async function expandDownload(raw, options = {}) {
  const url = webUrl(raw)
  const ctx = contextFor(options)
  try {
    if (ctx.interrupted) throw ctx.reason
    const route = githubRoute(url)
    const result = route ? await githubFolder(route, ctx) : await pageFolder(url.href, ctx, options)
    return {
      ...result,
      warnings: result.truncated ? [{ code: 'RESOLVE_LIMIT', params: { limit: ctx.maxItems } }] : [],
      limit: ctx.maxItems,
    }
  } catch (error) {
    if (ctx.interrupted) throw ctx.reason
    throw errorFromUnknown(error, 'NETWORK')
  } finally {
    ctx.close()
  }
}

/**
 * Wrap a plain listing for the picker: a folder listing becomes ONE selectable
 * row (its whole tree is carried alongside), so the UI does not have to render
 * thousands of file rows or rely on \"select all\" to mean a folder.
 */
export async function resolveForPicker(raw, options = {}) {
  if (options.expand) {
    let folder = null
    try {
      folder = await expandDownload(raw, options)
    } catch (error) {
      /* Not a folder: a single file (blob) or a path that does not expand still
         has to be downloadable, so fall back to the ordinary file listing. */
      if (!(error instanceof DownloadError) || error.code !== 'RESOLVE_EMPTY') throw error
    }
    if (!folder) return await resolveDownloadAddress(raw, options)
    const name = folderName(folder.root || raw)
    const id = createHash('sha256').update('folder:' + (folder.root || raw)).digest('hex').slice(0, 32)
    const shown = Math.max(1, folder.files.length)
    return {
      type: folder.type,
      url: typeof raw === 'string' ? raw.trim() : String(raw),
      title: name,
      items: [{
        id,
        name,
        kind: 'file',
        url: typeof raw === 'string' ? raw.trim() : String(raw),
        source: folder.type === 'github' ? 'repository' : 'page',
        group: 'folder',
        size: folder.files.reduce((sum, file) => sum + (Number.isSafeInteger(file.size) ? file.size : 0), 0),
        path: name,
        folder: true,
      }],
      parentUrl: null,
      views: [],
      warnings: folder.warnings,
      truncated: folder.truncated,
      nextUrl: null,
      folder: {
        id,
        name,
        files: folder.files.map((file) => ({ url: file.url, path: file.path, name: file.name, size: file.size })),
        count: folder.files.length,
        scanned: folder.scanned,
        truncated: folder.truncated,
        archiveUrl: folder.archiveUrl || '',
        pages: folder.pages || 1,
      },
    }
  }
  return await resolveDownloadAddress(raw, options)
}

function folderName(url) {
  try {
    const parsed = new URL(url)
    const parts = parsed.pathname.split('/').filter(Boolean)
    const last = parts.pop() || parsed.hostname
    return decoded(last) || 'folder'
  } catch { return 'folder' }
}
