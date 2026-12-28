import fs from 'node:fs'
import path from 'node:path'
import {
  appendLog,
  clearDirectoryContents,
  copyTree,
  ensureDirSync,
  listFilesRecursive,
  readJsonSync,
  run,
  sha256Buffer,
  sha256FileSync,
  writeJsonAtomicSync,
} from './util.mjs'
import {
  backupRepoName,
  backupRepoUrl,
  backupRepoWebUrl,
  makeMirrorFilter,
} from './config.mjs'
import { openGitHub } from './github.mjs'
import {
  commitAndPush,
  commitPathsAndPush,
  getHead,
  isGitRepo,
  prepareMirror,
} from './git.mjs'
import {
  buildSettingsManifest,
  collectSettingsEntries,
  credentialsPath,
  scanForSecrets,
  secretsReadme,
  settingsReadme,
} from './settings.mjs'

export const GENERATED_BY = 'dsh-safety/3.3.0'
export const PLUGINS_DIR = 'plugins'
export const SETTINGS_DIR = 'settings'
export const ROOT_MANIFEST = 'manifest.json'
export const ROOT_README = 'README.md'
export const ROOT_RESTORE = 'restore.ps1'

const MAX_GITHUB_FILE_BYTES = 100_000_000
const MAX_MIRROR_TOTAL_BYTES = 900 * 1024 * 1024

