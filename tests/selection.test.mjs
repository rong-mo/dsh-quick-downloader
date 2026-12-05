import assert from 'node:assert/strict'
import { DownloadSelection } from '../selection.js'

const calls = []
const engine = { add(request) { calls.push(request); return { id: 'task-' + calls.length, status: 'queued', ...request } } }
const listing = {
  type: 'page', url: 'https://example.test/files/', title: 'Files',
  items: [
    { id: 'a', name: 'a.bin', kind: 'file', url: 'https://example.test/files/a.bin', size: 12 },
    { id: 'b', name: 'b.bin', kind: 'file', url: 'https://example.test/files/b.bin' },
    { id: 'dir', name: 'sub', kind: 'directory', url: 'https://example.test/files/sub/' },
  ],
  parentUrl: null, views: [], warnings: [], truncated: false, nextUrl: null,
}
let now = 1
const selection = new DownloadSelection({ engine, now: () => now, ttlMs: 100, resolveImpl: async () => structuredClone(listing) })
const resolved = await selection.resolve(listing.url)
assert.equal(resolved.ok, true)
assert.ok(resolved.selectionId)
assert.equal(calls.length, 0, 'discovery never enqueues a file')
assert.equal(resolved.listing.items.length, 3)
resolved.listing.items[0].url = 'https://other.test/unselected.bin'
const single = selection.download({ selectionId: resolved.selectionId, ids: ['a'], dir: '/tmp/downloads', filename: 'mine.bin', connections: 8 })
assert.equal(single.count, 1)
assert.equal(calls[0].url, listing.items[0].url, 'the caller cannot mutate cached direct links')
assert.equal(calls[0].filename, 'mine.bin')
assert.equal(calls[0].connections, 8)
const multiple = selection.download({ selectionId: resolved.selectionId, ids: ['a', 'b', 'a'] })
assert.equal(multiple.count, 2, 'duplicate file ids are queued once per operation')
assert.deepEqual(calls.slice(1).map(call => call.filename), ['a.bin', 'b.bin'])
for (const ids of [[], ['dir'], ['nope'], ['a', 'dir'], ['a', 'nope'], [''], [123]]) {
  const before = calls.length
  assert.throws(() => selection.download({ selectionId: resolved.selectionId, ids }), error => error.code === 'SELECTION_INVALID')
  assert.equal(calls.length, before, 'invalid selections cannot partially enqueue files')
}
assert.throws(() => selection.download({ selectionId: resolved.selectionId, ids: ['a', 'b'], filename: 'one.bin' }), error => error.code === 'SELECTION_INVALID')
assert.throws(() => selection.download({ selectionId: 'missing', ids: ['a'] }), error => error.code === 'SELECTION_EXPIRED')
now = 102
assert.throws(() => selection.download({ selectionId: resolved.selectionId, ids: ['a'] }), error => error.code === 'SELECTION_EXPIRED')
assert.equal(selection.snapshots.size, 0)
for (let index = 0; index < 35; index++) await selection.resolve(listing.url)
assert.equal(selection.snapshots.size, 32, 'file lists have a bounded cache')
selection.dispose()
assert.equal(selection.snapshots.size, 0)
await assert.rejects(() => selection.resolve(listing.url), error => error.code === 'SELECTION_EXPIRED')

const inFlight = new DownloadSelection({ engine, resolveImpl: async (_url, { signal }) => new Promise((resolve, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), { once: true })
}) })
const pending = inFlight.resolve(listing.url)
inFlight.dispose()
await assert.rejects(pending, error => error.name === 'AbortError')
assert.equal(inFlight.snapshots.size, 0, 'disposed work cannot publish a stale snapshot')
console.log('ok selection: read-only resolve, single/multi queue, validation before enqueue, immutable URLs, TTL/cache bound, disposal')
