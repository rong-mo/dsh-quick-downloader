/**
 * Directory browsing for the download-folder picker.
 *
 * The picker must be able to leave the directory it starts in: on POSIX the
 * single root is '/', but on Windows every drive is its own tree and
 * `dirname('C:\\') === 'C:\\'`, so a parent-only walk is trapped on one drive.
 * The listing therefore carries the mounted roots as jump targets.
 */
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { browseDirectories, filesystemRoots, makeDirectory, ensureWritableDir } from '../engine.js'

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-quick-downloader-browse-'))

/* A listing always offers the roots, so the picker can change drive. */
{
  const listing = await browseDirectories(tmpRoot)
  assert.ok(Array.isArray(listing.roots), 'the listing carries the filesystem roots')
  assert.ok(listing.roots.length >= 1, 'at least one root is offered')
  for (const root of listing.roots) assert.ok(path.isAbsolute(root), 'every root is an absolute path: ' + root)
  assert.equal(listing.path, path.resolve(tmpRoot), 'the listing reports the resolved directory')
}

/* The roots are stable and platform-shaped: one POSIX root, drive letters on Windows. */
{
  const roots = filesystemRoots()
  if (process.platform === 'win32') {
    for (const root of roots) assert.match(root, /^[A-Za-z]:\\$/, 'a Windows root is a drive: ' + root)
  } else {
    assert.deepEqual(roots, ['/'], 'POSIX has the single root')
  }
}

/* Child directories are listed and sorted; files are not offered. */
{
  await fsp.mkdir(path.join(tmpRoot, 'zeta'))
  await fsp.mkdir(path.join(tmpRoot, 'alpha'))
  await fsp.writeFile(path.join(tmpRoot, 'file.txt'), 'x')
  const listing = await browseDirectories(tmpRoot)
  assert.deepEqual(listing.dirs.map((entry) => entry.name).sort(), ['alpha', 'zeta'], 'only directories are listed')
  assert.ok(listing.writable, 'a fresh temp directory is writable')
  assert.equal(listing.parent, path.dirname(path.resolve(tmpRoot)), 'the parent is offered for the up row')
}

/* An unreadable directory reports the failure instead of a half listing. */
{
  const missing = path.join(tmpRoot, 'missing-subdir')
  await assert.rejects(() => browseDirectories(missing), /ENOENT/, 'a missing directory is an error, not an empty listing')
}

/* Creating a folder lands inside the chosen directory and rejects path tricks. */
{
  const created = await makeDirectory(tmpRoot, 'nested')
  assert.equal(created, path.join(path.resolve(tmpRoot), 'nested'))
  assert.ok((await fsp.stat(created)).isDirectory(), 'the folder exists after creation')
  /* A traversal name is flattened to its last segment, so it can never leave the
     chosen directory: '../escape' becomes 'escape' inside tmpRoot. */
  const flat = await makeDirectory(tmpRoot, '../escape')
  assert.equal(path.dirname(flat), path.resolve(tmpRoot), 'a traversal name stays inside the chosen directory')
  assert.equal(path.basename(flat), 'escape', 'the name keeps its last segment only')
  await assert.rejects(() => makeDirectory(tmpRoot, '...'), /INVALID_NAME/, 'a name that sanitizes to empty is refused')
}

/* ensureWritableDir creates the chain and returns the resolved path. */
{
  const deep = path.join(tmpRoot, 'a', 'b', 'c')
  const resolved = await ensureWritableDir(deep)
  assert.equal(resolved, path.resolve(deep))
  assert.ok((await fsp.stat(resolved)).isDirectory(), 'the chain exists')
}

await fsp.rm(tmpRoot, { recursive: true, force: true })
console.log('browse.test.mjs ok')
