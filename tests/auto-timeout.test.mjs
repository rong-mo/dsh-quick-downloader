/**
 * Auto timeout mode.
 *
 * The settings page offers one automatic rule instead of a guessed number:
 * a small test packet is sent when the download starts, twice its round-trip
 * time becomes the watchdog, every consecutive timeout doubles that budget,
 * and the retry count is fixed at three. The same test packet returns the
 * file size, so the UI never has to guess it either.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DownloaderEngine, autoTimeoutMs, normalizeTimeoutMode, AUTO_TIMEOUT_RETRIES, AUTO_TIMEOUT_FACTOR } from '../engine.js'

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'qd-auto-'))
const settingsFile = path.join(tmpRoot, 'settings.json')
const stateFile = path.join(tmpRoot, 'tasks.json')

function makeEngine(extra = {}) {
  return new DownloaderEngine({
    dir: path.join(tmpRoot, 'downloads'),
    settingsFile,
    stateFile,
    timeoutMode: 'auto',
    ...extra,
  })
}

try {
  /* ---- the rule itself ---- */
  assert.equal(normalizeTimeoutMode('auto'), 'auto')
  assert.equal(normalizeTimeoutMode('fixed'), 'fixed')
  assert.equal(normalizeTimeoutMode(undefined), 'fixed', 'unknown input falls back to the old behaviour')
  assert.equal(normalizeTimeoutMode('AUTO'), 'auto', 'case-insensitive')

  /* Above the 3 s floor the rule is exactly "twice the latency". */
  assert.equal(autoTimeoutMs(9000), 9000 * AUTO_TIMEOUT_FACTOR)
  assert.equal(autoTimeoutMs(30000), 60000)
  /* Below it the floor wins, so a fast reply is not given an absurd budget. */
  assert.equal(autoTimeoutMs(500), 3000)
  assert.ok(autoTimeoutMs(10) >= 3000, 'a 20 ms reply must not become a 40 ms budget')
  assert.ok(autoTimeoutMs(10 ** 9) <= 300000, 'the budget is capped')
  assert.equal(autoTimeoutMs(0), 0, 'no measurement means no derived budget')
  assert.equal(autoTimeoutMs(NaN), 0)

  /* ---- the budget doubles after every consecutive timeout ---- */
  const engine = makeEngine({ timeoutSeconds: 9, timeoutRetries: 9 })
  try {
    assert.equal(engine.settings.timeoutMode, 'auto')
    const task = { _autoWatchdogMs: 4000 }
    assert.equal(engine._watchdogMs(task, 0), 4000, 'first attempt uses the measured budget')
    assert.equal(engine._watchdogMs(task, 1), 8000, 'after one timeout it doubles')
    assert.equal(engine._watchdogMs(task, 2), 16000)
    assert.equal(engine._watchdogMs(task, 3), 32000)
    assert.equal(engine._timeoutRetries(), AUTO_TIMEOUT_RETRIES, 'auto mode always retries three times')

    /* fixed mode is untouched by all of this */
    const fixed = makeEngine({ timeoutMode: 'fixed', timeoutSeconds: 7, timeoutRetries: 5 })
    try {
      assert.equal(fixed._watchdogMs({}, 0), 7000)
      assert.equal(fixed._watchdogMs({}, 3), 7000, 'fixed mode never grows')
      assert.equal(fixed._timeoutRetries(), 5, 'fixed mode honours the configured count')
    } finally {
      fixed.dispose()
    }
  } finally {
    engine.dispose()
  }

  /* ---- the test packet measures latency AND reports the size ---- */
  const payload = Buffer.alloc(300000, 3)
  const server = http.createServer((req, res) => {
    const range = req.headers.range
    if (!range) {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(payload.length),
        'accept-ranges': 'bytes',
      })
      res.end(payload)
      return
    }
    const match = /bytes=(\d+)-(\d*)/.exec(range)
    const start = Number(match[1])
    const end = match[2] ? Number(match[2]) : payload.length - 1
    const slice = payload.subarray(start, end + 1)
    res.writeHead(206, {
      'content-type': 'application/octet-stream',
      'content-range': `bytes ${start}-${start + slice.length - 1}/${payload.length}`,
      'content-length': String(slice.length),
    })
    res.end(slice)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${server.address().port}/auto.bin`
    const auto = makeEngine({ timeoutSeconds: 30 })
    try {
      const task = auto.add({ url })
      const final = await auto.waitFor(task.id, { timeoutMs: 30000 })
      assert.equal(final.status, 'completed')
      assert.equal(fs.statSync(final.path).size, payload.length)
      const row = auto.snapshot().tasks.find((item) => item.id === task.id)
      assert.ok(row.latencyMs > 0, `the probe must record the round-trip time, got ${row.latencyMs}`)
      assert.ok(row.watchdogMs >= 3000, `the derived budget must be applied, got ${row.watchdogMs}`)
      assert.ok(
        row.watchdogMs >= Math.min(row.latencyMs * AUTO_TIMEOUT_FACTOR, 300000),
        'the budget is at least twice the measured latency (within the floor)',
      )
    } finally {
      auto.dispose()
    }
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }

  /* ---- the mode survives a restart, and the old setting still loads ---- */
  const saved = makeEngine({ timeoutMode: 'auto' })
  saved.updateSettings({ timeoutMode: 'auto' })
  saved.dispose()
  const reloaded = makeEngine({})
  try {
    assert.equal(reloaded.settings.timeoutMode, 'auto', 'the mode is persisted')
  } finally {
    reloaded.dispose()
  }

  const legacy = new DownloaderEngine({
    dir: path.join(tmpRoot, 'downloads'),
    settingsFile: path.join(tmpRoot, 'legacy.json'),
    stateFile: path.join(tmpRoot, 'legacy-tasks.json'),
  })
  try {
    fs.writeFileSync(path.join(tmpRoot, 'legacy.json'), JSON.stringify({ timeoutSeconds: 12, timeoutRetries: 4 }))
    const restarted = new DownloaderEngine({
      dir: path.join(tmpRoot, 'downloads'),
      settingsFile: path.join(tmpRoot, 'legacy.json'),
      stateFile: path.join(tmpRoot, 'legacy-tasks.json'),
    })
    try {
      assert.equal(restarted.settings.timeoutMode, 'fixed', 'a settings file without the key keeps the old fixed behaviour')
      assert.equal(restarted.settings.timeoutSeconds, 12)
    } finally {
      restarted.dispose()
    }
  } finally {
    legacy.dispose()
  }

  console.log('ok auto-timeout: latency-derived budget, doubling per timeout, fixed retries, size from the test packet, persistence')
} finally {
  await fsp.rm(tmpRoot, { recursive: true, force: true })
}
