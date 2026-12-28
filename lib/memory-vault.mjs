/**
 * DSH-Safety memory vault: a SEPARATE private encrypted backup of all DSH
 * memory stores and portable secrets. It is deliberately independent from the
 * plugin/settings repository «РезервDSH» and never writes plaintext secrets
 * into GitHub.
 *
 * Local snapshots:  <cfg.memoryVaultDir>/memory-vault-<stamp>.vault
 * GitHub (private): RezervDSH-Memory: vault/latest.vault + vault.json + README.md
 * Recovery key:     <memoryKeyDir>/memory-vault.key (plain file for the
 *                   user's password manager) and memory-vault.key.dpapi
 *                   (DPAPI CurrentUser copy used for automation on this PC).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import crypto from 'node:crypto'
import { run, ensureDirSync, readJsonSync, writeJsonAtomicSync, appendLog, sha256FileSync, sha256Buffer, listFilesRecursive, copyTree, formatBytes } from './util.mjs'
import { openGitHub, getGitHubCredential } from './github.mjs'
import { git, prepareMirror, commitAndPush, ensureIdentity, getHead } from './git.mjs'

export const MEMORY_VAULT_MAGIC = Buffer.from('DSHMVLT1', 'ascii')
export const MEMORY_VAULT_KIND = 'dsh-memory-vault'
export const MEMORY_VAULT_REPO_KIND = 'dsh-memory-vault-backup'
export const MEMORY_VAULT_LOGICAL = 'РезервDSH-Память'
export const MEMORY_VAULT_KEY_BYTES = 32
export const MEMORY_VAULT_KDF = Object.freeze({ N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })

function log(cfg, message) {
  try { appendLog(cfg.logFile, '[memory-vault] ' + message) } catch {}
}

function errorText(error) { return error instanceof Error ? error.message : String(error) }
function toPosix(value) { return String(value).replace(/\\/g, '/') }
function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function memoryVaultPaths(cfg) {
  const keyDir = cfg.memoryKeyDir || path.join(os.homedir(), 'DSH-Safety', 'keys')
  return {
    vaultDir: cfg.memoryVaultDir || path.join(os.homedir(), 'DSH', 'backups', 'memory-vault'),
    keyDir,
    keyFile: path.join(keyDir, 'memory-vault.key'),
    keyDpapi: path.join(keyDir, 'memory-vault.key.dpapi'),
    repo: cfg.memoryRepo || 'RezervDSH-Memory',
    branch: cfg.backupBranch || 'main',
    mirrorDir: path.join(cfg.mirrorsDir, cfg.memoryRepo || 'RezervDSH-Memory'),
    stateFile: path.join(cfg.safetyRoot, 'state', 'memory-vault-state.json'),
    protectScript: path.join(cfg.pluginDir, 'scripts', 'protect-memory-key.ps1'),
    unprotectScript: path.join(cfg.pluginDir, 'scripts', 'unprotect-memory-key.ps1'),
  }
}

export function isValidMemoryVaultKey(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43,128}$/.test(value)
}

function powerShellExe() {
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

async function protectKeyFile(cfg, p) {
  const res = await run(powerShellExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', p.protectScript, '-InputPath', p.keyFile, '-OutputPath', p.keyDpapi], { timeoutMs: 30000 })
  if (res.code !== 0 || !fs.existsSync(p.keyDpapi)) throw new Error('DPAPI: не удалось защитить recovery key' + ((res.stderr || '').trim() ? ': ' + res.stderr.trim().slice(0, 300) : ''))
}

async function unprotectKeyFile(cfg, p) {
  const res = await run(powerShellExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', p.unprotectScript, '-InputPath', p.keyDpapi], { timeoutMs: 30000 })
  if (res.code !== 0) throw new Error('DPAPI: не удалось расшифровать копию recovery key')
  const text = Buffer.from((res.stdout || '').trim(), 'base64').toString('utf8').trim()
  if (!isValidMemoryVaultKey(text)) throw new Error('DPAPI: расшифрованный ключ имеет неверный формат')
  return text
}

/** Return the vault key without ever logging or returning it to tool output. */
export async function loadMemoryVaultKey(cfg, { create = false, keyFile = '', preferFile = false } = {}) {
  const p = memoryVaultPaths(cfg)
  if (keyFile) {
    const text = fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8').trim() : ''
    if (!isValidMemoryVaultKey(text)) throw new Error('файл recovery key не найден или имеет неверный формат: ' + keyFile)
    return { key: text, source: 'key-file' }
  }
  if (!preferFile && fs.existsSync(p.keyDpapi)) {
    try { return { key: await unprotectKeyFile(cfg, p), source: 'dpapi' } } catch {}
  }
  if (fs.existsSync(p.keyFile)) {
    const text = fs.readFileSync(p.keyFile, 'utf8').trim()
    if (isValidMemoryVaultKey(text)) {
      if (!fs.existsSync(p.keyDpapi)) {
        try { await protectKeyFile(cfg, p) } catch {}
      }
      return { key: text, source: 'key-file' }
    }
    throw new Error('recovery key повреждён: ' + p.keyFile)
  }
  if (!create) throw new Error('recovery key не найден: положите ключ в ' + p.keyFile + ' или передайте keyFile')
  ensureDirSync(p.keyDir)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const key = crypto.randomBytes(MEMORY_VAULT_KEY_BYTES).toString('base64url')
    try {
      fs.writeFileSync(p.keyFile, key + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    } catch (error) {
      if (error && error.code === 'EEXIST') continue
      throw error
    }
    try { await protectKeyFile(cfg, p) } catch (error) { log(cfg, 'DPAPI key copy warning: ' + errorText(error)) }
    log(cfg, 'generated new recovery key (value not logged)')
    return { key, source: 'generated' }
  }
  throw new Error('не удалось создать recovery key: файл уже существует')
}