function log(cfg, message) {
  appendLog(cfg.logFile, '[sync] ' + message)
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

export function backupBranch(cfg) {
  return cfg.backupBranch || 'main'
}

export function backupLogicalName(cfg) {
  return cfg.backupRepo || 'РезервDSH'
}

/** Clean local worktree for the single GitHub backup repository. */
export function backupMirrorDir(cfg) {
  return path.join(cfg.mirrorsDir, backupRepoName(cfg))
}

export function backupRepoDescription(cfg) {
  return backupLogicalName(cfg) + ' — единый приватный резерв DeepSeek Harness: плагины, настройки и DPAPI-зашифрованные credentials (dsh-safety).'
}

export function backupRepoReadme(cfg) {
  const logical = backupLogicalName(cfg)
  const slug = backupRepoName(cfg)
  const rawScript = 'https://raw.githubusercontent.com/' + cfg.githubOwner + '/dsh-safety/main/bootstrap/Restore-Base.ps1'
  const oneLiner = '$u=\'' + rawScript + '\'; $p="$env:TEMP\\Restore-DSH.ps1"; iwr -UseBasicParsing $u -OutFile $p; powershell -NoProfile -ExecutionPolicy Bypass -File $p'
  return [
    '# ' + logical,
    '',
    'Единый резервный репозиторий DeepSeek Harness. Его создаёт и обновляет плагин §dsh-safety§.',
    '',
    '- Название резерва: **' + logical + '**.',
    '- GitHub-идентификатор: §' + cfg.githubOwner + '/' + slug + '§ (только ASCII: GitHub не принимает кириллицу в имени репозитория).',
    '- Репозиторий приватный: в нём настройки и DPAPI-зашифрованный блоб credentials; открытый текст секретов не попадает даже сюда.',
    '- Корневой §restore.ps1§ — bootstrap этапа 1 (минимальный DSH). Полный §bootstrap/Restore-DSH.ps1§ лежит внутри §plugins/dsh-safety/§ и запускается только фоновым помощником этапа 2.',
    '- Память и секреты в этот репозиторий НЕ входят: для них есть отдельный приватный зашифрованный репозиторий §' + cfg.githubOwner + '/RezervDSH-Memory§ (ASCII §RezervDSH-Memory§), ключ хранится отдельно от архива.',
    '',
    '## Восстановление нового клиента DSH в два захода',
    '',
    'Предусловия: Windows, установленный DeepSeek Harness (запускать его ещё не нужно), Git for Windows, доступ к приватным GitHub-репозиториям §' + slug + '§ и §RezervDSH-Memory§ под вашей учётной записью (Git Credential Manager / §gh auth login§), рабочую область §<workspaceRoot>§ (путь задаётся в конфигурации) и интернет.',
    '',
    '**Этап 1 — только база (DSH, §dsh-opencode-go§, §dsh-safety§, §dsh-plugin-valera§, §dsh-valera-admin-preset§):**',
    '',
    '    ' + oneLiner,
    '',
    'После этапа 1 скрипт оставляет постоянный mirror §~/Documents/DSH-Safety/github/mirrors/RezervDSH§ и маркер §state/stage1-restored.json§. Запустите DSH, войдите в OpenCode Go (провайдер §dsh-opencode-go§) и попросите Валеру завершить восстановление. Валера вызывает §dsh_safety action=restore-stage2§: инструмент скачивает и расшифровывает §RezervDSH-Memory§ (recovery key должен лежать в §<memoryKeyDir>/memory-vault.key§), проверяет SHA-256, поднимает фоновый помощник и просит закрыть DSH.',
    '',
    '**Этап 2 — автоматически после закрытия DSH:** фоновый помощник ждёт завершения всех процессов DeepSeek Harness, запускает полный restore из §plugins/dsh-safety/bootstrap/Restore-DSH.ps1§ с §-OverwriteExisting§ (предыдущее сохраняется в §pre-restore§), применяет память/секреты из зашифрованного vault с pre-restore копией и снова запускает DSH.',
    '',
    'Память и секреты (Mnemon, ReasoningBank, §voice-assistant-memory§, §dsh-pet/memory§, §.dsh-memory§, §.credentials.yaml§ и др.) восстанавливаются только из отдельного зашифрованного vault; в §РезервDSH§ их нет. Recovery key в GitHub не передаётся.',
    '',
    '## Структура',
    '',
    '- §plugins/<id>/§ — очищенные копии собственных плагинов DSH (без node_modules, .git, кэшей, логов и тяжёлых runtime-моделей);',
    '- §settings/§ — профиль, корневые настройки DSH, skills, dsh-config-manager и настройки плагинов;',
    '- §settings/manifest.json§ — список файлов настроек, размеры и SHA-256;',
    '- §settings/secrets/credentials.dpapi§ — §.credentials.yaml§, зашифрованный Windows DPAPI CurrentUser (entropy §DSH-Safety|credentials|v1§); на другой машине не расшифровывается — секреты берутся из RezervDSH-Memory;',
    '- §manifest.json§ — единый манифест всего резерва: все плагины, настройки, размеры и SHA-256;',
    '- §restore.ps1§ — этап 1 (копия §bootstrap/Restore-Base.ps1§), §plugins/dsh-safety/bootstrap/Restore-DSH.ps1§ — полный restore для этапа 2, §plugins/dsh-safety/bootstrap/Apply-Stage2.ps1§ — фоновый помощник.',
    '',
    '## Обновление и безопасность',
    '',
    'Плагин проверяет настройки перед каждым коммитом на типовые открытые токены и приватные ключи и не отправляет коммит при находке. Полная синхронизация пишет только в этот единый приватный репозиторий; исходные git-репозитории плагинов не изменяются. §manifest.json§ детерминирован, поэтому повторная синхронизация без изменений не создаёт пустых коммитов.',
    '',
  ].join('\n').replaceAll('§', '\x60')
}

function validatePluginDir(plugin) {
  const dir = String(plugin.dir || plugin.id || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const parts = dir.split('/')
  if (!dir || parts.some(part => !part || part === '.' || part === '..')) {
    throw new Error('недопустимый каталог плагина в конфиге: ' + String(plugin.dir || plugin.id))
  }
  return dir
}

function ensureNoLargeFiles(root) {
  let total = 0
  const oversized = []
  for (const rel of listFilesRecursive(root, rel => rel !== '.git' && !rel.startsWith('.git/'))) {
    const full = path.join(root, ...rel.split('/'))
    const st = fs.statSync(full)
    total += st.size
    if (st.size > MAX_GITHUB_FILE_BYTES) oversized.push(rel + ' (' + st.size + ' байт)')
  }
  if (oversized.length > 0) {
    throw new Error('в GitHub-копию попали файлы больше 100 МБ: ' + oversized.join(', '))
  }
  if (total > MAX_MIRROR_TOTAL_BYTES) {
    throw new Error('GitHub-копия слишком большая: ' + (total / 1024 / 1024).toFixed(1) + ' МБ')
  }
  return total
}

export async function protectCredentials(cfg, source, destination, { signal } = {}) {
  if (!fs.existsSync(cfg.protectScript)) {
    throw new Error('не найден скрипт шифрования credentials: ' + cfg.protectScript)
  }
  ensureDirSync(path.dirname(destination))
  const result = await run('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', cfg.protectScript,
    '-InputPath', source,
    '-OutputPath', destination,
  ], { timeoutMs: 60000, signal })
  if (result.code !== 0 || !fs.existsSync(destination)) {
    const detail = (result.stderr || result.stdout || '').trim().split(/\r?\n/).slice(-4).join(' | ')
    throw new Error('не удалось зашифровать credentials через DPAPI (код ' + result.code + ')' + (detail ? ': ' + detail : ''))
  }
  return destination
}

/** Check/create the one private GitHub repository used for every backup. */
export async function ensureUnifiedRepo(cfg, gh) {
  return gh.ensureRepo({
    repo: backupRepoName(cfg),
    isPrivate: true,
    description: backupRepoDescription(cfg),
  })
}

/** Initialize/fetch the single managed backup mirror. */
export async function prepareUnifiedMirror(cfg, gh) {
  const repoInfo = await ensureUnifiedRepo(cfg, gh)
  const mirrorDir = backupMirrorDir(cfg)
  await prepareMirror(mirrorDir, backupRepoUrl(cfg), backupBranch(cfg), { cloneFirst: false })
  return { repoInfo, mirrorDir, branch: backupBranch(cfg), url: backupRepoUrl(cfg) }
}

function listFilesWithHashes(root, prefix) {
  const files = []
  for (const rel of listFilesRecursive(root)) {
    if (rel === '.git' || rel.startsWith('.git/')) continue
    const full = path.join(root, ...rel.split('/'))
    const st = fs.statSync(full)
    files.push({
      path: prefix + '/' + rel,
      bytes: st.size,
      sha256: sha256FileSync(full),
    })
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  return files
}

/** Deterministic whole-repository manifest (no timestamps -> unchanged sources = no commit). */
export function buildUnifiedManifest(cfg, mirrorDir) {
  const plugins = []
  let totalFiles = 0
  let totalBytes = 0
  for (const plugin of cfg.plugins || []) {
    const dir = validatePluginDir(plugin)
    const root = path.join(mirrorDir, PLUGINS_DIR, ...dir.split('/'))
    if (!fs.existsSync(root)) continue
    const files = listFilesWithHashes(root, PLUGINS_DIR + '/' + dir)
    const pkg = readJsonSync(path.join(root, 'package.json'), {}) || {}
    const bytes = files.reduce((sum, file) => sum + file.bytes, 0)
    plugins.push({
      id: plugin.id || dir,
      dir,
      version: pkg.version || 'unknown',
      path: PLUGINS_DIR + '/' + dir,
      files: files,
      fileCount: files.length,
      totalBytes: bytes,
    })
    totalFiles += files.length
    totalBytes += bytes
  }
  let settings = null
  const settingsRoot = path.join(mirrorDir, SETTINGS_DIR)
  if (fs.existsSync(settingsRoot)) {
    const files = listFilesWithHashes(settingsRoot, SETTINGS_DIR)
    const manifestPath = path.join(settingsRoot, 'manifest.json')
    const settingsManifest = readJsonSync(manifestPath, null)
    const bytes = files.reduce((sum, file) => sum + file.bytes, 0)
    settings = {
      path: SETTINGS_DIR,
      manifestPath: SETTINGS_DIR + '/manifest.json',
      manifestSha256: fs.existsSync(manifestPath) ? sha256FileSync(manifestPath) : null,
      files,
      fileCount: files.length,
      totalBytes: bytes,
      credentials: settingsManifest && settingsManifest.credentials
        ? settingsManifest.credentials
        : { included: false },
    }
    totalFiles += files.length
    totalBytes += bytes
  }
  return {
    schemaVersion: 1,
    kind: 'dsh-single-repo-backup',
    generatedBy: GENERATED_BY,
    title: backupLogicalName(cfg),
    repository: {
      logicalName: backupLogicalName(cfg),
      githubName: backupRepoName(cfg),
      owner: cfg.githubOwner,
      branch: backupBranch(cfg),
      private: true,
    },
    profile: cfg.profile,
    plugins,
    settings,
    totals: { files: totalFiles, bytes: totalBytes },
    excludes: [
      'node_modules, .git, кэши, логи и временные файлы',
      'тяжёлые runtime-модели и бинарники плагинов (см. фильтры dsh-safety)',
      'открытый текст credentials (только DPAPI-шифрбл settings/secrets/credentials.dpapi)',
      'локальные ZIP-архивы DSH-Safety (они остаются локальными)',
    ],
  }
}

/** Write the root README and deterministic manifest into the mirror. */
export function writeUnifiedMetadata(cfg, mirrorDir) {
  fs.writeFileSync(path.join(mirrorDir, ROOT_README), backupRepoReadme(cfg), 'utf8')
  const restoreSource = path.join(cfg.pluginDir, 'bootstrap', 'Restore-Base.ps1')
  if (!fs.existsSync(restoreSource)) throw new Error('не найден bootstrap-скрипт восстановления: ' + restoreSource)
  fs.copyFileSync(restoreSource, path.join(mirrorDir, ROOT_RESTORE))
  const manifest = buildUnifiedManifest(cfg, mirrorDir)
  writeJsonAtomicSync(path.join(mirrorDir, ROOT_MANIFEST), manifest)
  return manifest
}

async function populateSettingsTree(cfg, settingsRoot, { previousManifest = null, previousBlob = null, signal } = {}) {
  ensureDirSync(settingsRoot)
  const entries = collectSettingsEntries(cfg)
  for (const entry of entries) {
    const destination = path.join(settingsRoot, ...entry.target.split('/'))
    ensureDirSync(path.dirname(destination))
    fs.copyFileSync(entry.source, destination)
  }
  ensureDirSync(path.join(settingsRoot, 'secrets'))
  fs.writeFileSync(path.join(settingsRoot, 'README.md'), settingsReadme(), 'utf8')
  fs.writeFileSync(path.join(settingsRoot, 'secrets', 'README.md'), secretsReadme(), 'utf8')

  const credSource = credentialsPath(cfg)
  let credentials = { included: false }
  if (fs.existsSync(credSource)) {
    const sourceSha256 = sha256FileSync(credSource)
    const blobPath = path.join(settingsRoot, 'secrets', 'credentials.dpapi')
    const canReuse = previousBlob &&
      previousManifest &&
      previousManifest.credentials &&
      previousManifest.credentials.sourceSha256 === sourceSha256 &&
      previousManifest.credentials.blobSha256 === sha256Buffer(previousBlob)
    if (canReuse) fs.writeFileSync(blobPath, previousBlob)
    else await protectCredentials(cfg, credSource, blobPath, { signal })
    credentials = {
      included: true,
      path: 'secrets/credentials.dpapi',
      protection: 'Windows DPAPI CurrentUser',
      entropy: 'DSH-Safety|credentials|v1',
      sourceSha256,
      blobSha256: sha256FileSync(blobPath),
      blobBytes: fs.statSync(blobPath).size,
    }
  }

  const files = []
  for (const rel of listFilesRecursive(settingsRoot, rel => rel !== '.git' && !rel.startsWith('.git/'))) {
    if (rel === 'manifest.json' || rel === 'secrets/credentials.dpapi') continue
    const full = path.join(settingsRoot, ...rel.split('/'))
    files.push({ path: rel, bytes: fs.statSync(full).size, sha256: sha256FileSync(full) })
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  const manifest = buildSettingsManifest(cfg, files, credentials)
  manifest.generatedBy = GENERATED_BY
  manifest.singleRepo = { title: backupLogicalName(cfg), githubName: backupRepoName(cfg), prefix: SETTINGS_DIR + '/' }
  writeJsonAtomicSync(path.join(settingsRoot, 'manifest.json'), manifest)
  const findings = scanForSecrets(settingsRoot)
  if (findings.length > 0) {
    const summary = findings.map(item => item.file + ' [' + item.rule + ']').join(', ')
    throw new Error('в настройках найдены открытые секреты, коммит остановлен: ' + summary + '. Замените их ссылками на credentials или зашифруйте вручную.')
  }
  return { manifest, settingsManifest: manifest, files, filesCount: entries.length, credentials }
}

/**
 * Full backup to the one dedicated repository: rebuild every plugin copy and
 * the complete settings tree in the managed mirror, then make one commit/push.
 * Existing per-plugin source repositories are never modified.
 */
export async function syncBackupRepository(cfg, gh, { signal, onProgress } = {}) {
  const branch = backupBranch(cfg)
  const url = backupRepoUrl(cfg)
  const mirrorDir = backupMirrorDir(cfg)
  const result = {
    ok: false,
    scoped: false,
    repo: backupRepoName(cfg),
    logicalName: backupLogicalName(cfg),
    url: backupRepoWebUrl(cfg),
    branch,
    action: 'error',
    private: true,
    commit: null,
    plugins: [],
    settings: null,
    errors: [],
  }
  try {
    log(cfg, 'unified backup: start (' + result.logicalName + ' -> ' + cfg.githubOwner + '/' + result.repo + ')')
    const repoInfo = await ensureUnifiedRepo(cfg, gh)
    result.created = repoInfo.created
    result.visibilityChanged = repoInfo.visibilityChanged
    result.url = repoInfo.data?.html_url || result.url
    result.private = Boolean(repoInfo.data?.private)

    await prepareMirror(mirrorDir, url, branch, { cloneFirst: false })
    const previousSettingsDir = path.join(mirrorDir, SETTINGS_DIR)
    const previousManifest = readJsonSync(path.join(previousSettingsDir, 'manifest.json'), null)
    let previousBlob = null
    try { previousBlob = fs.readFileSync(path.join(previousSettingsDir, 'secrets', 'credentials.dpapi')) } catch {}

    clearDirectoryContents(mirrorDir, { except: ['.git'] })
    ensureDirSync(path.join(mirrorDir, PLUGINS_DIR))
    ensureDirSync(path.join(mirrorDir, SETTINGS_DIR))

    for (const plugin of cfg.plugins || []) {
      if (onProgress) onProgress({ phase: 'plugin', id: plugin.id })
      const dir = validatePluginDir(plugin)
      const sourceDir = path.join(cfg.workspaceRoot, ...String(plugin.dir || dir).split(/[\\/]/))
      const pkgPath = path.join(sourceDir, 'package.json')
      if (!fs.existsSync(pkgPath)) throw new Error('не найден плагин: ' + pkgPath)
      const pkg = readJsonSync(pkgPath, {}) || {}
      const destination = path.join(mirrorDir, PLUGINS_DIR, ...dir.split('/'))
      copyTree(sourceDir, destination, makeMirrorFilter(plugin))
      const fileCount = listFilesRecursive(destination).length
      const info = {
        id: plugin.id || dir,
        dir,
        path: PLUGINS_DIR + '/' + dir,
        version: pkg.version || 'unknown',
        fileCount,
        ok: true,
      }
      result.plugins.push(info)
      log(cfg, 'unified backup: plugin ' + info.id + ' copied (' + fileCount + ' files, version ' + info.version + ')')
    }

    if (onProgress) onProgress({ phase: 'settings', id: backupRepoName(cfg) })
    const settings = await populateSettingsTree(cfg, path.join(mirrorDir, SETTINGS_DIR), { previousManifest, previousBlob, signal })
    result.settings = {
      ok: true,
      path: SETTINGS_DIR,
      files: settings.files.length,
      credentialsEncrypted: Boolean(settings.credentials.included),
    }

    const manifest = writeUnifiedMetadata(cfg, mirrorDir)
    result.files = manifest.totals.files
    result.bytes = manifest.totals.bytes
    const totalBytes = ensureNoLargeFiles(mirrorDir)
    result.totalBytes = totalBytes
    const message = 'Backup to ' + result.logicalName + ' (' + result.repo + '): ' + result.plugins.length + ' plugins + settings'
    const push = await commitAndPush(mirrorDir, cfg, { remoteUrl: url, branch, message, signal })
    result.ok = true
    result.action = push.committed ? 'pushed' : 'up-to-date'
    result.commit = push.commit
    for (const item of result.plugins) item.action = result.action
    result.settings.action = result.action
    result.message = push.committed
      ? 'Единый резерв «' + result.logicalName + '» обновлён' + (repoInfo.created ? ' (репозиторий создан)' : '')
      : 'Единый резерв «' + result.logicalName + '» уже актуален' + (repoInfo.created ? ' (репозиторий создан)' : '')
    log(cfg, 'unified backup: ' + result.action + ' ' + result.commit + ' files=' + result.files + ' bytes=' + result.bytes)
    return result
  } catch (error) {
    result.error = errorText(error)
    result.errors = [result.error]
    log(cfg, 'unified backup: ERROR ' + result.error)
    return result
  }
}

/** Open GitHub credentials and publish the complete backup. */
export async function syncEverything(cfg, { signal, onProgress } = {}) {
  const gh = await openGitHub(cfg)
  return syncBackupRepository(cfg, gh, { signal, onProgress })
}

/** Compatibility helper: refresh ONE plugin section inside the unified mirror. */
export async function syncPlugin(cfg, gh, plugin, { signal } = {}) {
  const branch = backupBranch(cfg)
  const result = {
    id: plugin.id,
    repo: backupRepoName(cfg),
    logicalName: backupLogicalName(cfg),
    path: PLUGINS_DIR + '/' + validatePluginDir(plugin),
    url: backupRepoWebUrl(cfg),
    branch,
    ok: false,
    action: 'error',
    scoped: false,
  }
  try {
    const dir = validatePluginDir(plugin)
    const sourceDir = path.join(cfg.workspaceRoot, ...String(plugin.dir || dir).split(/[\\/]/))
    if (!fs.existsSync(path.join(sourceDir, 'package.json'))) throw new Error('не найден плагин: ' + path.join(sourceDir, 'package.json'))
    const { repoInfo, mirrorDir, url } = await prepareUnifiedMirror(cfg, gh)
    result.created = repoInfo.created
    result.visibilityChanged = repoInfo.visibilityChanged
    result.url = repoInfo.data?.html_url || result.url
    result.repo = backupRepoName(cfg)
    const prefix = PLUGINS_DIR + '/' + dir
    const destination = path.join(mirrorDir, PLUGINS_DIR, ...dir.split('/'))
    fs.rmSync(destination, { recursive: true, force: true })
    copyTree(sourceDir, destination, makeMirrorFilter(plugin))
    writeUnifiedMetadata(cfg, mirrorDir)
    ensureNoLargeFiles(mirrorDir)
    const message = 'Update ' + prefix + ' in ' + backupLogicalName(cfg) + ' (' + result.repo + ')'
    const push = await commitPathsAndPush(mirrorDir, cfg, { remoteUrl: url, branch, message, paths: [prefix, ROOT_MANIFEST, ROOT_README, ROOT_RESTORE], signal })
    result.ok = true
    result.action = push.committed ? 'pushed' : 'up-to-date'
    result.commit = push.commit
    result.message = push.committed ? 'Раздел плагина в едином резерве обновлён' : 'Раздел плагина уже актуален'
    log(cfg, 'section plugin ' + plugin.id + ': ' + result.action + ' ' + (result.commit || ''))
    return result
  } catch (error) {
    result.error = errorText(error)
    log(cfg, 'section plugin ' + plugin.id + ': ERROR ' + result.error)
    return result
  }
}

/** Compatibility helper: refresh the settings section inside the unified mirror. */
export async function syncSettings(cfg, gh, { signal } = {}) {
  const branch = backupBranch(cfg)
  const result = {
    ok: false,
    repo: backupRepoName(cfg),
    logicalName: backupLogicalName(cfg),
    path: SETTINGS_DIR,
    url: backupRepoWebUrl(cfg),
    branch,
    action: 'error',
    private: true,
    scoped: false,
  }
  try {
    const { repoInfo, mirrorDir, url } = await prepareUnifiedMirror(cfg, gh)
    result.created = repoInfo.created
    result.visibilityChanged = repoInfo.visibilityChanged
    result.url = repoInfo.data?.html_url || result.url
    result.private = Boolean(repoInfo.data?.private)
    const settingsRoot = path.join(mirrorDir, SETTINGS_DIR)
    const previousManifest = readJsonSync(path.join(settingsRoot, 'manifest.json'), null)
    let previousBlob = null
    try { previousBlob = fs.readFileSync(path.join(settingsRoot, 'secrets', 'credentials.dpapi')) } catch {}
    fs.rmSync(settingsRoot, { recursive: true, force: true })
    const settings = await populateSettingsTree(cfg, settingsRoot, { previousManifest, previousBlob, signal })
    writeUnifiedMetadata(cfg, mirrorDir)
    ensureNoLargeFiles(mirrorDir)
    const message = 'Update settings in ' + backupLogicalName(cfg) + ' (' + result.repo + ')'
    const push = await commitPathsAndPush(mirrorDir, cfg, { remoteUrl: url, branch, message, paths: [SETTINGS_DIR, ROOT_MANIFEST, ROOT_README, ROOT_RESTORE], signal })
    result.ok = true
    result.action = push.committed ? 'pushed' : 'up-to-date'
    result.commit = push.commit
    result.files = settings.files.length
    result.credentialsEncrypted = Boolean(settings.credentials.included)
    result.message = push.committed ? 'Раздел настроек в едином резерве обновлён' : 'Раздел настроек уже актуален'
    log(cfg, 'section settings: ' + result.action + ' ' + (result.commit || '') + ' files=' + result.files)
    return result
  } catch (error) {
    result.error = errorText(error)
    log(cfg, 'section settings: ERROR ' + result.error)
    return result
  }
}

/** Read-only comparison of the local managed mirror with the single GitHub backup repository. */
export async function collectRemoteStatus(cfg) {
  let gh
  try {
    gh = await openGitHub(cfg)
  } catch (error) {
    return { available: false, error: errorText(error), repos: [], backup: null }
  }
  const branch = backupBranch(cfg)
  const repo = backupRepoName(cfg)
  const logicalName = backupLogicalName(cfg)
  const item = {
    id: 'backup-repo',
    repo,
    logicalName,
    url: backupRepoWebUrl(cfg),
    branch,
    exists: false,
    private: null,
    remoteSha: null,
    localSha: null,
    inSync: false,
    error: null,
  }
  try {
    const info = await gh.getRepo(repo)
    if (info) {
      item.exists = true
      item.private = Boolean(info.private)
      item.url = info.html_url || item.url
      const head = await gh.branchHead(repo, branch)
      item.remoteSha = head?.sha || null
      const localDir = backupMirrorDir(cfg)
      if (isGitRepo(localDir)) item.localSha = (await getHead(localDir)) || null
      item.inSync = Boolean(item.remoteSha && item.localSha && item.remoteSha === item.localSha)
    }
  } catch (error) {
    item.error = errorText(error)
  }
  return { available: true, error: null, owner: cfg.githubOwner, backup: item, repos: [item], settings: null }
}
