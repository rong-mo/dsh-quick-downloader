/**
 * Run every audit suite and print an aggregate summary.
 *
 *   node tests/audit/run-all.mjs
 *
 * Each suite is also runnable on its own (node tests/audit/01-content.mjs …).
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const suites = ['01-content.mjs', '02-lifecycle.mjs', '03-faults.mjs', '04-extras.mjs']

const rows = []
let failedSuites = 0
for (const file of suites) {
  console.log(`\n########## ${file} ##########`)
  // NOTE: in Termux `process.execPath` is the Android linker, so spawn the
  // `node` from PATH instead.
  const result = spawnSync('node', [path.join(here, file)], {
    cwd: here,
    encoding: 'utf8',
    timeout: 300000,
  })
  process.stdout.write(result.stdout || '')
  process.stderr.write(result.stderr || '')
  if (result.status !== 0) failedSuites += 1
  for (const match of (result.stdout || '').matchAll(/^AUDIT_RESULT (.+)$/gm)) {
    try { rows.push(JSON.parse(match[1])) } catch { /* ignore */ }
  }
  if (result.error) console.error(`runner error for ${file}: ${result.error.message}`)
}

const total = rows.reduce((sum, row) => sum + row.total, 0)
const passed = rows.reduce((sum, row) => sum + row.passed, 0)
const failed = rows.reduce((sum, row) => sum + row.failed, 0)
console.log('\n================ AGGREGATE ================')
for (const row of rows) console.log(`${row.suite}: ${row.passed}/${row.total} passed, ${row.failed} failed`)
console.log(`TOTAL: ${passed}/${total} passed, ${failed} failed (${failedSuites} suite(s) exited non-zero)`)
process.exitCode = failed || failedSuites ? 1 : 0
