/**
 * Address resolver tests: node tests/resolver.test.mjs.
 * Injected fetch fixtures plus loopback HTTP only; never contacts the Internet.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { resolveDownloadAddress } from '../resolver.js'
import { DownloadError } from '../errors.js'

const REPO = 'https://github.com/owner/repo'
const API = 'https://api.github.com/repos/owner/repo'
let cases = 0
async function test(name, run) {
  await run()
  cases += 1
  console.log('ok resolver:', name)
}
function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } })
}
function html(data, headers = {}) {
  return new Response(data, { headers: { 'content-type': 'text/html; charset=utf-8', ...headers } })
}
function binary(data = 'PK package data', headers = {}) {
  return new Response(data, { headers: { 'content-type': 'application/octet-stream', ...headers } })
}
function repoFetch(resolve) {
  const calls = []
  const fetchImpl = async (raw, options) => {
    const url = new URL(raw)
    assert.equal(url.origin, 'https://api.github.com', 'repository parsing must not fetch GitHub HTML or clone a repo')
    assert.equal(options.method, 'GET')
    assert.equal(options.headers.accept, 'application/vnd.github+json')
    assert.ok(options.signal instanceof AbortSignal)
    calls.push({ url, options })
    return await resolve(url, options) || json({ message: 'Not Found' }, 404)
  }
  return { fetchImpl, calls }
}
function file(name, path = name, extra = {}) {
  return { type: 'file', name, path, size: 42, download_url: 'https://raw.githubusercontent.com/owner/repo/main/' + path, ...extra }
}
function directory(name, path = name) { return { type: 'dir', name, path, size: 0, download_url: null } }
function rootFetch(rows) {
  return repoFetch((url) => {
    if (url.href === API) return json({ full_name: 'owner/repo', default_branch: 'main' })
    if (url.pathname === '/repos/owner/repo/contents' && url.searchParams.get('ref') === 'main') return json(rows)
  })
}
function shape(value) {
  assert.ok(['direct', 'github', 'page'].includes(value.type))
  assert.match(value.url, /^https?:\/\//)
  assert.equal(typeof value.title, 'string')
  assert.ok(value.parentUrl === null || /^https?:\/\//.test(value.parentUrl))
  assert.equal(typeof value.truncated, 'boolean')
  assert.ok(value.nextUrl === null || /^https?:\/\//.test(value.nextUrl))
  assert.ok(Array.isArray(value.views))
  assert.ok(Array.isArray(value.warnings))
  const ids = new Set()
  for (const row of value.items) {
    assert.equal(typeof row.id, 'string')
    assert.ok(row.id.length > 0)
    assert.ok(!ids.has(row.id), 'ids must be unique within a snapshot')
    ids.add(row.id)
    assert.equal(typeof row.name, 'string')
    assert.ok(row.name)
    assert.ok(['file', 'directory'].includes(row.kind))
    assert.ok(['direct', 'repository', 'release', 'archive', 'page'].includes(row.source))
    assert.match(row.url, /^https?:\/\//)
    assert.equal(new URL(row.url).hash, '')
  }
  if (value.type === 'direct') {
    assert.equal(value.items.length, 1)
    assert.equal(value.items[0].kind, 'file')
    assert.equal(value.items[0].source, 'direct')
  }
  if (!value.truncated) assert.deepEqual(value.warnings, [])
}
function code(expected) {
  return (error) => {
    assert.ok(error instanceof DownloadError, 'a resolver failure must be coded')
    assert.equal(error.code, expected)
    return true
  }
}
async function boundedFailure(promise, expected, maximumMs = 600) {
  let timer
  const start = Date.now()
  try {
    await assert.rejects(Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('resolver exceeded test watchdog')), maximumMs)
    })]), code(expected))
  } finally { clearTimeout(timer) }
  assert.ok(Date.now() - start < maximumMs, 'operation must have a hard bounded wait')
}

await test('GitHub root and .git: stable ids, raw files, directory navigation, two views, no recursion', async () => {
  const rows = [file('README.md'), directory('src'), file('space name.txt', 'space name.txt', { download_url: null }), { type: 'submodule', name: 'nested', path: 'nested' }]
  const mock = rootFetch(rows)
  const first = await resolveDownloadAddress(REPO, { fetchImpl: mock.fetchImpl })
  const again = await resolveDownloadAddress(REPO + '.git', { fetchImpl: mock.fetchImpl })
  shape(first)
  assert.equal(first.type, 'github')
  assert.equal(first.url, REPO)
  assert.equal(first.parentUrl, null)
  assert.equal(first.items.length, 3)
  assert.deepEqual(first.items.map((row) => row.id), again.items.map((row) => row.id))
  assert.equal(first.items[0].url, rows[0].download_url)
  assert.equal(first.items[0].size, 42)
  assert.equal(first.items[1].kind, 'directory')
  assert.equal(first.items[1].url, REPO + '/tree/main/src')
  assert.equal(first.items[1].size, undefined, 'directory is not a downloadable zero-byte file')
  assert.equal(first.items[2].url, 'https://raw.githubusercontent.com/owner/repo/main/space%20name.txt')
  assert.deepEqual(first.views, [{ id: 'files', url: REPO }, { id: 'releases', url: REPO + '/releases' }])
  assert.equal(mock.calls.length, 4)
  assert.ok(mock.calls.every((call) => !call.url.pathname.endsWith('/contents/src')))
  const reversed = await resolveDownloadAddress(REPO, { fetchImpl: rootFetch([...rows].reverse()).fetchImpl })
  const byUrl = new Map(first.items.map((row) => [row.url, row.id]))
  for (const row of reversed.items) assert.equal(row.id, byUrl.get(row.url), 'ids must not depend on list order')
})

await test('GitHub tree and blob: correct parent, direct file url, encoded path and no cloning', async () => {
  const mock = repoFetch((url) => {
    if (url.pathname === '/repos/owner/repo/contents/src' && url.searchParams.get('ref') === 'main') return json([file('index.mjs', 'src/index.mjs'), directory('deep', 'src/deep')])
    if (url.pathname === '/repos/owner/repo/contents/src/space%20name.txt' && url.searchParams.get('ref') === 'main') return json(file('space name.txt', 'src/space name.txt', { download_url: null }))
  })
  const listing = await resolveDownloadAddress(REPO + '/tree/main/src', { fetchImpl: mock.fetchImpl })
  shape(listing)
  assert.equal(listing.url, REPO + '/tree/main/src')
  assert.equal(listing.parentUrl, REPO + '/tree/main')
  assert.equal(listing.items[1].url, REPO + '/tree/main/src/deep')
  assert.equal(listing.views[0].url, listing.url)
  const selected = await resolveDownloadAddress(REPO + '/blob/main/src/space%20name.txt', { fetchImpl: mock.fetchImpl })
  shape(selected)
  assert.equal(selected.items.length, 1)
  assert.equal(selected.items[0].kind, 'file')
  assert.equal(selected.items[0].path, 'src/space name.txt')
  assert.equal(selected.items[0].url, 'https://raw.githubusercontent.com/owner/repo/main/src/space%20name.txt')
  assert.equal(selected.parentUrl, REPO + '/tree/main/src')
  assert.equal(selected.views[0].url, selected.parentUrl)
})

await test('Slash-containing branch: longest ref wins, encoded navigation is unambiguous', async () => {
  const mock = repoFetch((url) => {
    if (url.pathname === '/repos/owner/repo/contents/src' && url.searchParams.get('ref') === 'feature/foo') return json([file('good.txt', 'src/good.txt', { download_url: null })])
    if (url.pathname === '/repos/owner/repo/contents/foo/src' && url.searchParams.get('ref') === 'feature') return json([file('wrong.txt')])
    if (url.pathname === '/repos/owner/repo/contents/src/good.txt' && url.searchParams.get('ref') === 'feature/foo') return json(file('good.txt', 'src/good.txt', { download_url: null }))
  })
  const result = await resolveDownloadAddress(REPO + '/tree/feature/foo/src', { fetchImpl: mock.fetchImpl })
  assert.equal(result.items[0].name, 'good.txt')
  assert.equal(result.url, REPO + '/tree/feature%2Ffoo/src')
  assert.equal(result.parentUrl, REPO + '/tree/feature%2Ffoo')
  assert.equal(result.items[0].url, 'https://raw.githubusercontent.com/owner/repo/feature%2Ffoo/src/good.txt')
  assert.ok(!mock.calls.some((call) => call.url.searchParams.get('ref') === 'feature'), 'shorter branch must not silently win')
  const before = mock.calls.length
  await resolveDownloadAddress(result.url, { fetchImpl: mock.fetchImpl })
  assert.equal(mock.calls.length, before + 1, 'encoded ref should only need one contents request')
  const blob = await resolveDownloadAddress(REPO + '/blob/feature/foo/src/good.txt', { fetchImpl: mock.fetchImpl })
  assert.equal(blob.items[0].name, 'good.txt')
  assert.equal(blob.parentUrl, result.url)
})

function release(tag, assets = [], extra = {}) {
  return { id: tag === 'v2' ? 2 : 1, tag_name: tag, name: 'Version ' + tag, assets, zipball_url: API + '/zipball/' + tag, tarball_url: API + '/tarball/' + tag, ...extra }
}
function asset(tag, name) {
  return { name, size: 123, state: 'uploaded', browser_download_url: REPO + '/releases/download/' + tag + '/' + name }
}
await test('GitHub releases/tag/latest: version groups, release assets and explicitly named source archives', async () => {
  const versions = [release('v2', [asset('v2', 'app.zip')]), release('v1', [asset('v1', 'app.zip')])]
  const mock = repoFetch((url) => {
    if (url.pathname === '/repos/owner/repo/releases') return json(versions)
    if (url.pathname === '/repos/owner/repo/releases/latest') return json(versions[0])
    if (url.pathname === '/repos/owner/repo/releases/tags/v1') return json(versions[1])
    if (url.pathname === '/repos/owner/repo/releases/tags/release%2Fv3') return json(release('release/v3', [asset('release/v3', 'third.apk')]))
  })
  const all = await resolveDownloadAddress(REPO + '/releases', { fetchImpl: mock.fetchImpl })
  shape(all)
  assert.equal(all.items.length, 6)
  assert.deepEqual(all.items.filter((row) => row.source === 'release').map((row) => row.group), ['v2', 'v1'])
  assert.equal(all.items[0].size, 123)
  assert.equal(all.items[1].name, 'repo-v2-source.zip')
  assert.equal(all.items[2].name, 'repo-v2-source.tar.gz')
  assert.ok(all.items.every((row) => row.kind === 'file'))
  assert.equal(all.views[0].url, REPO)
  const latest = await resolveDownloadAddress(REPO + '/releases/latest', { fetchImpl: mock.fetchImpl })
  assert.equal(latest.url, REPO + '/releases/latest')
  assert.equal(latest.parentUrl, REPO + '/releases')
  assert.ok(latest.items.every((row) => row.group === 'v2'))
  const tagged = await resolveDownloadAddress(REPO + '/releases/tag/v1', { fetchImpl: mock.fetchImpl })
  assert.ok(tagged.items.every((row) => row.group === 'v1'))
  const slashTag = await resolveDownloadAddress(REPO + '/releases/tag/release/v3', { fetchImpl: mock.fetchImpl })
  assert.ok(slashTag.items.every((row) => row.group === 'release/v3'))
  assert.ok(slashTag.items.some((row) => row.name === 'repo-release-v3-source.zip'))
})

await test('Release pagination and same-page offset: explicit partial results without skipping attachments', async () => {
  const nextHeader = '<' + API + '/releases?per_page=30&page=2>; rel="next", <' + API + '/releases?per_page=30&page=9>; rel="last"'
  const mock = repoFetch((url) => {
    if (url.pathname !== '/repos/owner/repo/releases') return
    if (url.searchParams.get('page') === '2') return json([release('v1', [asset('v1', 'old.apk')])])
    return json([release('v2', [asset('v2', 'a.apk'), asset('v2', 'b.apk')])], 200, { link: nextHeader })
  })
  const first = await resolveDownloadAddress(REPO + '/releases', { fetchImpl: mock.fetchImpl, maxItems: 2 })
  assert.equal(first.items.length, 2)
  assert.equal(first.truncated, true)
  assert.deepEqual(first.warnings, [{ code: 'RESOLVE_LIMIT', params: { limit: 2 } }])
  assert.equal(first.nextUrl, REPO + '/releases?offset=2')
  const rest = await resolveDownloadAddress(first.nextUrl, { fetchImpl: mock.fetchImpl, maxItems: 2 })
  assert.equal(rest.items.length, 2)
  assert.ok(rest.items.every((row) => row.source === 'archive'))
  assert.equal(rest.nextUrl, REPO + '/releases?page=2')
  const secondPage = await resolveDownloadAddress(rest.nextUrl, { fetchImpl: mock.fetchImpl })
  assert.equal(secondPage.url, REPO + '/releases?page=2')
  assert.equal(secondPage.truncated, false)
  assert.equal(secondPage.nextUrl, null)
  const unsafe = repoFetch((url) => url.pathname.endsWith('/releases') ? json([release('v2')], 200, { link: '<https://evil.example/release?page=2>; rel="next"' }) : null)
  const ignored = await resolveDownloadAddress(REPO + '/releases', { fetchImpl: unsafe.fetchImpl })
  assert.equal(ignored.nextUrl, null, 'remote pagination links must stay on the same GitHub API route')
})

await test('Contents limits: maxItems clamps at 500; offsets and GitHub 1000 ceiling remain explicit', async () => {
  const rows = Array.from({ length: 1000 }, (_, index) => file('f' + index + '.txt'))
  const mock = rootFetch(rows)
  const first = await resolveDownloadAddress(REPO, { fetchImpl: mock.fetchImpl, maxItems: 9999 })
  assert.equal(first.items.length, 500)
  assert.equal(first.nextUrl, REPO + '?offset=500')
  assert.equal(first.truncated, true)
  assert.equal(first.warnings[0].params.limit, 500)
  const rest = await resolveDownloadAddress(first.nextUrl, { fetchImpl: mock.fetchImpl })
  assert.equal(rest.items[0].name, 'f500.txt')
  assert.equal(rest.items.length, 500)
  assert.equal(rest.nextUrl, null)
  assert.equal(rest.truncated, true, 'contents API cannot promise completeness at its own 1000-entry cap')
  assert.equal(rest.warnings[0].code, 'RESOLVE_LIMIT')
  const smaller = await resolveDownloadAddress(REPO, { fetchImpl: rootFetch(rows.slice(0, 3)).fetchImpl, maxItems: 1 })
  assert.equal(smaller.items.length, 1)
  assert.equal(smaller.nextUrl, REPO + '?offset=1')
})

await test('Partial unsafe GitHub rows are omitted with a warning; directory-only listings still navigate', async () => {
  const mock = rootFetch([file('good.txt'), file('unsafe.txt', 'unsafe.txt', { download_url: 'javascript:alert(1)' })])
  const partial = await resolveDownloadAddress(REPO, { fetchImpl: mock.fetchImpl })
  assert.equal(partial.items.length, 1)
  assert.equal(partial.truncated, true)
  assert.equal(partial.warnings[0].code, 'RESOLVE_LIMIT')
  const folders = await resolveDownloadAddress(REPO, { fetchImpl: rootFetch([directory('only-folder')]).fetchImpl })
  assert.equal(folders.items[0].kind, 'directory')
  assert.equal(folders.items[0].source, 'repository')
})

await test('HTML: relative URLs, numeric/named entities, download attributes, dedup, parent and directory items', async () => {
  const body = '<!doctype html><html><head><title>Index of /files/ &amp; Artifacts</title></head><body>' +
    '<h1>Index of /files/</h1><a href="../">Parent Directory</a>' +
    '<a href="a.zip?token=1&amp;part=2">a.zip</a><a href="./a.zip?token=1&#38;part=2#again">duplicate.zip</a>' +
    '<a href="sub/">sub/</a><a HREF="get?id=9&amp;ok=1" DOWNLOAD="bundle &amp; docs.zip"><b>Download</b></a>' +
    '<a href="caf&eacute;.txt">caf&eacute;.txt</a><a href="hex&#x2e;bin" download>hex.bin</a>' +
    '<a href="//cdn.example/data.tar.gz">data.tar.gz</a><a href="#">self</a>' +
    '<nav><a href="navigation.zip">navigation.zip</a></nav><a href="index.html">Home</a>' +
    '<a href="javascript&colon;alert(1)" download="evil.zip">evil.zip</a><a href="file:///secret.bin">secret.bin</a>' +
    '<a href="/login?return=a.zip" download="hidden.zip">hidden.zip</a>' +
    '<script>globalThis.__resolverScriptExecuted = true; const fake = \'<a href="script.zip">script.zip</a>\';</script>' +
    '<!-- <a href="comment.zip">comment.zip</a> --></body></html>'
  const calls = []
  const fetchImpl = async (url) => { calls.push(url); return html(body) }
  const value = await resolveDownloadAddress('https://files.example/files/', { fetchImpl })
  shape(value)
  assert.equal(value.type, 'page')
  assert.equal(value.title, 'Index of /files/ & Artifacts')
  assert.equal(value.parentUrl, 'https://files.example/')
  assert.equal(value.items.length, 6)
  assert.equal(value.items[0].url, 'https://files.example/files/a.zip?token=1&part=2')
  assert.equal(value.items[1].kind, 'directory')
  assert.equal(value.items[1].url, 'https://files.example/files/sub/')
  assert.equal(value.items[2].name, 'bundle & docs.zip')
  assert.equal(value.items[2].url, 'https://files.example/files/get?id=9&ok=1')
  assert.equal(value.items[3].url, 'https://files.example/files/caf%C3%A9.txt')
  assert.equal(value.items[4].name, 'hex.bin')
  assert.equal(value.items[5].url, 'https://cdn.example/data.tar.gz')
  assert.ok(value.items.every((row) => row.source === 'page'))
  assert.equal(globalThis.__resolverScriptExecuted, undefined)
  assert.equal(calls.length, 1, 'do not fetch links or scan subdirectories')
  const repeated = await resolveDownloadAddress(value.url, { fetchImpl })
  assert.deepEqual(repeated.items.map((row) => row.id), value.items.map((row) => row.id))
})

await test('HTML base href and native pagination: valid direct filenames; no fabricated script/navigation items', async () => {
  const body = '<html><head><title>Artifacts</title><base href="/downloads/"><link rel="next" href="?page=2"></head><body>' +
    '<a href="package.apk">package.apk</a><a href="get?filename=data.zip&amp;id=7">Get file</a>' +
    '<a href="site.js">site.js</a><a href="style.css">style.css</a><a href="/about">About</a>' +
    '<a href="index.html" download="pretend.zip">pretend.zip</a></body></html>'
  const value = await resolveDownloadAddress('https://files.example/list', { fetchImpl: async () => html(body) })
  assert.equal(value.items.length, 2)
  assert.equal(value.items[0].url, 'https://files.example/downloads/package.apk')
  assert.equal(value.items[1].name, 'data.zip')
  assert.equal(value.nextUrl, 'https://files.example/downloads/?page=2')
  assert.equal(value.truncated, true)
  assert.equal(value.warnings[0].code, 'RESOLVE_LIMIT')
  const limited = await resolveDownloadAddress('https://files.example/list', { fetchImpl: async () => html(body), maxItems: 1 })
  assert.equal(limited.items.length, 1)
  assert.equal(limited.nextUrl, null, 'a next page must not hide same-page truncation')
  assert.equal(limited.truncated, true)
})

await test('Unsupported/login/JavaScript-only HTML is an explicit error, never a direct HTML download', async () => {
  const bodies = [
    '<html><title>Welcome</title><a href="about.html">About</a><a href="/login">Login</a><script src="app.js"></script></html>',
    '<html><title>Sign in</title><a href="package.zip">package.zip</a></html>',
    '<html><title>File</title><form><input type="password"></form><a href="package.zip">package.zip</a></html>',
    '<html><title>Files</title><script>document.write(\'<a href="fake.zip">fake.zip</a>\')</script></html>',
    '<html><title>Files</title><a href="java&#x73;cript:alert(1)" download="fake.zip">fake.zip</a></html>',
  ]
  for (const body of bodies) await assert.rejects(resolveDownloadAddress('https://files.example/list', { fetchImpl: async () => html(body) }), code('RESOLVE_EMPTY'))
  await assert.rejects(resolveDownloadAddress('https://files.example/index.html', { fetchImpl: async () => binary('not really a file') }), code('RESOLVE_EMPTY'))
  await assert.rejects(resolveDownloadAddress('https://files.example/login', { fetchImpl: async () => binary('login data') }), code('RESOLVE_EMPTY'))
  let calls = 0
  for (const address of ['https://github.com/login', REPO + '/issues', REPO + '/tree', REPO + '/blob/main']) {
    await assert.rejects(resolveDownloadAddress(address, { fetchImpl: async () => { calls += 1; return html(''); } }), code('RESOLVE_EMPTY'))
  }
  assert.equal(calls, 0, 'unsupported GitHub routes must not be mistaken for downloadable pages')
})

await test('Direct links: one file, final URL, filename*, plain text/binary, and release/download keeps direct flow', async () => {
  const fetchImpl = async () => {
    const response = binary('PK file', { 'content-disposition': "attachment; filename=old.zip; filename*=UTF-8''%E4%B8%AD%E6%96%87.zip", 'content-length': '3000000000' })
    Object.defineProperty(response, 'url', { value: 'https://cdn.example/final.bin?signature=yes' })
    return response
  }
  const value = await resolveDownloadAddress('https://files.example/get', { fetchImpl })
  shape(value)
  assert.equal(value.type, 'direct')
  assert.equal(value.url, 'https://cdn.example/final.bin?signature=yes')
  assert.equal(value.items[0].name, '中文.zip')
  assert.equal(value.items[0].size, 3000000000)
  assert.equal(value.parentUrl, null)
  assert.deepEqual(value.views, [])
  const text = await resolveDownloadAddress('https://files.example/a%20b.txt', { fetchImpl: async () => new Response('hello', { headers: { 'content-type': 'text/plain' } }) })
  assert.equal(text.items[0].name, 'a b.txt')
  const githubDownload = await resolveDownloadAddress(REPO + '/releases/download/v2/app.apk', { fetchImpl: async () => binary() })
  assert.equal(githubDownload.type, 'direct')
  assert.equal(githubDownload.items[0].name, 'app.apk')
  const zero = await resolveDownloadAddress('https://files.example/zero.bin', { fetchImpl: async () => binary(null, { 'content-length': '0' }) })
  assert.equal(zero.items[0].size, 0)
})

await test('Binary file sniffing cancels after the first chunk and never consumes the whole file', async () => {
  let reads = 0
  let cancels = 0
  let releases = 0
  const response = {
    ok: true, status: 200, headers: new Headers({ 'content-type': 'application/octet-stream', 'content-length': '999999999' }),
    body: { getReader: () => ({
      read: async () => { reads += 1; if (reads > 1) throw new Error('full file was read'); return { done: false, value: Buffer.from('PK first chunk') } },
      cancel: async () => { cancels += 1 }, releaseLock: () => { releases += 1 },
    }) },
  }
  const value = await resolveDownloadAddress('https://files.example/huge.zip', { fetchImpl: async () => response })
  assert.equal(value.type, 'direct')
  assert.equal(reads, 1)
  assert.equal(cancels, 1)
  assert.equal(releases, 1)
})

await test('Mislabeled/split HTML is detected before a .zip URL is treated as a direct file', async () => {
  const chunks = ['<ht', 'ml><title>Welcome</title><a href="home.html">Home</a></html>']
  const stream = new ReadableStream({ pull(controller) { if (chunks.length) controller.enqueue(Buffer.from(chunks.shift())); else controller.close() } })
  const response = new Response(stream, { headers: { 'content-type': 'application/octet-stream' } })
  await assert.rejects(resolveDownloadAddress('https://files.example/pretend.zip', { fetchImpl: async () => response }), code('RESOLVE_EMPTY'))
  assert.equal(stream.locked, false)
})

await test('Invalid protocols, malformed input and redirected illegal protocols are rejected', async () => {
  let calls = 0
  const fetchImpl = async () => { calls += 1; return binary() }
  for (const address of ['', 'github.com/owner/repo', 'ftp://files.example/x.zip', 'file:///tmp/a.zip', 'javascript:alert(1)', 'data:text/html,hi', 'https://', 'https://user:password@files.example/a.zip', null]) {
    await assert.rejects(resolveDownloadAddress(address, { fetchImpl }), code('BAD_URL'))
  }
  assert.equal(calls, 0)
  const redirected = binary()
  Object.defineProperty(redirected, 'url', { value: 'file:///etc/secret' })
  await assert.rejects(resolveDownloadAddress('https://files.example/file', { fetchImpl: async () => redirected }), code('BAD_URL'))
})

await test('HTTP, DNS, GitHub auth/rate limits and invalid API JSON keep explicit errors', async () => {
  await assert.rejects(resolveDownloadAddress('https://files.example/missing', { fetchImpl: async () => new Response('missing', { status: 404 }) }), code('HTTP_404'))
  await assert.rejects(resolveDownloadAddress('https://files.example/bad', { fetchImpl: async () => new Response('', { status: 503 }) }), code('HTTP_5XX'))
  const dns = new TypeError('fetch failed', { cause: Object.assign(new Error('dns'), { code: 'ENOTFOUND' }) })
  await assert.rejects(resolveDownloadAddress('https://files.example/dns', { fetchImpl: async () => { throw dns } }), code('DNS_NOT_FOUND'))
  for (const status of [401, 404]) await assert.rejects(resolveDownloadAddress(REPO, { fetchImpl: async () => json({ message: 'Not Found' }, status) }), code('RESOLVE_GITHUB_AUTH'))
  await assert.rejects(resolveDownloadAddress(REPO, { fetchImpl: async () => json({ message: 'no access' }, 403) }), code('RESOLVE_GITHUB_AUTH'))
  for (const response of [json({}, 429), json({}, 403, { 'x-ratelimit-remaining': '0' }), json({ message: 'API rate limit exceeded' }, 403)]) {
    await assert.rejects(resolveDownloadAddress(REPO, { fetchImpl: async () => response }), code('RESOLVE_RATE_LIMIT'))
  }
  await assert.rejects(resolveDownloadAddress(REPO, { fetchImpl: async () => new Response('invalid JSON') }), code('RESOLVE_EMPTY'))
  await assert.rejects(resolveDownloadAddress(REPO, { fetchImpl: rootFetch([]).fetchImpl }), code('RESOLVE_EMPTY'))
  await assert.rejects(resolveDownloadAddress(REPO + '/releases', { fetchImpl: async () => json([]) }), code('RESOLVE_EMPTY'))
})

await test('Whole-operation timeout: never-answering fetch, abort-ignoring fetch and late response cleanup', async () => {
  let passedSignal
  await boundedFailure(resolveDownloadAddress('https://files.example/slow.zip', { timeoutMs: 30, fetchImpl: (_url, options) => { passedSignal = options.signal; return new Promise(() => {}) } }), 'RESOLVE_TIMEOUT')
  assert.equal(passedSignal.aborted, true)
  let lateCancelled = 0
  let timer
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: true, status: 200, body: { cancel: () => { lateCancelled += 1 } } }), 80)
  })
  try {
    await boundedFailure(resolveDownloadAddress('https://files.example/late.zip', { timeoutMs: 25, fetchImpl: () => late }), 'RESOLVE_TIMEOUT')
    await late
    await Promise.resolve()
    assert.equal(lateCancelled, 1, 'a response arriving after the deadline must have its body cancelled')
  } finally { clearTimeout(timer) }
})

await test('Stalled body read/cancel/text/json are bounded; reader cancel and release always run', async () => {
  let cancelled = 0
  let released = 0
  const response = {
    ok: true, status: 200, headers: new Headers({ 'content-type': 'text/html' }),
    body: { getReader: () => ({ read: () => new Promise(() => {}), cancel: () => { cancelled += 1; return new Promise(() => {}) }, releaseLock: () => { released += 1 } }) },
  }
  await boundedFailure(resolveDownloadAddress('https://files.example/list', { timeoutMs: 30, fetchImpl: async () => response }), 'RESOLVE_TIMEOUT')
  assert.equal(cancelled, 1)
  assert.equal(released, 1)
  await boundedFailure(resolveDownloadAddress('https://files.example/list', { timeoutMs: 30, fetchImpl: async () => ({ ok: true, headers: new Headers({ 'content-type': 'text/html' }), text: () => new Promise(() => {}) }) }), 'RESOLVE_TIMEOUT')
  await boundedFailure(resolveDownloadAddress(REPO, { timeoutMs: 30, fetchImpl: async () => ({ ok: true, json: () => new Promise(() => {}) }) }), 'RESOLVE_TIMEOUT')
})

await test('Deadline covers multiple API calls rather than restarting per fetch', async () => {
  const timers = new Set()
  const fetchImpl = (raw) => new Promise((resolve) => {
    const timer = setTimeout(() => { timers.delete(timer); resolve(raw === API ? json({ default_branch: 'main' }) : json([file('a.txt')])) }, 45)
    timers.add(timer)
  })
  try {
    await boundedFailure(resolveDownloadAddress(REPO, { fetchImpl, timeoutMs: 65 }), 'RESOLVE_TIMEOUT')
  } finally { for (const timer of timers) clearTimeout(timer) }
})

await test('Body size limits: declared and streamed oversize HTML/JSON cancel instead of buffering forever', async () => {
  const tooBig = 2 * 1024 * 1024 + 1
  await assert.rejects(resolveDownloadAddress('https://files.example/list', { fetchImpl: async () => html('<html></html>', { 'content-length': String(tooBig) }) }), (error) => { code('RESOLVE_LIMIT')(error); assert.equal(error.params.limit, '2 MiB'); return true })
  let cancelled = 0
  const stream = new ReadableStream({ start(controller) { controller.enqueue(Buffer.alloc(tooBig, 32)) }, cancel() { cancelled += 1 } })
  await assert.rejects(resolveDownloadAddress(REPO, { fetchImpl: async () => new Response(stream, { headers: { 'content-type': 'application/json' } }) }), code('RESOLVE_LIMIT'))
  assert.equal(cancelled, 1)
  assert.equal(stream.locked, false)
  await assert.rejects(resolveDownloadAddress('https://files.example/list', { fetchImpl: async () => ({ ok: true, headers: { 'Content-Type': 'text/html' }, text: async () => 'x'.repeat(tooBig) }) }), code('RESOLVE_LIMIT'))
})

await test('Cancellation: already aborted, during fetch, during body; retain the original reason', async () => {
  const pre = new AbortController()
  pre.abort()
  let calls = 0
  await assert.rejects(resolveDownloadAddress('https://files.example/a.zip', { signal: pre.signal, fetchImpl: async () => { calls += 1; return binary() } }), (error) => error === pre.signal.reason && error.name === 'AbortError')
  assert.equal(calls, 0)
  const controller = new AbortController()
  const reason = new Error('user cancelled resolution')
  let signal
  const timer = setTimeout(() => controller.abort(reason), 20)
  try {
    await assert.rejects(resolveDownloadAddress('https://files.example/a.zip', { signal: controller.signal, fetchImpl: (_url, options) => { signal = options.signal; return new Promise(() => {}) } }), (error) => error === reason)
    assert.equal(signal.aborted, true)
    assert.equal(signal.reason, reason)
  } finally { clearTimeout(timer) }
  const duringBody = new AbortController()
  let readerCancelled = 0
  const stalled = new Response(new ReadableStream({ cancel() { readerCancelled += 1 } }), { headers: { 'content-type': 'text/html' } })
  const bodyTimer = setTimeout(() => duringBody.abort(), 20)
  try {
    await assert.rejects(resolveDownloadAddress('https://files.example/list', { signal: duringBody.signal, fetchImpl: async () => stalled }), (error) => error === duringBody.signal.reason)
    assert.equal(readerCancelled, 1)
    assert.equal(stalled.body.locked, false)
  } finally { clearTimeout(bodyTimer) }
})

await test('Successful resolution removes upstream abort listeners and clears deadline timers', async () => {
  const originalSet = globalThis.setTimeout
  const originalClear = globalThis.clearTimeout
  const handles = new Set()
  let added = 0
  let removed = 0
  const signal = { aborted: false, addEventListener() { added += 1 }, removeEventListener() { removed += 1 } }
  globalThis.setTimeout = (...args) => { const timer = originalSet(...args); handles.add(timer); return timer }
  globalThis.clearTimeout = (timer) => { handles.delete(timer); return originalClear(timer) }
  try {
    await resolveDownloadAddress('https://files.example/a.zip', { signal, fetchImpl: async () => binary() })
    assert.equal(added, 1)
    assert.equal(removed, 1)
    assert.equal(handles.size, 0, 'success must not leave the 12s deadline timer alive')
  } finally { globalThis.setTimeout = originalSet; globalThis.clearTimeout = originalClear; for (const handle of handles) originalClear(handle) }
})

await test('Real loopback fetch: redirect, public list, direct file, never-response and stalled body', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') { res.writeHead(302, { location: '/a.zip' }); res.end(); return }
    if (req.url === '/a.zip') { res.writeHead(200, { 'content-type': 'application/zip', 'content-length': '3' }); res.end('ZIP'); return }
    if (req.url === '/list/') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><title>Index of /list/</title><a href="a.zip">a.zip</a></html>'); return }
    if (req.url === '/stalled') { res.writeHead(200, { 'content-type': 'text/html' }); res.flushHeaders(); res.write('<html>'); return }
    // /silent accepts a request without ever responding.
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const calls = []
  const fetchImpl = async (url, options) => { assert.equal(new URL(url).hostname, '127.0.0.1'); calls.push(url); return fetch(url, options) }
  try {
    const direct = await resolveDownloadAddress(base + '/redirect', { fetchImpl })
    assert.equal(direct.type, 'direct')
    assert.equal(direct.url, base + '/a.zip')
    assert.equal(direct.items[0].size, 3)
    const listing = await resolveDownloadAddress(base + '/list/', { fetchImpl })
    assert.equal(listing.items[0].url, base + '/list/a.zip')
    await boundedFailure(resolveDownloadAddress(base + '/silent', { fetchImpl, timeoutMs: 50 }), 'RESOLVE_TIMEOUT')
    await boundedFailure(resolveDownloadAddress(base + '/stalled', { fetchImpl, timeoutMs: 50 }), 'RESOLVE_TIMEOUT')
    assert.equal(calls.length, 4)
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

console.log('ok resolver suite:', cases, 'cases; injected/loopback network only')
