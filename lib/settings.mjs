import fs from 'node:fs'
import path from 'node:path'
import {
  ensureDirSync,
  listFilesRecursive,
  sha256FileSync,
  sha256Text,
  toPosix,
} from './util.mjs'

/**
 * Files directly under ~/.dsh that are user/plugin settings.
 * `watch` decides whether a change should trigger an automatic backup offer:
 * quickly changing runtime state is still included in the snapshot, but does
 * not spam the offer card.
 */
export const ROOT_FILES = [
  ['dsh-windows-mcp.settings.json', true],
  ['dsh-windows-mcp.versions.json', true],
  ['openrouter-providers.json', true],
  ['remote-web-ui-relay-bridge.json', true],
  ['voice-approvals.json', false],
  ['voice-blocked.txt', false],
  ['.dshw-usage.json', false],
]

export const PROFILE_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'cordis.patch.yml',
  'cordis.yml',
]

export const EXTRA_FILES = [
  ['dsh-pet/main-config.jsonc', 'plugin-settings/dsh-pet/main-config.jsonc', true],
  ['plugin-data/dsh-config-manager/declarations.json', 'plugin-settings/dsh-config-manager/declarations.json', true],
]

const SKIP_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'node_modules', '.git', '__pycache__'])

function isAcceptedTreeFile(rel) {
  const parts = rel.split('/')
  if (parts.some(part => SKIP_NAMES.has(part))) return false
  if (rel.endsWith('.log') || rel.endsWith('.tmp') || rel.endsWith('.partial')) return false
  return true
}

/**
 * Resolve the settings snapshot plan. `target` is POSIX-relative to the
 * settings repo root; `source` is an absolute path inside this machine.
 */
export function collectSettingsEntries(cfg) {
  const out = []
  const byTarget = new Map()
  const addFile = (source, target, watch) => {
    try {
      const st = fs.statSync(source)
      if (!st.isFile()) return
    } catch {
      return
    }
    const cleanTarget = toPosix(target).replace(/^\/+/, '')
    if (byTarget.has(cleanTarget)) return
    const entry = { source, target: cleanTarget, watch: Boolean(watch) }
    byTarget.set(cleanTarget, entry)
    out.push(entry)
  }
  const addTree = (sourceDir, targetPrefix, watch) => {
    if (!fs.existsSync(sourceDir)) return
    for (const rel of listFilesRecursive(sourceDir, rel => isAcceptedTreeFile(rel))) {
      addFile(path.join(sourceDir, ...rel.split('/')), `${targetPrefix}/${rel}`, watch)
    }
  }

  for (const [name, watch] of ROOT_FILES) {
    addFile(path.join(cfg.dshHome, name), `dsh-home/${name}`, watch)
  }
  const profileDir = path.join(cfg.dshHome, 'profiles', cfg.profile)
  for (const name of PROFILE_FILES) {
    addFile(path.join(profileDir, name), `profile/${cfg.profile}/${name}`, true)
  }
  addTree(path.join(profileDir, '.dsh-memory'), `profile/${cfg.profile}/.dsh-memory`, false)
  addTree(path.join(cfg.dshHome, 'skills'), 'skills', true)
  addTree(path.join(cfg.dshHome, 'dsh-config-manager', 'sync'), 'dsh-config-manager/sync', true)
  addTree(path.join(cfg.dshHome, 'dsh-config-manager', 'sync-profiles'), 'dsh-config-manager/sync-profiles', false)
  for (const [sourceRel, target, watch] of EXTRA_FILES) {
    addFile(path.join(cfg.dshHome, ...sourceRel.split('/')), target, watch)
  }
  return out
}

export function credentialsPath(cfg) {
  return path.join(cfg.dshHome, '.credentials.yaml')
}

/**
 * SHA-256 of the source settings. Used only as a local change detector.
 * watchOnly excludes runtime-ish files that are snapshotted but should not
 * trigger an automatic offer by themselves.
 */
export function settingsSourceDigest(cfg, { watchOnly = false } = {}) {
  const lines = []
  for (const entry of collectSettingsEntries(cfg)) {
    if (watchOnly && !entry.watch) continue
    lines.push(`${entry.target}\0${sha256FileSync(entry.source)}`)
  }
  if (watchOnly) {
    const cred = credentialsPath(cfg)
    if (fs.existsSync(cred)) lines.push(`__credentials__\0${sha256FileSync(cred)}`)
  }
  lines.sort()
  return sha256Text(lines.join('\n'))
}

export function buildSettingsManifest(cfg, files, credentials) {
  return {
    schemaVersion: 1,
    kind: 'dsh-settings-backup',
    generatedBy: 'dsh-safety/3.0.0',
    profile: cfg.profile,
    source: '~/.dsh',
    files,
    credentials,
    excludes: [
      'sessions and conversations',
      'logs, caches, temporary files and node_modules',
      'attachments, downloaded runtimes and other runtime binaries',
      'plaintext .credentials.yaml (only secrets/credentials.dpapi is included)',
    ],
  }
}

