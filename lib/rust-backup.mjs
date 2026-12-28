import fs from 'node:fs'
import path from 'node:path'
import { appendLog, run } from './util.mjs'

const BIN_NAME = process.platform === 'win32' ? 'dsh-safety-core.exe' : 'dsh-safety-core'

export function rustCoreCandidates(cfg) {
  return [
    path.join(cfg.pluginDir, 'bin', BIN_NAME),
    path.join(cfg.pluginDir, 'rust', 'dsh-safety-core', 'target', 'release', BIN_NAME),
  ]
}

export function rustCorePath(cfg) {
  const candidates = rustCoreCandidates(cfg)
  return candidates.find(candidate => fs.existsSync(candidate)) || candidates[0]
}

export function isRustBackupEnabled(cfg) {
  const mode = String((cfg && cfg.backupEngine) || process.env.DSH_SAFETY_BACKUP_ENGINE || 'powershell').toLowerCase()
  return mode === 'rust'
}

function log(cfg, message) {
  try { fs.mkdirSync(path.dirname(cfg.logFile), { recursive: true }) } catch {}
  appendLog(cfg.logFile, '[engine] ' + message)
}

function renderError(result) {
  return String((result && (result.stderr || result.stdout)) || '').trim().split(/\r?\n/).slice(-6).join(' | ')
}

export async function runRustLocalBackup(cfg, { reason = 'dsh-safety', signal } = {}) {
  const bin = rustCorePath(cfg)
  if (!fs.existsSync(bin)) return { ok: false, error: 'Rust-ядро dsh-safety не собрано: ' + bin }
  const args = [
    'backup', '--mode', 'Manual', '--reason', reason,
    '--dsh-home', cfg.dshHome,
    '--profile-name', cfg.profile,
    '--safety-root', cfg.safetyRoot,
    '--protect-script', path.join(cfg.pluginDir, 'scripts', 'protect-credentials.ps1'),
  ]
  if (cfg.rustThreads !== undefined) args.push('--threads', String(cfg.rustThreads))
  if (cfg.rustZipLevel !== undefined) args.push('--level', String(cfg.rustZipLevel))
  log(cfg, 'local backup start (rust): ' + reason)
  let result
  try {
    result = await run(bin, args, { timeoutMs: cfg.backupTimeoutMs || 10 * 60 * 1000, signal })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(cfg, 'local backup spawn error (rust): ' + message)
    return { ok: false, error: message }
  }
  const stdout = result.stdout || ''
  const okLine = stdout.split(/\r?\n/).find(line => line.startsWith('BACKUP_OK ')) || ''
  const match = okLine.match(/([A-Za-z]:\\[^\r\n]+?\.zip)\b/)
  const zipPath = match ? match[1] : ''
  const ok = result.code === 0 && stdout.includes('DSH_SAFETY_BACKUP_OK') && Boolean(zipPath) && fs.existsSync(zipPath)
  if (!ok) {
    const tail = renderError(result)
    log(cfg, 'local backup FAIL (rust) code=' + result.code + ': ' + tail)
    return { ok: false, error: tail || ('код выхода ' + result.code), zipPath: zipPath || null, timedOut: Boolean(result.timedOut) }
  }
  let bytes = null
  try { bytes = fs.statSync(zipPath).size } catch {}
  log(cfg, 'local backup OK ' + zipPath)
  return { ok: true, zipPath, bytes, engine: 'rust' }
}

export async function runRustVerify(cfg, archive, { signal } = {}) {
  const bin = rustCorePath(cfg)
  if (!fs.existsSync(bin)) return { ok: false, error: 'Rust-ядро dsh-safety не собрано: ' + bin, raw: '' }
  const result = await run(bin, ['verify', '--archive', archive], { timeoutMs: cfg.backupTimeoutMs || 10 * 60 * 1000, signal })
  let report = null
  try { report = JSON.parse(result.stdout || '') } catch {}
  return { ok: result.code === 0 && Boolean(report && report.ok), report, raw: result.stdout || '', error: renderError(result) }
}

export async function runRustExtract(cfg, archive, destination, { force = false, signal } = {}) {
  const bin = rustCorePath(cfg)
  if (!fs.existsSync(bin)) return { ok: false, error: 'Rust-ядро dsh-safety не собрано: ' + bin }
  const args = ['extract', '--archive', archive, '--destination', destination]
  if (force) args.push('--force')
  const result = await run(bin, args, { timeoutMs: cfg.backupTimeoutMs || 10 * 60 * 1000, signal })
  return { ok: result.code === 0 && (result.stdout || '').includes('RESTORE_OK '), raw: result.stdout || '', error: renderError(result) }
}
