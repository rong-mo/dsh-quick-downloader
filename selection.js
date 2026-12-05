/** Address discovery and explicit selection, shared by HTTP and agent tools. */
import { randomUUID } from 'node:crypto'
import { DownloadError } from './errors.js'
import { resolveDownloadAddress } from './resolver.js'

const SNAPSHOT_TTL_MS = 10 * 60 * 1000
const MAX_SNAPSHOTS = 32
const MAX_SELECTION = 500

export class DownloadSelection {
  constructor({ engine, fetchImpl, resolveImpl = resolveDownloadAddress, ttlMs = SNAPSHOT_TTL_MS, now = Date.now } = {}) {
    this.engine = engine
    this.fetchImpl = fetchImpl
    this.resolveImpl = resolveImpl
    this.ttlMs = ttlMs
    this.now = now
    this.snapshots = new Map()
    this.controllers = new Set()
    this.disposed = false
  }

  prune() {
    const time = this.now()
    for (const [id, snapshot] of this.snapshots) {
      if (snapshot.expiresAt <= time) this.snapshots.delete(id)
    }
  }

  async resolve(url, { signal, expand = false } = {}) {
    if (this.disposed) throw new DownloadError('SELECTION_EXPIRED')
    const controller = new AbortController()
    const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
    this.controllers.add(controller)
    try {
      combined.throwIfAborted()
      const listing = await this.resolveImpl(url, { fetchImpl: this.fetchImpl, signal: combined, expand })
      combined.throwIfAborted()
      if (this.disposed) throw new DownloadError('SELECTION_EXPIRED')
      this.prune()
      while (this.snapshots.size >= MAX_SNAPSHOTS) this.snapshots.delete(this.snapshots.keys().next().value)
      const selectionId = randomUUID()
      // Neither an HTTP caller nor a tool may alter the cached URLs via its view.
      this.snapshots.set(selectionId, { listing: structuredClone(listing), expiresAt: this.now() + this.ttlMs })
      /* A folder listing carries the whole tree, which the browse view shows
         as a single selectable row instead of thousands of file rows. */
      const response = { ok: true, selectionId, listing }
      if (listing.folder) response.folder = listing.folder
      return response
    } finally {
      this.controllers.delete(controller)
    }
  }

  download({ selectionId, ids, dir, filename, connections, folder = true } = {}) {
    this.prune()
    const snapshot = this.snapshots.get(selectionId)
    if (this.disposed || !snapshot) throw new DownloadError('SELECTION_EXPIRED')
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_SELECTION || ids.some(id => typeof id !== 'string' || !id)) {
      throw new DownloadError('SELECTION_INVALID')
    }
    const selected = [...new Set(ids)]
    const byId = new Map(snapshot.listing.items.map(item => [item.id, item]))
    /* Whole folder: one container task that queues every file inside it. */
    if (folder && snapshot.listing.folder && selected.some((id) => id === snapshot.listing.folder.id)) {
      if (selected.length > 1) throw new DownloadError('SELECTION_INVALID')
      const listing = snapshot.listing
      const task = this.engine.addFolder({
        url: listing.url,
        name: listing.folder.name,
        files: listing.folder.files,
        archiveUrl: listing.folder.archiveUrl,
        scanned: listing.folder.scanned,
        truncated: listing.folder.truncated,
        dir,
        connections,
      })
      return { ok: true, tasks: [task], count: 1 }
    }
    const customName = typeof filename === 'string' ? filename.trim() : ''
    if (selected.length > 1 && customName) throw new DownloadError('SELECTION_INVALID')
    // Validate the complete selection BEFORE adding anything to the queue.
    const requests = selected.map(id => {
      const item = byId.get(id)
      if (!item || item.kind !== 'file') throw new DownloadError('SELECTION_INVALID')
      let parsed
      try { parsed = new URL(item.url) } catch { throw new DownloadError('SELECTION_INVALID') }
      if (!['http:', 'https:'].includes(parsed.protocol)) throw new DownloadError('SELECTION_INVALID')
      return { url: item.url, dir, filename: customName || item.name || undefined, connections }
    })
    const tasks = requests.map(request => this.engine.add(request))
    return { ok: true, tasks, count: tasks.length }
  }

  dispose() {
    this.disposed = true
    for (const controller of this.controllers) controller.abort()
    this.controllers.clear()
    this.snapshots.clear()
  }
}
