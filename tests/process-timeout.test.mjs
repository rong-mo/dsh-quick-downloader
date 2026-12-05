import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { runProcess } from '../installer.js'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qd-process-timeout-'))
const parent = path.join(root, 'parent.cjs')
const child = path.join(root, 'child.cjs')
try {
  await fs.writeFile(child, 'printf success\n')
  await fs.writeFile(parent, 'sleep 1.5 &\nwait\n')
  const started = Date.now()
  const result = await runProcess('sh', [parent], { timeoutMs: 150 })
  const elapsed = Date.now() - started
  console.log(JSON.stringify({ configuredTimeoutMs: 150, elapsedMs: elapsed, timedOut: result.timedOut, stderr: result.stderr }))
  assert.equal(result.timedOut, true)
  assert.ok(elapsed < 900, 'timeout must not wait for a descendant holding the stdout/stderr pipes')
  const abort = new AbortController()
  const cancelStarted = Date.now()
  const canceled = runProcess('sh', [parent], { timeoutMs: 5000, signal: abort.signal })
  setTimeout(() => abort.abort(), 150)
  await canceled
  assert.ok(Date.now() - cancelStarted < 900, 'abort also stops waiting for inherited pipes')
  const success = await runProcess('sh', [child], { timeoutMs: 3000 })
  assert.equal(success.code, 0)
  assert.equal(success.timedOut, false)
  console.log('ok process timeout: deadline, abort and normal child completion')
} finally {
  if (!root.startsWith(path.join(os.tmpdir(), 'qd-process-timeout-'))) throw new Error('Unexpected fixture directory')
  await fs.rm(root, { recursive: true, force: true })
}