export function memoryDirRoots(cfg) {
  return [
    { group: 'mnemon', source: path.join(cfg.home, '.mnemon'), target: 'home/.mnemon', required: true },
    { group: 'reasoning-bank', source: path.join(cfg.workspaceRoot, 'valera-reasoning-bank'), target: 'workspace/valera-reasoning-bank', required: false },
    { group: 'valera-legacy-voice', source: path.join(cfg.dshHome, 'voice-assistant-memory'), target: 'home/.dsh/voice-assistant-memory', required: false },
    { group: 'dsh-memory', source: path.join(cfg.dshHome, 'profiles', cfg.profile, '.dsh-memory'), target: `home/.dsh/profiles/${cfg.profile}/.dsh-memory`, required: false },
    { group: 'secrets', source: path.join(cfg.dshHome, 'dsh-config-manager', 'vault'), target: 'home/.dsh/dsh-config-manager/vault', required: false },
  ]
}

export function memoryLooseFiles(cfg) {
  const dsh = path.join(cfg.dshHome)
  return [
    { group: 'valera-legacy-pet', source: path.join(dsh, 'dsh-pet', 'memory.json'), target: 'home/.dsh/dsh-pet/memory.json' },
    { group: 'valera-legacy-pet', source: path.join(dsh, 'dsh-pet', 'memory.json.bak-valera-1.6.2'), target: 'home/.dsh/dsh-pet/memory.json.bak-valera-1.6.2' },
    { group: 'secrets', source: path.join(dsh, '.credentials.yaml'), target: 'home/.dsh/.credentials.yaml', required: true },
    { group: 'secrets', source: path.join(dsh, 'remote-web-ui-relay-bridge.json'), target: 'home/.dsh/remote-web-ui-relay-bridge.json' },
    { group: 'secrets', source: path.join(dsh, 'remote-web-ui-registry', 'desktop.json'), target: 'home/.dsh/remote-web-ui-registry/desktop.json' },
    { group: 'secrets', source: path.join(dsh, 'dsh-pet', 'main-config.jsonc'), target: 'home/.dsh/dsh-pet/main-config.jsonc' },
  ]
}

function walkMemoryDir(root, skipNames = new Set(['.git', 'node_modules'])) {
  const files = []
  const visit = (dir) => {
    let items = []
    try { items = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    items.sort((a, b) => a.name.localeCompare(b.name))
    for (const item of items) {
      const full = path.join(dir, item.name)
      if (item.isSymbolicLink()) continue
      if (item.isDirectory()) {
        if (skipNames.has(item.name)) continue
        visit(full)
      } else if (item.isFile()) files.push(full)
    }
  }
  if (!fs.existsSync(root)) return files
  visit(root)
  return files
}

async function readFileForVault(full) {
  if (path.basename(full) === 'mnemon.db') {
    // Consistent SQLite snapshot even while Mnemon is running.
    let tmpDir = ''
    try {
      const sqlite = await import('node:sqlite')
      if (typeof sqlite.DatabaseSync === 'function' && typeof sqlite.backup === 'function') {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mv-sqlite-'))
        const tmp = path.join(tmpDir, 'snapshot.db')
        const db = new sqlite.DatabaseSync(full, { readOnly: true })
        try { await sqlite.backup(db, tmp) } finally { try { db.close() } catch {} }
        return fs.readFileSync(tmp)
      }
    } catch {}
    finally { if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {} } }
  }
  return fs.readFileSync(full)
}

