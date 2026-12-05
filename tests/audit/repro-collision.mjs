/**
 * MINIMAL REPRODUCTION — highest-severity audit finding.
 *
 * Two different sources are added at the same time; both advertise the same
 * filename. `DownloaderEngine._run()` calls `uniquePath()` (engine.js:201-214)
 * which only checks the final path and never reserves `<path>.part`, so both
 * tasks pick the SAME target path and write the same `.part` inode.
 *
 * Result: one task dies with ENOENT on rename and the surviving final file can
 * contain a byte-interleaved mix of both sources (hash matches NEITHER source).
 *
 * Run: node tests/audit/repro-collision.mjs   (exit 1 = defect reproduced)
 */
import {
  fs,
  path,
  sha,
  randomData,
  newEngine,
  makeTmpRoot,
  waitTerminal,
  startServer,
  cleanup,
  listDir,
  sleep,
} from './helpers.mjs'

const dir = await makeTmpRoot('repro-collision')
const dataA = randomData(1024 * 1024)
const dataB = randomData(1024 * 1024)
// Source A's LAST chunk is delayed: source B finishes and renames the shared
// .part first, then A keeps writing its own bytes into the already-final file
// through its still-open fd. This deterministically produces a mixed file.
const CHUNK = 256 * 1024
const fixtureA = await startServer({
  data: dataA,
  throttle: 1,
  disposition: 'attachment; filename="same.bin"',
  onRange: async (start) => {
    if (start === CHUNK) await sleep(500)
    return false
  },
})
// Source B is slower: it still finishes and renames the shared .part before
// source A's delayed chunk is written.
const fixtureB = await startServer({ data: dataB, throttle: 10, disposition: 'attachment; filename="same.bin"' })
const { engine } = newEngine(dir, { connections: 8, maxTasks: 2 })
let corrupt = false
try {
  const taskA = engine.add({ url: fixtureA.url })
  const taskB = engine.add({ url: fixtureB.url })
  const viewA = await waitTerminal(engine, taskA.id, { timeout: 30000 })
  const viewB = await waitTerminal(engine, taskB.id, { timeout: 30000 })
  const wantedA = sha(dataA)
  const wantedB = sha(dataB)
  console.log(`task A: status=${viewA.status} error=${JSON.stringify(viewA.error)} path=${viewA.path}`)
  console.log(`task B: status=${viewB.status} error=${JSON.stringify(viewB.error)} path=${viewB.path}`)
  for (const name of listDir(dir)) {
    if (name.endsWith('.part') || name === 'state.json' || name === 'settings.json') continue
    const file = path.join(dir, name)
    const got = sha(fs.readFileSync(file))
    const tag = got === wantedA ? 'A' : got === wantedB ? 'B' : 'MIXED(corrupt)'
    if (tag.startsWith('MIXED')) corrupt = true
    console.log(`file ${name}: size=${fs.statSync(file).size} sha=${got} -> ${tag}`)
  }
  console.log(`wanted A=${wantedA}`)
  console.log(`wanted B=${wantedB}`)
  if (viewA.status !== 'completed' || viewB.status !== 'completed') corrupt = true
  console.log(corrupt ? 'DEFECT REPRODUCED: concurrent same-name tasks corrupt/fail' : 'no defect observed')
} finally {
  engine.dispose()
  await fixtureA.close()
  await fixtureB.close()
  await cleanup(dir)
}
process.exitCode = corrupt ? 1 : 0
