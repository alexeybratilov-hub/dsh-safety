import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  appendLog,
  ensureDirSync,
  formatBytes,
  nowIso,
  readJsonSync,
  run,
  sha256Buffer,
  sha256FileSync,
  writeJsonAtomicSync,
} from './util.mjs'
import { makeMirrorFilter, backupRepoName, backupRepoWebUrl } from './config.mjs'
import { openGitHub } from './github.mjs'
import { commitPathsAndPush } from './git.mjs'
import {
  buildSettingsManifest,
  collectSettingsEntries,
  credentialsPath,
  scanForSecrets,
  secretsReadme,
  settingsReadme,
} from './settings.mjs'
import {
  protectCredentials,
  backupBranch,
  backupLogicalName,
  prepareUnifiedMirror,
  writeUnifiedMetadata,
  ROOT_MANIFEST,
  ROOT_README,
  ROOT_RESTORE,
  PLUGINS_DIR,
  SETTINGS_DIR,
} from './sync.mjs'
import { createZip } from './zip.mjs'
import { loadState, saveState } from './fingerprint.mjs'
import {
  CREDENTIALS_KEY,
  markScopeHandled,
  scopeSummary,
} from './scope.mjs'

const GENERATED_BY = 'dsh-safety/3.0.0'

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function log(cfg, message) {
  appendLog(cfg.logFile, '[scoped] ' + message)
}

function stamp(date = new Date()) {
  const p = n => String(n).padStart(2, '0')
  return String(date.getFullYear()) + p(date.getMonth() + 1) + p(date.getDate()) + '-' + p(date.getHours()) + p(date.getMinutes()) + p(date.getSeconds())
}

function scopedReadme() {
  return [
    '# DSH-Safety — снимок только изменений этой сессии',
    '',
    'Это частичный (scoped) снимок, а не полный архив профиля DSH.',
    'В него включены только файлы, изменённые этой сессией и прошедшие условия бэкапа DSH на момент создания.',
    'Файлы в payload/ сохраняют пути для ручного восстановления; manifest.json содержит SHA-256, исходные пути и список удалений.',
    'Для полного восстановления используйте полный снимок профиля (dsh_safety backup mode=full).',
    '',
  ].join('\n')
}

function safeArchiveName(rel) {
  const parts = String(rel).replace(/\\/g, '/').split('/')
  if (parts.some(part => part === '..' || part === '' || part === '.')) throw new Error('недопустимый путь в scoped-снимке: ' + rel)
  return parts.join('/')
}