/** Collect all existing sources and return both in-memory records and manifest. */
export async function buildMemoryVaultPayload(cfg) {
  const manifest = {
    schemaVersion: 1,
    kind: MEMORY_VAULT_KIND,
    generatedBy: 'dsh-safety/3.3.0',
    createdAt: new Date().toISOString(),
    roots: [],
    files: [],
  }
  const records = []
  const addFile = async (source, archivePath, group) => {
    const data = await readFileForVault(source)
    records.push({ path: archivePath, group, data })
    manifest.files.push({ path: archivePath, group, bytes: data.length, sha256: sha256Buffer(data) })
  }
  for (const root of memoryDirRoots(cfg)) {
    if (!fs.existsSync(root.source) || !fs.statSync(root.source).isDirectory()) {
      if (root.required) throw new Error('не найден обязательный источник памяти: ' + root.source)
      continue
    }
    const files = walkMemoryDir(root.source)
    if (files.length === 0) {
      if (root.required) throw new Error('источник памяти пуст: ' + root.source)
      continue
    }
    manifest.roots.push({ group: root.group, target: root.target, mode: 'replace' })
    for (const full of files) {
      const rel = toPosix(path.relative(root.source, full))
      await addFile(full, root.target + '/' + rel, root.group)
    }
  }
  for (const item of memoryLooseFiles(cfg)) {
    if (!fs.existsSync(item.source) || !fs.statSync(item.source).isFile()) {
      if (item.required) throw new Error('не найден обязательный файл секретов/памяти: ' + item.source)
      continue
    }
    await addFile(item.source, item.target, item.group)
  }
  manifest.files.sort((a, b) => a.path.localeCompare(b.path))
  records.sort((a, b) => a.path.localeCompare(b.path))
  manifest.summary = {
    files: manifest.files.length,
    bytes: manifest.files.reduce((sum, f) => sum + f.bytes, 0),
    groups: [...new Set(manifest.files.map(f => f.group))].sort(),
  }
  return { manifest, records }
}

function packRecords(manifest, records) {
  const chunks = []
  const push = (name, data) => {
    const nb = Buffer.from(name, 'utf8')
    const h = Buffer.alloc(8)
    h.writeUInt32LE(nb.length, 0)
    h.writeUInt32LE(data.length, 4)
    chunks.push(h, nb, data)
  }
  push('__manifest__.json', Buffer.from(JSON.stringify(manifest), 'utf8'))
  for (const rec of records) push(rec.path, rec.data)
  return Buffer.concat(chunks)
}

function unpackRecords(raw) {
  const records = []
  let off = 0
  while (off < raw.length) {
    if (off + 8 > raw.length) throw new Error('пакет памяти повреждён (заголовок записи)')
    const nameLen = raw.readUInt32LE(off)
    const dataLen = raw.readUInt32LE(off + 4)
    off += 8
    if (nameLen === 0 || nameLen > 4096 || off + nameLen + dataLen > raw.length) throw new Error('пакет памяти повреждён (размер записи)')
    const name = raw.subarray(off, off + nameLen).toString('utf8')
    off += nameLen
    records.push({ name, data: raw.subarray(off, off + dataLen) })
    off += dataLen
  }
  return records
}

function validateArchivePath(name) {
  const rel = toPosix(name)
  if (!rel || rel.startsWith('/') || rel.includes(':') || rel.includes('\\') || rel.split('/').some(part => part === '..' || part === '.' || part === '')) {
    throw new Error('недопустимый путь в архиве памяти: ' + name)
  }
  if (!rel.startsWith('home/') && !rel.startsWith('workspace/')) throw new Error('путь вне home/workspace в архиве памяти: ' + name)
  return rel
}

