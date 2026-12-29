import fs from 'node:fs'
import path from 'node:path'
import {
  appendLog,
  formatBytes,
  nowIso,
  shortSha,
} from './util.mjs'
import {
  collectRemoteStatus,
  syncEverything,
} from './sync.mjs'
import {
  computeFingerprint,
  getPendingChange,
  loadState,
  saveState,
} from './fingerprint.mjs'
import { captureAllBaseline } from './scope.mjs'
import { isRustBackupEnabled, runRustLocalBackup } from './rust-backup.mjs'
import { prechangeSummary } from './improvement.mjs'

export const ACTION_MODES = ['full', 'local', 'github']
export const MODE_LABELS = {
  full: 'локально + GitHub',
  local: 'только локально',
  github: 'только GitHub',
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function log(cfg, message) {
  appendLog(cfg.logFile, `[engine] ${message}`)
}

function newestManualBackup(cfg) {
  const dir = path.join(cfg.safetyRoot, 'backups', 'manual')
  try {
    const files = fs.readdirSync(dir)
      .filter(name => /^manual-.*\.zip$/.test(name))
      .map(name => ({ name, full: path.join(dir, name), mtimeMs: fs.statSync(path.join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    return files[0]?.full || null
  } catch {
    return null
  }
}

export function lastBackupInfo(cfg, state = loadState(cfg)) {
  const candidates = []
  if (state.lastBackupPath && fs.existsSync(state.lastBackupPath)) {
    candidates.push(state.lastBackupPath)
  }
  const newest = newestManualBackup(cfg)
  if (newest) candidates.push(newest)
  if (candidates.length === 0) return null
  const file = candidates.find(item => fs.existsSync(item)) || candidates[0]
  try {
    const st = fs.statSync(file)
    return { path: file, name: path.basename(file), bytes: st.size, mtimeMs: st.mtimeMs }
  } catch {
    return { path: file, name: path.basename(file), bytes: null, mtimeMs: null }
  }
}

/**
 * Run the existing proven PowerShell backup entry point. The plugin never
 * bypasses -UserRequested: the call is made only after the user chose a
 * backup action or explicitly asked the assistant to run one.
 */
export async function runLocalBackup(cfg, { reason = 'dsh-safety', signal } = {}) {
  if (isRustBackupEnabled(cfg)) return await runRustLocalBackup(cfg, { reason, signal })
  if (!fs.existsSync(cfg.backupEntry)) {
    return { ok: false, error: `не найден ${cfg.backupEntry}` }
  }
  log(cfg, `local backup start: ${reason}`)
  let result
  try {
    const { run } = await import('./util.mjs')
    result = await run('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', cfg.backupEntry,
      '-UserRequested',
      '-Reason', reason,
      '-DshHome', cfg.dshHome,
      '-ProfileName', cfg.profile,
      '-SafetyRoot', cfg.safetyRoot,
    ], { timeoutMs: cfg.backupTimeoutMs || 10 * 60 * 1000, signal })
  } catch (error) {
    log(cfg, `local backup spawn error: ${errorText(error)}`)
    return { ok: false, error: errorText(error) }
  }
  const stdout = result.stdout || ''
  const okLine = stdout.split(/\r?\n/).find(line => line.startsWith('BACKUP_OK ')) || ''
  const match = okLine.match(/([A-Za-z]:\\[^\r\n]+?\.zip)\b/)
  const zipPath = match ? match[1] : newestManualBackup(cfg)
  const ok = result.code === 0 && stdout.includes('DSH_SAFETY_BACKUP_OK') && Boolean(zipPath) && fs.existsSync(zipPath)
  if (!ok) {
    const tail = (result.stderr || stdout || '').trim().split(/\r?\n/).slice(-6).join(' | ')
    log(cfg, `local backup FAIL code=${result.code}: ${tail}`)
    return { ok: false, error: tail || `код выхода ${result.code}`, zipPath: zipPath || null, timedOut: Boolean(result.timedOut) }
  }
  let bytes = null
  try { bytes = fs.statSync(zipPath).size } catch {}
  log(cfg, `local backup OK ${zipPath}`)
  return { ok: true, zipPath, bytes }
}

/**
 * Execute a backup/sync action and store the current fingerprint as handled.
 * This prevents the automatic card from re-offering the same already answered
 * change set, while the next real change gets a fresh offer.
 */
export async function runSafetyAction(mode, cfg, { reason, signal, onProgress } = {}) {
  if (!ACTION_MODES.includes(mode)) throw new Error(`неизвестный режим DSH-Safety: ${mode}`)
  const startedAt = nowIso()
  const report = {
    ok: false,
    mode,
    label: MODE_LABELS[mode],
    startedAt,
    finishedAt: null,
    backup: null,
    github: null,
    errors: [],
  }
  const state = loadState(cfg)
  if (mode === 'full' || mode === 'local') {
    if (onProgress) onProgress({ phase: 'backup' })
    report.backup = await runLocalBackup(cfg, {
      reason: reason || (mode === 'local' ? 'DSH-Safety: только локальный бэкап' : 'DSH-Safety: локальный бэкап + GitHub'),
      signal,
    })
    if (!report.backup.ok) report.errors.push(`локальный снимок: ${report.backup.error}`)
  }
  if (mode === 'full' || mode === 'github') {
    if (onProgress) onProgress({ phase: 'github' })
    try {
      report.github = await syncEverything(cfg, { signal, onProgress })
      if (!report.github.ok) report.errors.push(...report.github.errors)
    } catch (error) {
      report.github = { ok: false, error: errorText(error), errors: [errorText(error)], plugins: [], settings: null }
      report.errors.push(`GitHub: ${errorText(error)}`)
    }
  }
  report.ok = report.errors.length === 0
  report.finishedAt = nowIso()

  const nextState = loadState(cfg)
  nextState.lastActionAt = report.finishedAt
  nextState.lastActionMode = mode
  nextState.lastActionOk = report.ok
  if (report.backup?.ok) {
    nextState.lastBackupAt = report.finishedAt
    nextState.lastBackupPath = report.backup.zipPath
    nextState.lastBackupBytes = report.backup.bytes
  }
  if (report.github?.ok) {
    nextState.lastSyncAt = report.finishedAt
    nextState.lastSyncOk = true
    nextState.lastSyncError = null
    nextState.lastSyncRepo = report.github.repo || null
    nextState.lastSyncLogicalName = report.github.logicalName || null
    nextState.lastSyncCommit = report.github.commit || null
    nextState.lastSyncPlugins = Object.fromEntries((report.github.plugins || []).map(item => [item.id, {
      ok: item.ok,
      action: item.action || null,
      path: item.path || null,
      version: item.version || null,
      fileCount: item.fileCount ?? item.files ?? null,
      error: item.error || null,
    }]))
    nextState.lastSettingsSync = {
      ok: report.github.settings?.ok || false,
      action: report.github.settings?.action || null,
      path: report.github.settings?.path || null,
      files: report.github.settings?.files ?? null,
      credentialsEncrypted: report.github.settings?.credentialsEncrypted ?? null,
    }
  } else if (report.github) {
    nextState.lastSyncAt = report.finishedAt
    nextState.lastSyncOk = false
    nextState.lastSyncError = (report.github.errors || [report.github.error || 'неизвестная ошибка']).join('; ')
  }
  try {
    nextState.baselineFingerprint = await computeFingerprint(cfg)
    nextState.artifactBaseline = captureAllBaseline(cfg)
    nextState.lastHandledAt = report.finishedAt
  } catch (error) {
    log(cfg, `fingerprint after action failed: ${errorText(error)}`)
  }
  nextState.lastMode = mode
  saveState(cfg, nextState)
  log(cfg, `action ${mode} finished ok=${report.ok}`)
  return report
}

function statusIcon(item) {
  if (item.error) return '⚠️ ошибка'
  if (!item.exists) return '⚠️ нет на GitHub'
  if (item.inSync) return '✅ синхронизирован'
  if (!item.localSha) return '⚠️ локально ещё не синхронизирован'
  if (!item.remoteSha) return '⚠️ ветка на GitHub пуста'
  return '⚠️ есть расхождения'
}

export async function getStatusReport(cfg, { checkRemote = true } = {}) {
  const state = loadState(cfg)
  let pending
  try {
    pending = await getPendingChange(cfg, state)
  } catch (error) {
    pending = { changed: null, hasBaseline: Boolean(state.baselineFingerprint), error: errorText(error) }
  }
  const remote = checkRemote ? await collectRemoteStatus(cfg) : { available: false, skipped: true, repos: [], settings: null }
  const backup = lastBackupInfo(cfg, state)
  const lines = []
  lines.push('DSH-Safety — статус')
  if (pending.changed === true) lines.push('Изменения, требующие внимания: есть (плагины или настройки изменились после последнего обработанного бэкапа).')
  else if (pending.changed === false) lines.push('Изменения, требующие внимания: нет.')
  else lines.push(`Изменения: не удалось вычислить${pending.error ? ` (${pending.error})` : ''}.`)
  if (!pending.hasBaseline) lines.push('Базовая точка изменений ещё не зафиксирована; при следующем действии она будет создана.')
  if (backup) {
    lines.push(`Последний локальный снимок: ${backup.name}${backup.bytes ? ` (${formatBytes(backup.bytes)})` : ''}`)
  } else {
    lines.push('Последний локальный снимок: не найден.')
  }
  if (state.lastScopedAt) {
    lines.push(`Последний сессионный (scoped) бэкап: ${state.lastScopedAt} — ${state.lastScopedOk ? 'успешно' : 'с ошибкой'} (${state.lastScopedMode || '?'}: ${state.lastScopedSummary || 'изменения сессии'})`)
    if (!state.lastScopedOk && state.lastScopedError) lines.push(`Ошибка scoped-бэкапа: ${state.lastScopedError}`)
  }
  if (state.lastPrechange) {
    lines.push(`Последний pre-change снимок улучшения (плагины/режимы): ${prechangeSummary(state.lastPrechange)}`)
  }
  if (state.lastSyncAt) {
    lines.push(`Последняя GitHub-синхронизация: ${state.lastSyncAt} — ${state.lastSyncOk ? 'успешно' : 'с ошибкой'}`)
    if (!state.lastSyncOk && state.lastSyncError) lines.push(`Ошибка синхронизации: ${state.lastSyncError}`)
  } else {
    lines.push('GitHub-синхронизация через DSH-Safety ещё не запускалась.')
  }
  if (!checkRemote) {
    return { ok: true, message: lines.join('\n'), data: { pending, backup, state, remote } }
  }
  if (!remote.available) {
    lines.push(`Проверка GitHub: недоступна — ${remote.error || 'нет данных'}.`)
    return { ok: false, message: lines.join('\n'), data: { pending, backup, state, remote } }
  }
  lines.push(`GitHub (${remote.owner}) — единый резерв:`)
  const backupRepo = remote.backup || (remote.repos || [])[0]
  if (backupRepo) {
    const logical = backupRepo.logicalName || cfg.backupRepo || 'РезервDSH'
    let extra = ''
    if (backupRepo.error) extra = ` — ${backupRepo.error}`
    else if (backupRepo.localSha || backupRepo.remoteSha) extra = ` [локально ${shortSha(backupRepo.localSha) || '—'}, GitHub ${shortSha(backupRepo.remoteSha) || '—'}]`
    const privacy = backupRepo.exists ? (backupRepo.private ? ', приватный' : ', ⚠️ НЕ приватный') : ''
    const title = logical !== backupRepo.repo ? `«${logical}» (${backupRepo.repo}${privacy})` : `«${backupRepo.repo}»${privacy}`
    lines.push(`- ${title}: ${statusIcon(backupRepo)}${extra}`)
    if (backupRepo.exists && !backupRepo.private) lines.push('  ⚠️ Единый резерв должен быть приватным: внутри настройки и зашифрованные credentials.')
  }
  return { ok: true, message: lines.join('\n'), data: { pending, backup, state, remote } }
}

export function formatActionReport(report) {
  const lines = []
  lines.push(`DSH-Safety — ${report.label || report.mode}: ${report.ok ? 'готово' : 'завершено с ошибками'}`)
  if (report.backup) {
    if (report.backup.ok) {
      lines.push(`Локальный снимок: ✅ ${report.backup.zipPath}${report.backup.bytes ? ` (${formatBytes(report.backup.bytes)})` : ''}`)
    } else {
      lines.push(`Локальный снимок: ❌ ${report.backup.error}`)
    }
  }
  if (report.github) {
    const gh = report.github
    if (gh.repo) {
      const title = gh.logicalName && gh.logicalName !== gh.repo ? `${gh.logicalName} → ${gh.repo}` : gh.repo
      if (gh.ok) {
        const mark = gh.action === 'pushed' ? (gh.created ? 'создан и отправлен' : 'обновлён') : 'без изменений'
        lines.push(`GitHub: ✅ единый резерв «${title}» — ${mark}${gh.commit ? ` ${shortSha(gh.commit)}` : ''}`)
        if (gh.plugins?.length) {
          const names = gh.plugins.map(item => item.ok ? `${item.id}${item.version ? ` ${item.version}` : ''}` : `${item.id} ❌`).join(', ')
          lines.push(`- плагины (${gh.plugins.length}): ${names}`)
        }
        const settings = gh.settings
        if (settings) {
          if (settings.ok) {
            lines.push(`- настройки: ${settings.action === 'pushed' ? 'обновлены' : 'без изменений'}; файлов: ${settings.files ?? '?'}; секреты: ${settings.credentialsEncrypted ? 'DPAPI-шифр' : 'не найдены'}`)
          } else {
            lines.push(`- настройки: ❌ ${settings.error}`)
          }
        }
      } else {
        const detail = gh.error || (gh.errors || []).join('; ') || 'ошибка синхронизации'
        lines.push(`GitHub: ❌ единый резерв «${title}» — ${detail}`)
        for (const item of gh.plugins || []) if (!item.ok) lines.push(`- плагин ${item.id}: ❌ ${item.error}`)
        if (gh.settings && !gh.settings.ok) lines.push(`- настройки: ❌ ${gh.settings.error}`)
      }
    } else if (!gh.ok) {
      lines.push(`GitHub: ❌ ${gh.error || (gh.errors || []).join('; ') || 'ошибка синхронизации'}`)
    }
  }
  if (report.errors.length > 0 && report.ok === false) {
    const shown = report.errors.slice(0, 4)
    for (const error of shown) lines.push(`Ошибка: ${error}`)
    if (report.errors.length > shown.length) lines.push(`…и ещё ошибок: ${report.errors.length - shown.length}`)
  }
  return lines.join('\n')
}

export function reportForFollowup(report) {
  return [
    'DSH-Safety завершил выбранное действие пользователя.',
    '',
    formatActionReport(report),
    '',
    'Кратко сообщи пользователю результат по-русски: что именно сделано, обновлён ли единый резерв «РезервDSH» и что не удалось (если что-то не удалось). Не повторяй длинные списки и не пересказывай этот текст дословно; не запускай DSH-Safety повторно.',
  ].join('\n')
}