async function runScopedLocalBackup(cfg, scope, { reason = 'DSH-Safety: изменения этой сессии', signal } = {}) {
  const dir = path.join(cfg.safetyRoot, 'backups', 'scoped')
  ensureDirSync(dir)
  let baseName = 'scoped-' + stamp()
  if (fs.existsSync(path.join(dir, baseName + '.zip'))) baseName += '-' + String(Date.now()).slice(-4)
  const finalPath = path.join(dir, baseName + '.zip')
  const partialPath = finalPath + '.partial-' + process.pid
  const createdAt = nowIso()
  const zipEntries = []
  const manifestEntries = []
  let encryptedTempDir = null
  try {
    for (const artifact of scope.artifacts || []) {
      if (artifact.kind === 'plugin') {
        const plugin = artifact.plugin || (cfg.plugins || []).find(item => item.id === artifact.id)
        if (!plugin) throw new Error('не найден конфиг плагина для ' + artifact.id)
        for (const file of artifact.files) {
          const rel = safeArchiveName(file.rel)
          const base = {
            kind: 'plugin',
            pluginId: plugin.id,
            pluginDir: plugin.dir,
            path: rel,
            originalPath: path.join(cfg.workspaceRoot, plugin.dir, ...rel.split('/')),
            change: file.change,
            baselineSha256: file.baselineSha || null,
          }
          if (file.currentSha == null) {
            manifestEntries.push({ ...base, archivedPath: null, bytes: 0, sha256: null })
            continue
          }
          const source = path.join(cfg.workspaceRoot, plugin.dir, ...rel.split('/'))
          const data = fs.readFileSync(source)
          const sha = sha256Buffer(data)
          file.currentSha = sha
          file.bytes = data.length
          const archivedPath = 'payload/workspace/' + plugin.dir + '/' + rel
          zipEntries.push({ name: archivedPath, data })
          manifestEntries.push({ ...base, archivedPath, bytes: data.length, sha256: sha })
        }
      } else if (artifact.kind === 'settings') {
        for (const file of artifact.files) {
          const key = file.key || file.target
          if (key === CREDENTIALS_KEY) {
            const base = {
              kind: 'credentials',
              artifactId: 'settings',
              path: 'secrets/credentials.dpapi',
              originalPath: file.absPath,
              change: file.change,
              baselineSha256: file.baselineSha || null,
            }
            if (file.currentSha == null) {
              manifestEntries.push({ ...base, archivedPath: null, bytes: 0, sha256: null })
              continue
            }
            if (!encryptedTempDir) encryptedTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-safety-scoped-cred-'))
            const encryptedPath = path.join(encryptedTempDir, 'credentials.dpapi')
            await protectCredentials(cfg, file.absPath, encryptedPath, { signal })
            const data = fs.readFileSync(encryptedPath)
            const sha = sha256Buffer(data)
            file.currentSha = sha
            file.bytes = data.length
            const archivedPath = 'payload/secrets/credentials.dpapi'
            zipEntries.push({ name: archivedPath, data })
            manifestEntries.push({ ...base, archivedPath, bytes: data.length, sha256: sha, encrypted: true, protection: 'Windows DPAPI CurrentUser', entropy: 'DSH-Safety|credentials|v1' })
            continue
          }
          const rel = safeArchiveName(key)
          const base = {
            kind: 'settings',
            artifactId: 'settings',
            path: rel,
            originalPath: file.absPath,
            change: file.change,
            baselineSha256: file.baselineSha || null,
          }
          if (file.currentSha == null) {
            manifestEntries.push({ ...base, archivedPath: null, bytes: 0, sha256: null })
            continue
          }
          const data = fs.readFileSync(file.absPath)
          const sha = sha256Buffer(data)
          file.currentSha = sha
          file.bytes = data.length
          const archivedPath = 'payload/settings/' + rel
          zipEntries.push({ name: archivedPath, data })
          manifestEntries.push({ ...base, archivedPath, bytes: data.length, sha256: sha })
        }
      }
    }

    const manifest = {
      schemaVersion: 1,
      kind: 'dsh-scoped-backup',
      partial: true,
      generatedBy: GENERATED_BY,
      createdAt,
      reason,
      profile: cfg.profile,
      scope: scopeSummary(scope),
      entries: manifestEntries,
      excludes: [
        'все изменения, не затронутые этой сессией',
        'остальной профиль DSH, сессии, кэши, node_modules, вложения и runtime-бинарники',
        'открытый текст credentials (только DPAPI-шифрбл, если затронуты секреты)',
      ],
    }
    const zipBuffer = createZip([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8') },
      { name: 'README.md', data: Buffer.from(scopedReadme(), 'utf8') },
      ...zipEntries,
    ])
    fs.writeFileSync(partialPath, zipBuffer)
    fs.renameSync(partialPath, finalPath)
    const sha = sha256Buffer(zipBuffer)
    const summary = {
      schemaVersion: 1,
      status: 'success',
      kind: 'dsh-scoped-backup',
      mode: 'Scoped',
      reason,
      createdAt,
      zipPath: finalPath,
      zipBytes: zipBuffer.length,
      zipSha256: sha,
      entries: manifestEntries.length,
      dataFiles: zipEntries.length,
      manifestEntries,
      keepLimit: cfg.keepScoped || 20,
    }
    writeJsonAtomicSync(path.join(dir, baseName + '.summary.json'), summary)
    const keep = Math.max(1, Number(cfg.keepScoped) || 20)
    const old = fs.readdirSync(dir).filter(name => /^scoped-.*\.zip$/.test(name)).sort().reverse().slice(keep)
    for (const name of old) {
      try {
        fs.rmSync(path.join(dir, name), { force: true })
        fs.rmSync(path.join(dir, name.replace(/\.zip$/, '.summary.json')), { force: true })
      } catch {}
    }
    log(cfg, 'local scoped backup OK ' + finalPath + ' entries=' + manifestEntries.length + ' dataFiles=' + zipEntries.length)
    return { ok: true, zipPath: finalPath, bytes: zipBuffer.length, sha256: sha, entries: manifestEntries.length, dataFiles: zipEntries.length, manifest }
  } catch (error) {
    try { fs.rmSync(partialPath, { force: true }) } catch {}
    log(cfg, 'local scoped backup FAIL ' + errorText(error))
    return { ok: false, error: errorText(error) }
  } finally {
    if (encryptedTempDir) {
      try { fs.rmSync(encryptedTempDir, { recursive: true, force: true }) } catch {}
    }
  }
}