export function encryptMemoryVaultPayload(raw, key) {
  if (!isValidMemoryVaultKey(key)) throw new Error('некорректный recovery key')
  const salt = crypto.randomBytes(16)
  const iv = crypto.randomBytes(12)
  const derived = crypto.scryptSync(key, salt, 32, MEMORY_VAULT_KDF)
  const cipher = crypto.createCipheriv('aes-256-gcm', derived, iv)
  const ciphertext = Buffer.concat([cipher.update(raw), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([MEMORY_VAULT_MAGIC, salt, iv, tag, ciphertext])
}

export function decryptMemoryVaultPayload(buffer, key) {
  if (!isValidMemoryVaultKey(key)) throw new Error('некорректный recovery key')
  const header = MEMORY_VAULT_MAGIC.length + 16 + 12 + 16
  if (!Buffer.isBuffer(buffer) || buffer.length < header || !buffer.subarray(0, MEMORY_VAULT_MAGIC.length).equals(MEMORY_VAULT_MAGIC)) throw new Error('файл не является архивом памяти DSH-Safety')
  let off = MEMORY_VAULT_MAGIC.length
  const salt = buffer.subarray(off, off + 16); off += 16
  const iv = buffer.subarray(off, off + 12); off += 12
  const tag = buffer.subarray(off, off + 16); off += 16
  const derived = crypto.scryptSync(key, salt, 32, MEMORY_VAULT_KDF)
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', derived, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(buffer.subarray(off)), decipher.final()])
  } catch {
    throw new Error('не удалось расшифровать архив памяти: неверный recovery key или файл повреждён')
  }
}

export function serializeEncryptedMemoryVault(rawZipPayload, key) {
  return encryptMemoryVaultPayload(zlib.gzipSync(rawZipPayload, { level: 9 }), key)
}

export function parseDecryptedMemoryVault(plainGzip, key) {
  // Kept separate for unit tests; input is the ciphertext buffer in file format.
  const gz = decryptMemoryVaultPayload(plainGzip, key)
  const raw = zlib.gunzipSync(gz)
  const recs = unpackRecords(raw)
  if (!recs.length || recs[0].name !== '__manifest__.json') throw new Error('в архиве памяти нет манифеста')
  const manifest = JSON.parse(recs[0].data.toString('utf8'))
  if (manifest.kind !== MEMORY_VAULT_KIND || !Array.isArray(manifest.files)) throw new Error('неизвестный формат архива памяти')
  const byName = new Map(recs.slice(1).map(r => [r.name, r.data]))
  if (byName.size !== manifest.files.length) throw new Error('число файлов не совпадает с манифестом памяти')
  const files = []
  for (const entry of manifest.files) {
    const name = validateArchivePath(entry.path)
    const data = byName.get(name)
    if (!data) throw new Error('в архиве памяти отсутствует файл: ' + name)
    if (data.length !== entry.bytes || sha256Buffer(data) !== entry.sha256) throw new Error('SHA-256 файла памяти не совпал: ' + name)
    files.push({ meta: entry, data })
  }
  for (const name of byName.keys()) {
    if (!manifest.files.some(f => f.path === name)) throw new Error('лишний файл в архиве памяти: ' + name)
  }
  return { manifest, files }
}

export async function decryptMemoryVaultToDirectory(archivePath, key, destination) {
  if (!fs.existsSync(archivePath)) throw new Error('архив памяти не найден: ' + archivePath)
  const parsed = parseDecryptedMemoryVault(fs.readFileSync(archivePath), key)
  if (destination) {
    fs.rmSync(destination, { recursive: true, force: true })
    ensureDirSync(destination)
    for (const file of parsed.files) {
      const full = path.join(destination, ...file.meta.path.split('/'))
      ensureDirSync(path.dirname(full))
      fs.writeFileSync(full, file.data)
    }
    fs.writeFileSync(path.join(destination, '__manifest__.json'), JSON.stringify(parsed.manifest, null, 2), 'utf8')
  }
  return parsed
}

export function resolveVaultTarget(target, home, workspaceRoot) {
  const rel = validateArchivePath(target)
  if (rel.startsWith('home/')) return path.join(home, ...rel.slice('home/'.length).split('/'))
  return path.join(workspaceRoot, ...rel.slice('workspace/'.length).split('/'))
}

/** Copy already verified prepared files into their live places with pre-restore backups. */
export function applyPreparedMemoryVault(preparedDir, { home, workspaceRoot, preRestoreRoot }) {
  const manifestPath = path.join(preparedDir, '__manifest__.json')
  if (!fs.existsSync(manifestPath)) throw new Error('подготовленный архив памяти не найден: ' + preparedDir)
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  if (manifest.kind !== MEMORY_VAULT_KIND || !Array.isArray(manifest.files)) throw new Error('неверный манифест подготовленной памяти')
  const files = manifest.files.map(entry => ({ ...entry, path: validateArchivePath(entry.path) }))
  for (const entry of files) {
    const src = path.join(preparedDir, ...entry.path.split('/'))
    if (!fs.existsSync(src)) throw new Error('в подготовке памяти нет файла: ' + entry.path)
    if (sha256FileSync(src) !== entry.sha256) throw new Error('SHA-256 подготовленного файла не совпал: ' + entry.path)
  }
  ensureDirSync(preRestoreRoot)
  const backupPath = (target) => path.join(preRestoreRoot, ...target.split('/'))
  const result = { files: 0, backedFiles: 0, backedDirs: 0, preRestoreRoot }
  const covered = new Set()
  for (const root of Array.isArray(manifest.roots) ? manifest.roots : []) {
    const targetRel = validateArchivePath(root.target)
    const prefix = targetRel + '/'
    const list = files.filter(f => f.path.startsWith(prefix))
    if (list.length === 0) continue
    const destRoot = resolveVaultTarget(targetRel, home, workspaceRoot)
    if (fs.existsSync(destRoot)) {
      const backup = backupPath(targetRel)
      ensureDirSync(path.dirname(backup))
      copyTree(destRoot, backup)
      result.backedDirs += 1
      fs.rmSync(destRoot, { recursive: true, force: true })
    }
    for (const entry of list) {
      covered.add(entry.path)
      const dest = resolveVaultTarget(entry.path, home, workspaceRoot)
      ensureDirSync(path.dirname(dest))
      const src = path.join(preparedDir, ...entry.path.split('/'))
      fs.copyFileSync(src, dest)
      result.files += 1
    }
  }
  for (const entry of files) {
    if (covered.has(entry.path)) continue
    const dest = resolveVaultTarget(entry.path, home, workspaceRoot)
    if (fs.existsSync(dest)) {
      const backup = backupPath(entry.path)
      ensureDirSync(path.dirname(backup))
      if (fs.statSync(dest).isDirectory()) { copyTree(dest, backup); result.backedDirs += 1 } else { fs.copyFileSync(dest, backup); result.backedFiles += 1 }
    }
    ensureDirSync(path.dirname(dest))
    fs.copyFileSync(path.join(preparedDir, ...entry.path.split('/')), dest)
    result.files += 1
  }
  return result
}

export function memoryVaultReadme(cfg) {
  const p = memoryVaultPaths(cfg)
  return [
    '# ' + MEMORY_VAULT_LOGICAL + ' — приватный зашифрованный бэкап памяти и секретов',
    '',
    'Отдельный от «РезервDSH» приватный репозиторий. В нём только зашифрованный последний снимок; открытых секретов и имён файлов внутри нет.',
    '',
    '- Формат: `DSHMVLT1` (AES-256-GCM, scrypt N=32768/r=8/p=1).',
    '- В vault входят: `.mnemon`, `valera-reasoning-bank`, `voice-assistant-memory`, `dsh-pet/memory*.json*`, `.dsh-memory`, `.credentials.yaml`, vault-копия, remote-ui secrets и `dsh-pet/main-config.jsonc`.',
    '- Ключ в репозиторий НЕ входит. Он лежит отдельно: `' + p.keyFile + '` и DPAPI-копия `' + p.keyDpapi + '`. Сохраните ключ в менеджере паролей и перенесите на новую машину.',
    '',
    '## Восстановление',
    '',
    'На новой машине после этапа 1 восстановления DSH (минимальный профиль с Валерой и opencode-go) положите recovery key в `<memoryKeyDir>\\memory-vault.key` и попросите Валеру завершить восстановление — она запустит этап 2. Либо вручную:',
    '',
    '    node scripts/memory-vault.mjs prepare-stage2 --key-file "C:\\Users\\<user>\\DSH-Safety\\keys\\memory-vault.key"',
    '',
    'Восстановление памяти поверх работающего DSH не выполняется: фоновый помощник ждёт полного закрытия DSH, применяет память с pre-restore резервом и перезапускает DSH.',
    '',
  ].join('\n')
}

function stampOf(date = new Date()) {
  const z = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}${z(date.getMonth() + 1)}${z(date.getDate())}-${z(date.getHours())}${z(date.getMinutes())}${z(date.getSeconds())}`
}

function readVaultState(cfg) {
  const p = memoryVaultPaths(cfg)
  return readJsonSync(p.stateFile, {}) || {}
}

function writeVaultState(cfg, patch) {
  const p = memoryVaultPaths(cfg)
  const next = { ...readVaultState(cfg), ...patch, updatedAt: new Date().toISOString() }
  ensureDirSync(path.dirname(p.stateFile))
  writeJsonAtomicSync(p.stateFile, next)
  return next
}

export function memoryVaultStatusReport(cfg) {
  const p = memoryVaultPaths(cfg)
  const state = readVaultState(cfg)
  const archives = fs.existsSync(p.vaultDir) ? fs.readdirSync(p.vaultDir).filter(n => /^memory-vault-.*\.vault$/.test(n)).sort() : []
  const lines = ['Память и секреты (отдельный vault):']
  lines.push('  локальные архивы: ' + archives.length + ' в ' + p.vaultDir + (archives.length ? '; последний ' + archives.at(-1) : ''))
  lines.push('  recovery key: ' + (fs.existsSync(p.keyFile) ? 'есть' : 'нет') + ' (' + p.keyFile + '), DPAPI-копия: ' + (fs.existsSync(p.keyDpapi) ? 'есть' : 'нет'))
  lines.push('  GitHub-репозиторий: ' + cfg.githubOwner + '/' + p.repo + (state.lastGithub ? '; последний push ' + (state.lastGithub.commit || '?') : '; ещё не публиковался'))
  if (state.lastBackupAt) lines.push('  последний снимок: ' + state.lastBackupAt + ' — ' + (state.lastEntryCount || '?') + ' файлов, ' + (state.lastArchiveBytes ? formatBytes(state.lastArchiveBytes) : '?') + (state.lastLocalPath ? ' -> ' + state.lastLocalPath : ''))
  return lines.join('\n')
}

async function syncMemoryVaultToGitHub(cfg, { archivePath, archiveSha256, archiveBytes, manifest, signal } = {}) {
  const p = memoryVaultPaths(cfg)
  const gh = await openGitHub(cfg)
  const repoInfo = await gh.ensureRepo({
    repo: p.repo,
    isPrivate: true,
    description: 'РезервDSH-Память: приватный зашифрованный бэкап памяти и секретов DeepSeek Harness (ключ отдельно).',
  })
  if (repoInfo.data && repoInfo.data.private !== true) throw new Error('репозиторий ' + p.repo + ' не приватный; публикация памяти остановлена')
  const url = 'https://github.com/' + cfg.githubOwner + '/' + p.repo + '.git'
  log(cfg, 'GitHub memory vault: ' + p.repo + ' (' + (repoInfo.created ? 'created' : 'existing') + ')')
  await prepareMirror(p.mirrorDir, url, p.branch, { cloneFirst: false })
  await ensureIdentity(p.mirrorDir, cfg)
  // Rebuild only managed files, keep .git.
  for (const name of fs.readdirSync(p.mirrorDir)) {
    if (name === '.git') continue
    fs.rmSync(path.join(p.mirrorDir, name), { recursive: true, force: true })
  }
  ensureDirSync(path.join(p.mirrorDir, 'vault'))
  fs.copyFileSync(archivePath, path.join(p.mirrorDir, 'vault', 'latest.vault'))
  const createdAt = new Date().toISOString()
  const meta = {
    schemaVersion: 1,
    kind: MEMORY_VAULT_REPO_KIND,
    generatedBy: 'dsh-safety/3.3.0',
    logicalName: MEMORY_VAULT_LOGICAL,
    repository: { owner: cfg.githubOwner, name: p.repo, branch: p.branch, private: true },
    createdAt,
    encryption: {
      format: 'DSHMVLT1',
      cipher: 'AES-256-GCM',
      kdf: 'scrypt',
      kdfParams: { N: MEMORY_VAULT_KDF.N, r: MEMORY_VAULT_KDF.r, p: MEMORY_VAULT_KDF.p },
      keyLocation: 'separate recovery key; never stored in this repository',
    },
    archive: { path: 'vault/latest.vault', bytes: archiveBytes, sha256: archiveSha256, snapshotAt: manifest.createdAt },
    contents: { files: manifest.files.length, bytes: manifest.summary.bytes, groups: manifest.summary.groups },
  }
  fs.writeFileSync(path.join(p.mirrorDir, 'vault.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8')
  fs.writeFileSync(path.join(p.mirrorDir, 'README.md'), memoryVaultReadme(cfg), 'utf8')
  const message = 'Memory vault backup: ' + (manifest.createdAt || createdAt) + ' (' + manifest.files.length + ' files)'
  const push = await commitAndPush(p.mirrorDir, cfg, { remoteUrl: url, branch: p.branch, message, signal })
  const commit = push.commit || await getHead(p.mirrorDir)
  log(cfg, 'GitHub memory vault: ' + (push.committed ? 'pushed ' : 'up-to-date ') + commit)
  return { ok: true, repo: p.repo, url: 'https://github.com/' + cfg.githubOwner + '/' + p.repo, branch: p.branch, commit, committed: Boolean(push.committed), created: Boolean(repoInfo.created) }
}

/**
 * Create an encrypted memory/secrets snapshot. mode: full (local + GitHub),
 * local (D: only) or github (encrypted archive assembled in temp, pushed only).
 */
export async function createMemoryVaultBackup(cfg, { mode = 'full', reason = '', signal } = {}) {
  const p = memoryVaultPaths(cfg)
  const normalized = mode === 'local' || mode === 'github' ? mode : 'full'
  const startedAt = new Date()
  log(cfg, 'backup start mode=' + normalized + (reason ? ' reason=' + reason : ''))
  let tempArchive = ''
  let localPath = ''
  let github = null
  try {
    const keyInfo = await loadMemoryVaultKey(cfg, { create: true })
    if (!fs.existsSync(path.join(cfg.home, '.mnemon'))) throw new Error('не найдена память .mnemon: ' + path.join(cfg.home, '.mnemon'))
    const { manifest, records } = await buildMemoryVaultPayload(cfg)
    const packed = packRecords(manifest, records)
    const cipher = serializeEncryptedMemoryVault(packed, keyInfo.key)
    const sha256 = sha256Buffer(cipher)
    const stamp = stampOf(startedAt)
    const fileName = 'memory-vault-' + stamp + '.vault'
    if (normalized === 'github') {
      tempArchive = path.join(os.tmpdir(), fileName + '-' + process.pid)
      fs.writeFileSync(tempArchive, cipher)
    } else {
      ensureDirSync(p.vaultDir)
      localPath = path.join(p.vaultDir, fileName)
      const tmp = localPath + '.tmp-' + process.pid
      fs.writeFileSync(tmp, cipher)
      fs.renameSync(tmp, localPath)
      // Keep local history bounded; GitHub keeps its own git history.
      const archives = fs.readdirSync(p.vaultDir).filter(n => /^memory-vault-.*\.vault$/.test(n)).sort()
      const keep = Math.max(1, Number(cfg.memoryKeep) || 10)
      for (const old of archives.slice(0, Math.max(0, archives.length - keep))) {
        try { fs.rmSync(path.join(p.vaultDir, old), { force: true }) } catch {}
      }
    }
    const archivePath = localPath || tempArchive
    const obj = {
      ok: false,
      mode: normalized,
      reason: String(reason || ''),
      createdAt: startedAt.toISOString(),
      local: localPath ? { ok: true, path: localPath, bytes: cipher.length, sha256 } : { ok: false, skipped: normalized === 'github' },
      github: null,
      archive: { bytes: cipher.length, sha256, entries: manifest.files.length, plainBytes: manifest.summary.bytes, groups: manifest.summary.groups },
      encryption: { format: 'DSHMVLT1', cipher: 'AES-256-GCM', kdf: 'scrypt' },
      keySource: keyInfo.source,
      errors: [],
    }
    if (normalized === 'full' || normalized === 'github') {
      try {
        github = await syncMemoryVaultToGitHub(cfg, { archivePath, archiveSha256: sha256, archiveBytes: cipher.length, manifest, signal })
        obj.github = github
      } catch (error) {
        obj.errors.push('GitHub: ' + errorText(error))
        log(cfg, 'GitHub memory vault ERROR: ' + errorText(error))
      }
    }
    if (localPath) {
      writeJsonAtomicSync(localPath.replace(/\.vault$/, '.summary.json'), {
        schemaVersion: 1, kind: 'dsh-memory-vault-local', createdAt: obj.createdAt, reason: obj.reason,
        archive: { file: path.basename(localPath), bytes: cipher.length, sha256 },
        entries: manifest.files.length, groups: manifest.summary.groups, github: obj.github ? { repo: github.repo, commit: github.commit } : null,
      })
    }
    obj.ok = Boolean((!localPath || obj.local.ok) && (!(normalized === 'full' || normalized === 'github') || (obj.github && obj.github.ok)) && obj.errors.length === 0)
    writeVaultState(cfg, {
      lastBackupAt: obj.createdAt,
      lastMode: normalized,
      lastReason: obj.reason,
      lastArchiveSha256: sha256,
      lastArchiveBytes: cipher.length,
      lastEntryCount: manifest.files.length,
      lastPlainBytes: manifest.summary.bytes,
      lastLocalPath: localPath || null,
      ...(obj.github ? { lastGithub: { repo: obj.github.repo, commit: obj.github.commit, at: obj.createdAt, url: obj.github.url } } : {}),
    })
    log(cfg, 'backup ' + (obj.ok ? 'OK' : 'PARTIAL') + ' files=' + manifest.files.length + ' plain=' + manifest.summary.bytes + ' bytes encrypted=' + cipher.length + (github ? ' commit=' + github.commit : '') + (obj.errors.length ? ' errors=' + obj.errors.join('; ') : ''))
    return obj
  } catch (error) {
    log(cfg, 'backup FAIL: ' + errorText(error))
    return { ok: false, mode: normalized, error: errorText(error), errors: [errorText(error)] }
  } finally {
    if (tempArchive) { try { fs.rmSync(tempArchive, { force: true }) } catch {} }
  }
}

export function memoryVaultBackupReport(result) {
  const lines = []
  if (!result || result.ok !== true) {
    lines.push('DSH-Safety: резервная копия памяти и секретов НЕ выполнена.')
    if (result && result.error) lines.push(result.error)
    for (const e of (result && result.errors) || []) lines.push('- ' + e)
    return lines.join('\n')
  }
  lines.push('DSH-Safety: зашифрованный снимок памяти и секретов готов.')
  lines.push('- Файлов: ' + result.archive.entries + '; открытых данных: ' + formatBytes(result.archive.plainBytes) + '; архив: ' + formatBytes(result.archive.bytes))
  lines.push('- Группы: ' + result.archive.groups.join(', '))
  if (result.local && result.local.ok) lines.push('- Локально: ' + result.local.path)
  else if (result.mode === 'github') lines.push('- Локально: не сохранялся (режим github)')
  if (result.github && result.github.ok) lines.push('- GitHub (приватный ' + result.github.url + '): ' + result.github.commit)
  else if (result.mode === 'local') lines.push('- GitHub: не трогался (режим local)')
  if (result.errors && result.errors.length) lines.push('- Ошибки: ' + result.errors.join('; '))
  lines.push('- Ключ в архив и GitHub не входит; recovery key лежит отдельно в <memoryKeyDir> (файл + DPAPI-копия).')
  return lines.join('\n')
}

/** Restore directly from an archive file; intended for a closed-DSH CLI restore. */
export async function restoreMemoryVaultFromArchive(cfg, { archive, keyFile = '', home = cfg.home, workspaceRoot = cfg.workspaceRoot, preRestoreRoot = '' } = {}) {
  const keyInfo = await loadMemoryVaultKey(cfg, { keyFile, create: false })
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mv-restore-'))
  const prepared = path.join(tmpBase, 'memory')
  const pre = preRestoreRoot || path.join(memoryVaultPaths(cfg).vaultDir, 'pre-restore-' + stampOf(new Date()))
  try {
    const parsed = await decryptMemoryVaultToDirectory(archive, keyInfo.key, prepared)
    const applied = applyPreparedMemoryVault(prepared, { home, workspaceRoot, preRestoreRoot: pre })
    return { ok: true, manifest: parsed.manifest, applied }
  } finally { try { fs.rmSync(tmpBase, { recursive: true, force: true }) } catch {} }
}

/** Fetch/verify the latest vault from GitHub, decrypt it to a staging directory. */
export async function fetchAndPrepareMemoryVault(cfg, { destination, keyFile = '', signal } = {}) {
  const p = memoryVaultPaths(cfg)
  if (!destination) throw new Error('не указан каталог подготовки памяти')
  const gh = await openGitHub(cfg)
  const repo = await gh.getRepo(p.repo)
  if (!repo) throw new Error('приватный репозиторий памяти ещё не создан: ' + p.repo)
  if (repo.private !== true) throw new Error('репозиторий ' + p.repo + ' не приватный; восстановление остановлено')
  const url = 'https://github.com/' + cfg.githubOwner + '/' + p.repo + '.git'
  await prepareMirror(p.mirrorDir, url, p.branch, { cloneFirst: false })
  const vaultFile = path.join(p.mirrorDir, 'vault', 'latest.vault')
  const metaFile = path.join(p.mirrorDir, 'vault.json')
  if (!fs.existsSync(vaultFile) || !fs.existsSync(metaFile)) throw new Error('в репозитории памяти нет vault/latest.vault или vault.json')
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
  if (!meta || meta.kind !== MEMORY_VAULT_REPO_KIND || !meta.archive || meta.archive.sha256 !== sha256FileSync(vaultFile)) throw new Error('манифест памяти не совпал с зашифрованным архивом')
  const keyInfo = await loadMemoryVaultKey(cfg, { keyFile, create: false })
  await decryptMemoryVaultToDirectory(vaultFile, keyInfo.key, destination)
  log(cfg, 'prepared memory vault from ' + p.repo + ' into ' + destination)
  return { ok: true, manifestPath: path.join(destination, '__manifest__.json'), manifest: JSON.parse(fs.readFileSync(path.join(destination, '__manifest__.json'), 'utf8')), sourceRepo: p.repo, commit: await getHead(p.mirrorDir) }
}