export function settingsReadme() {
  return [
    '# DSH settings backup',
    '',
    'Приватный снимок настроек DeepSeek Harness внутри единого резервного репозитория «РезервDSH». Его создаёт и обновляет плагин `dsh-safety`; в GitHub этот каталог лежит в `settings/`.',
    '',
    '## Что внутри',
    '',
    '- `profile/<профиль>/` — `package.json`, lock-файлы, `cordis.patch.yml`, `cordis.yml`, `.dsh-memory`;',
    '- `dsh-home/` — корневые настройки DSH;',
    '- `skills/` — пользовательские навыки;',
    '- `dsh-config-manager/` — `sync` и `sync-profiles`;',
    '- `plugin-settings/` — настройки плагинов;',
    '- `secrets/credentials.dpapi` — `.credentials.yaml`, зашифрованный Windows DPAPI (`CurrentUser`, entropy `DSH-Safety|credentials|v1`);',
    '- `manifest.json` — список файлов, размеры и SHA-256.',
    '',
    '## Чего здесь нет',
    '',
    'Открытых секретов, истории переписок и сессий, логов, кэшей, `node_modules`, вложений, скачанных runtime-бинарей и других рабочих данных. Тяжёлые или восстанавливаемые части плагинов в этот репозиторий тоже не попадают.',
    '',
    '## Восстановление',
    '',
    'Файлы из `profile/`, `dsh-home/`, `skills/` и `plugin-settings/` копируются в соответствующие места `~/.dsh` при закрытом DSH. `secrets/credentials.dpapi` расшифровывается только на той же машине и под той же учётной записью Windows (DPAPI CurrentUser); на другом компьютере секреты нужно ввести заново. Для восстановления используйте `Restore-DshProfile.ps1` из DSH-Safety или штатные средства DSH.',
    '',
    '## Безопасность',
    '',
    'Репозиторий должен оставаться приватным. Плагин проверяет файлы перед коммитом на типовые открытые токены и приватные ключи и не отправляет коммит, если находит секрет.',
    '',
  ].join('\n')
}

export function secretsReadme() {
  return [
    '# Зашифрованные секреты',
    '',
    '`credentials.dpapi` — это байты `.credentials.yaml`, зашифрованные Windows DPAPI с областью `CurrentUser` и entropy `DSH-Safety|credentials|v1`.',
    '',
    '- Открытого текста здесь нет.',
    '- Расшифровать файл можно только под той же учётной записью Windows на этой машине.',
    '- Для переноса на другой компьютер введите секреты заново.',
    '- Восстановление: `Restore-DshProfile.ps1` из `~/Documents/DSH-Safety/bin` умеет расшифровать такой файл (`-RestoreCredentials`).',
    '',
  ].join('\n')
}

export const SECRET_RULES = [
  { id: 'private-key', re: /-----BEGIN (?:RSA |OPENSSH |EC |DSA |PGP )?PRIVATE KEY-----/ },
  { id: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { id: 'openai-key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { id: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
]

export const LITERAL_SECRET_ASSIGNMENT_RE =
  /^\s*(?:api[_-]?key|apiKey|secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|password|token)\s*[:=]\s*['"]?(?!\$\{|\$env\b|process\.env\b|import\.meta\.env\b|Deno\.env\b|os\.environ\b|<|redacted|your[_-]|\*\*\*)[A-Za-z0-9_\-./+=]{16,}/i

/**
 * Best-effort pre-commit scan of plaintext files in the settings worktree.
 * Returns file/rule identifiers only; matching secret values are never logged.
 */
export function scanForSecrets(root) {
  const findings = []
  const allowed = new Set(['secrets/credentials.dpapi'])
  for (const rel of listFilesRecursive(root, rel => !rel.startsWith('.git/'))) {
    if (allowed.has(rel)) continue
    const full = path.join(root, ...rel.split('/'))
    let buffer
    try {
      const st = fs.statSync(full)
      if (!st.isFile() || st.size > 2 * 1024 * 1024) continue
      buffer = fs.readFileSync(full)
    } catch {
      continue
    }
    if (buffer.includes(0)) continue
    const text = buffer.toString('utf8')
    for (const rule of SECRET_RULES) {
      if (rule.re.test(text)) findings.push({ file: rel, rule: rule.id })
    }
    if (text.split(/\r?\n/).some(line => LITERAL_SECRET_ASSIGNMENT_RE.test(line))) {
      findings.push({ file: rel, rule: 'literal-secret-assignment' })
    }
  }
  return findings
}

export function settingsSourceFilesForFingerprint(cfg) {
  return collectSettingsEntries(cfg)
    .filter(entry => entry.watch)
    .map(entry => `${entry.target}\0${sha256FileSync(entry.source)}`)
}

export function ensureDestDir(file) {
  ensureDirSync(path.dirname(file))
}