export async function syncPluginScoped(cfg, gh, plugin, files, { signal } = {}) {
  const branch = backupBranch(cfg)
  const repo = backupRepoName(cfg)
  const logicalName = backupLogicalName(cfg)
  const dir = String(plugin.dir || plugin.id || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const result = {
    id: plugin.id,
    repo,
    logicalName,
    path: PLUGINS_DIR + '/' + dir,
    url: backupRepoWebUrl(cfg),
    branch,
    ok: false,
    action: 'error',
    scoped: true,
  }
  try {
    const sourceDir = path.join(cfg.workspaceRoot, ...String(plugin.dir || dir).split(/[\\/]/))
    const pkgPath = path.join(sourceDir, 'package.json')
    if (!fs.existsSync(pkgPath)) throw new Error('не найден плагин: ' + pkgPath)
    const pkg = readJsonSync(pkgPath, {}) || {}
    const version = pkg.version || 'unknown'
    const filter = makeMirrorFilter(plugin)
    const selected = []
    for (const file of files) {
      const rel = safeArchiveName(String(file.rel).replace(/\\/g, '/'))
      if (!filter(rel)) continue
      selected.push({ ...file, rel })
    }
    if (selected.length === 0) throw new Error('нет подходящих файлов для scoped-синхронизации')
    log(cfg, 'plugin ' + plugin.id + ': scoped start (single repo ' + logicalName + ', version ' + version + ', files ' + selected.length + ')')
    const { repoInfo, mirrorDir, url } = await prepareUnifiedMirror(cfg, gh)
    result.created = repoInfo.created
    result.visibilityChanged = repoInfo.visibilityChanged
    result.url = repoInfo.data?.html_url || result.url
    result.repo = repo

    const paths = []
    for (const file of selected) {
      const dest = path.join(mirrorDir, PLUGINS_DIR, ...dir.split('/'), ...file.rel.split('/'))
      if (file.currentSha == null) {
        fs.rmSync(dest, { force: true })
      } else {
        const src = path.join(sourceDir, ...file.rel.split('/'))
        ensureDirSync(path.dirname(dest))
        fs.copyFileSync(src, dest)
      }
      paths.push(PLUGINS_DIR + '/' + dir + '/' + file.rel)
    }
    writeUnifiedMetadata(cfg, mirrorDir)
    const commitPaths = [...new Set([...paths, ROOT_MANIFEST, ROOT_README, ROOT_RESTORE])]
    const message = 'Backup to ' + logicalName + ' (' + repo + '): scoped ' + plugin.id + ' ' + version
    const push = await commitPathsAndPush(mirrorDir, cfg, { remoteUrl: url, branch, message, paths: commitPaths, signal })
    result.ok = true
    result.action = push.committed ? 'pushed' : 'up-to-date'
    result.commit = push.commit
    result.message = push.committed ? 'Scoped-копия плагина в «' + logicalName + '» обновлена' : 'Scoped-копия плагина уже актуальна'
    result.paths = paths
    log(cfg, 'plugin ' + plugin.id + ': scoped ' + result.action + ' ' + (result.commit || '') + ' paths=' + paths.length)
    return result
  } catch (error) {
    result.error = errorText(error)
    log(cfg, 'plugin ' + plugin.id + ': scoped ERROR ' + result.error)
    return result
  }
}

export async function syncSettingsScoped(cfg, gh, files, { signal } = {}) {
  const branch = backupBranch(cfg)
  const repo = backupRepoName(cfg)
  const logicalName = backupLogicalName(cfg)
  const result = {
    ok: false,
    repo,
    logicalName,
    path: SETTINGS_DIR,
    url: backupRepoWebUrl(cfg),
    branch,
    action: 'error',
    private: true,
    scoped: true,
  }
  try {
    log(cfg, 'settings: scoped start (single repo ' + logicalName + ', files ' + files.length + ')')
    const { repoInfo, mirrorDir, url } = await prepareUnifiedMirror(cfg, gh)
    result.created = repoInfo.created
    result.visibilityChanged = repoInfo.visibilityChanged
    result.url = repoInfo.data?.html_url || result.url
    result.repo = repo
    result.private = Boolean(repoInfo.data?.private)
    const settingsRoot = path.join(mirrorDir, SETTINGS_DIR)
    ensureDirSync(settingsRoot)
    const previousManifest = readJsonSync(path.join(settingsRoot, 'manifest.json'), null)
    const commitPaths = new Set()
    let credentials = previousManifest && previousManifest.credentials ? previousManifest.credentials : { included: false }

    let credFile = null
    for (const file of files) {
      const key = file.key || file.target
      if (key === CREDENTIALS_KEY) {
        credFile = file
        continue
      }
      const rel = safeArchiveName(key)
      const dest = path.join(settingsRoot, ...rel.split('/'))
      if (file.currentSha == null) {
        fs.rmSync(dest, { force: true })
      } else {
        ensureDirSync(path.dirname(dest))
        fs.copyFileSync(file.absPath, dest)
        file.currentSha = sha256FileSync(dest)
      }
      commitPaths.add(SETTINGS_DIR + '/' + rel)
    }

    const credSource = credentialsPath(cfg)
    const blobPath = path.join(settingsRoot, 'secrets', 'credentials.dpapi')
    let blobBuffer = null
    try { blobBuffer = fs.readFileSync(blobPath) } catch {}
    let credChanged = false
    if (credFile) {
      credChanged = true
      if (credFile.currentSha == null) {
        fs.rmSync(blobPath, { force: true })
        blobBuffer = null
      } else {
        ensureDirSync(path.dirname(blobPath))
        await protectCredentials(cfg, credFile.absPath, blobPath, { signal })
        blobBuffer = fs.readFileSync(blobPath)
        credFile.currentSha = sha256FileSync(blobPath)
      }
      commitPaths.add(SETTINGS_DIR + '/secrets/credentials.dpapi')
    } else if (!blobBuffer && fs.existsSync(credSource)) {
      // A brand-new backup repository needs a credentials blob; include the
      // encrypted current credentials as repository bootstrap, never plaintext.
      credChanged = true
      ensureDirSync(path.dirname(blobPath))
      await protectCredentials(cfg, credSource, blobPath, { signal })
      blobBuffer = fs.readFileSync(blobPath)
      commitPaths.add(SETTINGS_DIR + '/secrets/credentials.dpapi')
    }
    if (blobBuffer) {
      const blobSha = sha256Buffer(blobBuffer)
      if (credChanged || !credentials.included || credentials.blobSha256 !== blobSha) {
        credentials = {
          included: true,
          path: 'secrets/credentials.dpapi',
          protection: 'Windows DPAPI CurrentUser',
          entropy: 'DSH-Safety|credentials|v1',
          sourceSha256: fs.existsSync(credSource) ? sha256FileSync(credSource) : null,
          blobSha256: blobSha,
          blobBytes: blobBuffer.length,
        }
      }
    } else {
      credentials = { included: false }
    }

    const readmePath = path.join(settingsRoot, 'README.md')
    if (!fs.existsSync(readmePath)) {
      fs.writeFileSync(readmePath, settingsReadme(), 'utf8')
      commitPaths.add(SETTINGS_DIR + '/README.md')
    }
    const secretReadmePath = path.join(settingsRoot, 'secrets', 'README.md')
    if (!fs.existsSync(secretReadmePath)) {
      ensureDirSync(path.dirname(secretReadmePath))
      fs.writeFileSync(secretReadmePath, secretsReadme(), 'utf8')
      commitPaths.add(SETTINGS_DIR + '/secrets/README.md')
    }

    const listed = []
    const walk = (dirPath, relDir) => {
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        if (entry.name === '.git' && !relDir) continue
        const rel = relDir ? relDir + '/' + entry.name : entry.name
        const full = path.join(dirPath, entry.name)
        if (entry.isDirectory()) walk(full, rel)
        else if (entry.isFile()) {
          if (rel === 'manifest.json' || rel === 'secrets/credentials.dpapi') continue
          listed.push({ path: rel, bytes: fs.statSync(full).size, sha256: sha256FileSync(full) })
        }
      }
    }
    walk(settingsRoot, '')
    listed.sort((a, b) => a.path.localeCompare(b.path))
    const manifest = buildSettingsManifest(cfg, listed, credentials)
    manifest.generatedBy = GENERATED_BY
    manifest.singleRepo = { title: logicalName, githubName: repo, prefix: SETTINGS_DIR + '/' }
    writeJsonAtomicSync(path.join(settingsRoot, 'manifest.json'), manifest)
    commitPaths.add(SETTINGS_DIR + '/manifest.json')

    const findings = scanForSecrets(settingsRoot)
    if (findings.length > 0) {
      const summary = findings.map(item => item.file + ' [' + item.rule + ']').join(', ')
      throw new Error('в настройках найдены открытые секреты, коммит остановлен: ' + summary)
    }
    writeUnifiedMetadata(cfg, mirrorDir)
    commitPaths.add(ROOT_MANIFEST)
    commitPaths.add(ROOT_README)
    commitPaths.add(ROOT_RESTORE)
    const paths = [...commitPaths]
    const message = 'Backup to ' + logicalName + ' (' + repo + '): scoped settings (' + listed.length + ' files)'
    const push = await commitPathsAndPush(mirrorDir, cfg, { remoteUrl: url, branch, message, paths, signal })
    result.ok = true
    result.action = push.committed ? 'pushed' : 'up-to-date'
    result.commit = push.commit
    result.files = listed.length
    result.credentialsEncrypted = Boolean(credentials.included)
    result.paths = paths
    result.message = push.committed ? 'Scoped-настройки в «' + logicalName + '» обновлены' : 'Scoped-настройки уже актуальны'
    log(cfg, 'settings: scoped ' + result.action + ' ' + (result.commit || '') + ' files=' + listed.length + ' cred=' + result.credentialsEncrypted)
    return result
  } catch (error) {
    result.error = errorText(error)
    log(cfg, 'settings: scoped ERROR ' + result.error)
    return result
  }
}

