/**
 * dsh-quick-downloader — let Node and curl trust THIS device's certificates.
 *
 * Android ships its own trust store, and a VPN or proxy client that decrypts
 * HTTPS (Clash/SteamTools/v2ray with "TLS 解密" on) signs every site with a CA
 * it installs into the *user* store. The system browser accepts that CA, but
 * Node only trusts the ~120 Mozilla roots bundled with it — so every GitHub
 * request dies with `UNABLE_TO_VERIFY_LEAF_SIGNATURE` and the user sees an
 * install that "cannot reach GitHub" even though the phone can.
 *
 * This module copies the device store (system + user-added) into the TLS
 * defaults of the running process and writes the same bundle to disk so curl
 * (`--cacert`) and git (`GIT_SSL_CAINFO`) verify with it too.
 *
 * Trusting the user store is an explicit consent already given on this device:
 * a CA only lands in `cacerts-added` when the user installs it themselves. It
 * is still a setting (`trustCa`), because someone may prefer strict Mozilla
 * roots and a VPN in "route only" mode.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'

/** Where Android keeps CA certificates: system, APEX and per-user additions. */
export const CA_DIRS = [
  '/apex/com.android.conscrypt/cacerts',
  '/system/etc/security/cacerts',
  '/data/misc/user/0/cacerts-added',
]

const PEM_BEGIN = '-----BEGIN CERTIFICATE-----'

let bundlePath = ''
let applied = { done: false, enabled: true, added: 0, total: 0, dirs: [], userCas: 0, bundlePath: '', error: '' }

function isPem(text) {
  return typeof text === 'string' && text.includes(PEM_BEGIN)
}

/** Android stores DER files without a suffix; Node wants PEM. */
function toPem(buffer) {
  const text = buffer.toString('utf8')
  if (isPem(text)) return text.trim()
  const body = buffer.toString('base64').match(/.{1,64}/g)
  if (!body) return ''
  return `${PEM_BEGIN}\n${body.join('\n')}\n-----END CERTIFICATE-----\n`
}

/** Every certificate in one directory, as PEM. Missing/unreadable dirs return []. */
export function readCertificateDir(dir) {
  const found = []
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch {
    return found
  }
  for (const name of names) {
    const file = path.join(dir, name)
    try {
      const stat = fs.statSync(file)
      if (!stat.isFile()) continue
      const pem = toPem(fs.readFileSync(file))
      if (pem) found.push(pem)
    } catch { /* unreadable certificate: skip it */ }
  }
  return found
}

/** Certificates from every readable store, deduplicated, plus per-store counts. */
export function collectCertificates(dirs = CA_DIRS) {
  const seen = new Set()
  const certificates = []
  const report = []
  let userCas = 0
  for (const dir of dirs) {
    const rows = readCertificateDir(dir)
    let fresh = 0
    for (const pem of rows) {
      const key = pem.replace(/\s+/g, '')
      if (seen.has(key)) continue
      seen.add(key)
      certificates.push(pem)
      fresh += 1
    }
    if (dir.includes('cacerts-added') || dir.includes('cacerts-removed')) userCas += rows.length
    report.push({ dir, found: rows.length, added: fresh })
  }
  return { certificates, dirs: report, userCas }
}

/** Path of the shared CA bundle for curl/git, or '' when trust is off. */
export function caBundlePath() {
  return bundlePath
}

/** What the settings page shows about certificate trust. */
export function trustStatus() {
  return { ...applied, bundlePath }
}

function writeBundle(file, certificates) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const body = `${certificates.map((pem) => (pem.endsWith('\n') ? pem : `${pem}\n`)).join('')}`
    fs.writeFileSync(file, body)
    return file
  } catch {
    return ''
  }
}

/**
 * Make this process (Node fetch, curl, git) trust the device certificate store.
 *
 * Idempotent: the first call applies the trust, later calls only report it.
 * Never throws — a download must not fail because a CA directory was missing.
 *
 * @param options.cacheDir  where to write the shared bundle (default: temp dir)
 * @param options.enabled   false keeps the built-in Mozilla roots only
 */
export function applySystemTrust(options = {}) {
  const enabled = options.enabled !== false
  if (applied.done && applied.enabled === enabled) return trustStatus()
  if (!enabled) {
    bundlePath = ''
    applied = { done: true, enabled: false, added: 0, total: 0, dirs: [], userCas: 0, bundlePath: '', error: '' }
    return trustStatus()
  }
  let base = []
  try {
    if (typeof tls.getCACertificates === 'function') base = tls.getCACertificates('default') || []
  } catch { /* fall back to whatever Node trusts by default */ }
  const collected = collectCertificates(options.dirs)
  const seen = new Set(base.map((pem) => String(pem).replace(/\s+/g, '')))
  const merged = [...base]
  let added = 0
  for (const pem of collected.certificates) {
    const key = pem.replace(/\s+/g, '')
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(pem)
    added += 1
  }
  let error = ''
  if (added > 0 && typeof tls.setDefaultCACertificates === 'function') {
    try {
      tls.setDefaultCACertificates(merged)
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure)
    }
  }
  const dir = options.cacheDir || path.join(os.tmpdir(), 'dsh-quick-downloader')
  bundlePath = merged.length ? writeBundle(path.join(dir, 'ca-bundle.pem'), merged) : ''
  applied = {
    done: true,
    enabled: true,
    added,
    total: merged.length,
    dirs: collected.dirs,
    userCas: collected.userCas,
    bundlePath,
    error,
  }
  return trustStatus()
}

/** Forget the applied trust (tests, or the setting being turned off). */
export function resetTrust() {
  bundlePath = ''
  applied = { done: false, enabled: true, added: 0, total: 0, dirs: [], userCas: 0, bundlePath: '', error: '' }
}
