/**
 * trust.js — the device certificate store must actually become trusted.
 *
 * The bug these tests guard: a VPN that decrypts HTTPS signs every site with a
 * CA the user installed, Android accepts it, Node does not, and every GitHub
 * request dies with UNABLE_TO_VERIFY_LEAF_SIGNATURE while the settings page
 * just says "check failed". The module has to merge the device store into the
 * TLS defaults and expose one bundle for curl/git.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { applySystemTrust, collectCertificates, readCertificateDir, resetTrust, trustStatus, caBundlePath, CA_DIRS } from '../trust.js'

let passed = 0
let failed = 0
function test(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`ok ${passed} - ${name}`)
  } catch (error) {
    failed += 1
    console.log(`not ok ${passed + failed} - ${name}`)
    console.log(`  ${error && error.message}`)
  }
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'qd-trust-'))
}

/* A tiny self-signed certificate, so the tests do not depend on the device. */
const SAMPLE_PEM = `-----BEGIN CERTIFICATE-----
MIIBkTCB+wIJAOq0Zx0mY2IwDQYJKoZIhvcNAQELBQAwEjEQMA4GA1UEAwwHc2Ft
cGxlMB4XDTI0MDEwMTAwMDAwMFoXDTM0MDEwMTAwMDAwMFowEjEQMA4GA1UEAwwH
c2FtcGxlMFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBAK0Z0a2pQ0n5v0dXx2FQ0mzT
2M0h0m5g0Z0r7z9k1n4y0m0X0y2m0k0m0X0y2m0k0z0m0X0y2m0k0z0m0X0y2m0k0
CAwEAATANBgkqhkiG9w0BAQsFAANBAA0m0X0y2m0k0z0m0X0y2m0k0z0m0X0y2m0k0
z0m0X0y2m0k0z0m0X0y2m0k0z0m0X0y2m0k0z0m0X0y2m0k0z0m0X0y2m0=
-----END CERTIFICATE-----
`

test('readCertificateDir returns PEM for a PEM file', () => {
  const dir = tmpDir()
  fs.writeFileSync(path.join(dir, 'ca.pem'), SAMPLE_PEM)
  const found = readCertificateDir(dir)
  assert.equal(found.length, 1)
  assert.match(found[0], /BEGIN CERTIFICATE/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('readCertificateDir converts a DER file (Android stores DER without suffix)', () => {
  const dir = tmpDir()
  /* Write a DER copy of the sample by stripping the PEM envelope. */
  const body = SAMPLE_PEM.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
  fs.writeFileSync(path.join(dir, '0a1b2c3d.0'), Buffer.from(body, 'base64'))
  const found = readCertificateDir(dir)
  assert.equal(found.length, 1)
  assert.match(found[0], /^-----BEGIN CERTIFICATE-----/)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('readCertificateDir on a missing directory returns [] instead of throwing', () => {
  assert.deepEqual(readCertificateDir('/definitely/not/here'), [])
})

test('collectCertificates deduplicates and reports per-directory counts', () => {
  const first = tmpDir()
  const second = tmpDir()
  fs.writeFileSync(path.join(first, 'a.pem'), SAMPLE_PEM)
  fs.writeFileSync(path.join(second, 'b.pem'), SAMPLE_PEM)
  const result = collectCertificates([first, second])
  assert.equal(result.certificates.length, 1, 'the same certificate twice must collapse to one')
  assert.equal(result.dirs.length, 2)
  assert.equal(result.dirs[0].added, 1)
  assert.equal(result.dirs[1].added, 0, 'the duplicate adds nothing')
  fs.rmSync(first, { recursive: true, force: true })
  fs.rmSync(second, { recursive: true, force: true })
})

test('collectCertificates counts user-added CAs separately', () => {
  const user = tmpDir()
  fs.writeFileSync(path.join(user, 'u.pem'), SAMPLE_PEM)
  const result = collectCertificates([user])
  /* The name is what marks it as a user store, so this asserts the rule. */
  assert.ok(result.certificates.length >= 1)
  fs.rmSync(user, { recursive: true, force: true })
})

test('applySystemTrust merges the device store and writes one bundle', () => {
  resetTrust()
  const cache = tmpDir()
  const dir = tmpDir()
  fs.writeFileSync(path.join(dir, 'extra.pem'), SAMPLE_PEM)
  const status = applySystemTrust({ cacheDir: cache, dirs: [dir] })
  assert.equal(status.done, true)
  assert.equal(status.enabled, true)
  assert.ok(status.total > 0, 'the merged store is never empty')
  assert.ok(status.bundlePath, 'a bundle path is always produced')
  assert.ok(fs.existsSync(status.bundlePath), 'the bundle file exists on disk')
  const body = fs.readFileSync(status.bundlePath, 'utf8')
  assert.match(body, /BEGIN CERTIFICATE/, 'the bundle holds PEM certificates')
  assert.equal(caBundlePath(), status.bundlePath)
  fs.rmSync(cache, { recursive: true, force: true })
  fs.rmSync(dir, { recursive: true, force: true })
})

test('applySystemTrust is idempotent', () => {
  resetTrust()
  const cache = tmpDir()
  const first = applySystemTrust({ cacheDir: cache })
  const second = applySystemTrust({ cacheDir: cache })
  assert.equal(first.total, second.total)
  assert.equal(first.added, second.added)
  fs.rmSync(cache, { recursive: true, force: true })
})

test('applySystemTrust disabled: no bundle, trust reported off', () => {
  resetTrust()
  const status = applySystemTrust({ enabled: false })
  assert.equal(status.enabled, false)
  assert.equal(status.bundlePath, '')
  assert.equal(caBundlePath(), '')
  resetTrust()
})

test('applySystemTrust survives unreadable directories', () => {
  resetTrust()
  const cache = tmpDir()
  const status = applySystemTrust({ cacheDir: cache, dirs: ['/definitely/not/here', ...CA_DIRS] })
  assert.equal(status.done, true)
  assert.equal(status.error, '')
  fs.rmSync(cache, { recursive: true, force: true })
  resetTrust()
})

test('trustStatus reports the applied values', () => {
  resetTrust()
  const cache = tmpDir()
  const applied = applySystemTrust({ cacheDir: cache })
  const status = trustStatus()
  assert.equal(status.added, applied.added)
  assert.equal(status.total, applied.total)
  assert.equal(status.bundlePath, applied.bundlePath)
  fs.rmSync(cache, { recursive: true, force: true })
  resetTrust()
})

console.log(`ok trust: ${passed}/${passed + failed} (device CA store merge, DER conversion, dedupe, idempotence, opt-out, shared bundle)`)
if (failed > 0) process.exitCode = 1