export async function syncScopedEverything(cfg, scope, { signal, onProgress } = {}) {
  const gh = await openGitHub(cfg)
  const plugins = []
  let settings = null
  for (const artifact of scope.artifacts || []) {
    if (onProgress) onProgress({ phase: 'scoped-artifact', id: artifact.id })
    if (artifact.kind === 'plugin') {
      const plugin = artifact.plugin || (cfg.plugins || []).find(item => item.id === artifact.id)
      plugins.push(await syncPluginScoped(cfg, gh, plugin, artifact.files, { signal }))
    } else if (artifact.kind === 'settings') {
      settings = await syncSettingsScoped(cfg, gh, artifact.files, { signal })
    }
  }
  const errors = []
  for (const item of plugins) if (!item.ok) errors.push(item.repo + ': ' + item.error)
  if (settings && !settings.ok) errors.push(settings.repo + ': ' + settings.error)
  return {
    ok: errors.length === 0,
    owner: cfg.githubOwner,
    repo: backupRepoName(cfg),
    logicalName: backupLogicalName(cfg),
    url: backupRepoWebUrl(cfg),
    plugins,
    settings,
    errors,
    scoped: true,
  }
}

export const SCOPED_MODE_LABELS = {
  full: 'локально + GitHub (только изменения этой сессии)',
  local: 'только локально (изменения этой сессии)',
}

export async function runScopedSafetyAction(mode, cfg, scope, { reason, signal, onProgress } = {}) {
  if (mode !== 'full' && mode !== 'local') throw new Error('неизвестный scoped-режим DSH-Safety: ' + mode)
  if (!scope || scope.isEmpty) throw new Error('нет изменений сессии для бэкапа')
  const startedAt = nowIso()
  const report = {
    ok: false,
    scoped: true,
    mode,
    label: SCOPED_MODE_LABELS[mode],
    startedAt,
    finishedAt: null,
    scopeSummary: scopeSummary(scope),
    backup: null,
    github: null,
    errors: [],
  }
  if (mode === 'full' || mode === 'local') {
    if (onProgress) onProgress({ phase: 'scoped-backup' })
    report.backup = await runScopedLocalBackup(cfg, scope, {
      reason: reason || ('DSH-Safety: scoped-снимок изменений сессии — ' + report.scopeSummary),
      signal,
    })
    if (!report.backup.ok) report.errors.push('scoped-снимок: ' + report.backup.error)
  }
  if (mode === 'full') {
    if (onProgress) onProgress({ phase: 'scoped-github' })
    try {
      report.github = await syncScopedEverything(cfg, scope, { signal, onProgress })
      if (!report.github.ok) report.errors.push(...report.github.errors)
    } catch (error) {
      report.github = { ok: false, error: errorText(error), errors: [errorText(error)], plugins: [], settings: null, scoped: true }
      report.errors.push('GitHub (scoped): ' + errorText(error))
    }
  }
  report.ok = report.errors.length === 0
  report.finishedAt = nowIso()

  markScopeHandled(cfg, scope, 'scoped-' + mode)
  const nextState = loadState(cfg)
  nextState.lastScopedAt = report.finishedAt
  nextState.lastScopedMode = mode
  nextState.lastScopedOk = report.ok
  nextState.lastScopedError = report.errors.length ? report.errors.join('; ') : null
  nextState.lastScopedSummary = report.scopeSummary
  if (report.backup?.ok) {
    nextState.lastScopedBackupAt = report.finishedAt
    nextState.lastScopedBackupPath = report.backup.zipPath
    nextState.lastScopedBackupBytes = report.backup.bytes
  }
  if (report.github) {
    nextState.lastScopedSyncAt = report.finishedAt
    nextState.lastScopedSyncOk = report.github.ok
    nextState.lastScopedSyncRepo = report.github.repo || null
  }
  saveState(cfg, nextState)
  log(cfg, 'action scoped ' + mode + ' finished ok=' + report.ok)
  return report
}
