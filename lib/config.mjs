import path from 'node:path'
import os from 'node:os'
import { readJsonSync } from './util.mjs'

export const BACKUP_REPO_DEFAULT = 'РезервDSH'
export const BACKUP_REPO_SLUG_DEFAULT = 'RezervDSH'
export const BACKUP_BRANCH_DEFAULT = 'main'
export const SETTINGS_REPO_DEFAULT = 'dsh-settings-backup'
export const GITHUB_OWNER_DEFAULT = 'alexeybratilov-hub'
export const WORKSPACE_ROOT_DEFAULT = path.join(os.homedir(), 'DSH', 'default-workspace')

/**
 * Custom DSH plugins that belong in the single backup repository «РезервDSH».
 * `mode` is kept only as legacy metadata from the old per-plugin sync:
 * backups always use a clean managed copy and never commit into a source
 * checkout anymore. `repo` is the plugin's own code repository, not a backup
 * destination.
 */
export const DEFAULT_PLUGINS = [
  {
    id: 'dsh-auto-translator',
    dir: 'dsh-auto-translator',
    repo: 'dsh-auto-translator',
    mode: 'mirror',
    description: 'Automatic translation of Chinese DSH plugin UI strings to Russian; restored from the unified backup and installed from source.',
  },
  {
    id: 'dsh-grill-me',
    dir: 'dsh-grill-me',
    repo: 'dsh-grill-me',
    mode: 'direct',
    description: 'Automatic grill-me interview for DeepSeek Harness: advisory system prompt, runtime skills and /grill-me control.',
  },
  {
    id: 'dsh-obscura',
    dir: 'dsh-obscura',
    repo: 'dsh-obscura',
    mode: 'direct',
    description: 'Obscura browser integration for DeepSeek Harness.',
  },
  {
    id: 'dsh-plan-first',
    dir: 'dsh-plan-first',
    repo: 'dsh-plan-first',
    mode: 'direct',
    description: 'Plan-first advisory plugin for DeepSeek Harness.',
  },
  {
    id: 'dsh-plugin-valera',
    dir: 'dsh-plugin-valera',
    repo: 'dsh-plugin-valera',
    mode: 'mirror',
    description: 'Valera voice and character companion for DeepSeek Harness. Code, assets and docs; heavy models/runtime binaries are kept out of GitHub.',
  },
  {
    id: 'dsh-ptc-skill-fix',
    dir: 'dsh-ptc-skill-fix',
    repo: 'dsh-ptc-skill-fix',
    mode: 'direct',
    description: 'PTC skill loading fix for DeepSeek Harness.',
  },
  {
    id: 'dsh-workspace-colors',
    dir: 'dsh-workspace-colors',
    repo: 'dsh-workspace-colors',
    mode: 'existing',
    description: 'Workspace colors - named pastel workspace colors for DeepSeek Harness.',
  },
  {
    id: 'dsh-plugin-voice-dialog',
    dir: 'dsh-plugin-voice-dialog',
    repo: 'dsh-plugin-voice-dialog',
    mode: 'mirror',
    cloneFirst: true,
    description: 'Local voice assistant for DeepSeek Harness: wake by name, offline speech recognition and continuous replies.',
  },
  {
    id: 'dsh-safety',
    dir: 'dsh-safety',
    repo: 'dsh-safety',
    mode: 'direct',
    description: 'DSH-Safety + session improvement: retrospective, session-scoped backup offers and manual full GitHub synchronization of custom DSH plugins and settings.',
  },
  {
    id: 'dsh-valera-admin-preset',
    dir: 'dsh-valera-admin-preset',
    repo: 'dsh-valera-admin-preset',
    mode: 'direct',
    description: 'Valera Admin agent preset: senior manager/senior developer/director skill composition, full access and proactive Dots-style workflow.',
  },
  {
    id: 'dsh-reasoning-bank',
    dir: 'dsh-reasoning-bank',
    repo: 'dsh-reasoning-bank',
    mode: 'direct',
    description: 'ReasoningBank for Valera Admin: local portable-strategy bank with Rust core and thin DSH adapter.',
  },
]

const COMMON_EXCLUDED_DIRS = new Set([
  '.git', 'node_modules', '.venv', '.cache', '__pycache__',
  '.pytest_cache', '.mypy_cache', '.tmp', '.DS_Store',
])

function excludedCommon(rel) {
  const parts = rel.split('/')
  if (parts.some(part => COMMON_EXCLUDED_DIRS.has(part))) return true
  if (rel.endsWith('.log') || rel.endsWith('.pyc') || rel.endsWith('.pyo')) return true
  return false
}

/** Filter for files copied into a clean GitHub mirror. */
export function makeMirrorFilter(plugin) {
  if (plugin.id === 'dsh-plugin-valera') {
    return rel => {
      if (excludedCommon(rel)) return false
      if (rel === 'engine/models' || rel.startsWith('engine/models/')) return false
      if (rel === 'engine/tmp' || rel.startsWith('engine/tmp/')) return false
      const engineParts = rel.split('/')
      if (engineParts[0] === 'engine' && engineParts[1] && engineParts[1].startsWith('sherpa-onnx')) return false
      if (rel.startsWith('engine/voice/.venv/') || rel === 'engine/voice/.venv') return false
      if (rel.startsWith('engine/voice/.cache/') || rel === 'engine/voice/.cache') return false
      if (rel.startsWith('engine/voice/out/') || rel === 'engine/voice/out') return false
      if (rel.startsWith('engine/voice/__pycache__/') || rel === 'engine/voice/__pycache__') return false
      if (rel.endsWith('.onnx') || rel.endsWith('.pt') || rel.endsWith('.pth')) return false
      return true
    }
  }
  if (plugin.id === 'dsh-plugin-voice-dialog') {
    return rel => !excludedCommon(rel) && !rel.startsWith('dist/')
  }
  if (plugin.id === 'dsh-safety') {
    return rel => !excludedCommon(rel) && !rel.split('/').includes('target')
  }
  if (plugin.id === 'dsh-reasoning-bank') {
    return rel => !excludedCommon(rel) && !rel.split('/').includes('target')
  }
  return rel => !excludedCommon(rel)
}

const CYRILLIC_TO_LATIN = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh',
  з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o',
  п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts',
  ч: 'ch', ш: 'sh', щ: 'shch', ъ: '', ы: 'y', ь: '', э: 'e',
  ю: 'yu', я: 'ya',
}

/**
 * GitHub accepts only ASCII letters, digits, dots, hyphens and underscores in
 * repository names. The user-facing backup name is «РезервDSH»; this helper
 * derives the closest valid GitHub transport name (RezervDSH) while keeping
 * the Cyrillic name as the logical/display title in the repository itself.
 */
export function toGitHubRepoSlug(name) {
  let out = ''
  for (const ch of String(name || '')) {
    const lower = ch.toLowerCase()
    if (/[A-Za-z0-9._-]/.test(ch)) out += ch
    else if (Object.prototype.hasOwnProperty.call(CYRILLIC_TO_LATIN, lower)) {
      const latin = CYRILLIC_TO_LATIN[lower]
      out += ch === lower ? latin : latin.charAt(0).toUpperCase() + latin.slice(1)
    } else if (/\s/.test(ch)) out += '-'
  }
  out = out.replace(/-+/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 100)
  return out || 'DSH-Backup'
}

/**
 * Default mutable directories and constants. Paths can be overridden with
 * config.json in `<dshHome>/dsh-safety/config.json`; that file is intentionally
 * outside the synced settings snapshot.
 */
export function loadConfig(overrides = {}) {
  const home = overrides.home || process.env.USERPROFILE || process.env.HOME || os.homedir()
  const profile = overrides.profile || process.env.DSH_PROFILE || 'desktop'
  const dshHome = overrides.dshHome || process.env.DSH_HOME || path.join(home, '.dsh')
  const safetyRoot = overrides.safetyRoot || process.env.DSH_SAFETY_ROOT || path.join(home, 'Documents', 'DSH-Safety')
  const workspaceRoot = overrides.workspaceRoot || process.env.DSH_SAFETY_WORKSPACE || WORKSPACE_ROOT_DEFAULT
  const pluginDir = overrides.pluginDir || path.join(workspaceRoot, 'dsh-safety')
  const configFile = path.join(dshHome, 'dsh-safety', 'config.json')
  const fileConfig = readJsonSync(configFile, {}) || {}
  const merged = {
    githubOwner: GITHUB_OWNER_DEFAULT,
    // Single dedicated backup repository. The Cyrillic title is kept as the
    // logical name; the actual GitHub slug is validated/transliterated below.
    backupRepo: BACKUP_REPO_DEFAULT,
    backupRepoSlug: '',
    backupBranch: BACKUP_BRANCH_DEFAULT,
    memoryRepo: 'RezervDSH-Memory',
    memoryVaultDir: path.join(home, 'DSH', 'backups', 'memory-vault'),
    memoryKeyDir: path.join(home, 'DSH-Safety', 'keys'),
    memoryKeep: 10,
    settingsRepo: SETTINGS_REPO_DEFAULT,
    gitRemoteBase: 'https://github.com',
    plugins: DEFAULT_PLUGINS,
    debounceMs: 2000,
    autoOffer: true,
    // Session-improvement may change plugin code and agent presets ("modes")
    // only after a local pre-change snapshot and only when the mandatory tests
    // pass. A target without tests is never changed automatically.
    improvementTestTimeoutMs: 10 * 60 * 1000,
    keepImprovementSnapshots: 20,
    backupTimeoutMs: 10 * 60 * 1000,
    gitTimeoutMs: 10 * 60 * 1000,
    gitAuthorName: GITHUB_OWNER_DEFAULT,
    gitAuthorEmail: '251300161+alexeybratilov-hub@users.noreply.github.com',
    ...fileConfig,
    ...overrides,
  }
  if (!Array.isArray(merged.plugins) || merged.plugins.length === 0) merged.plugins = DEFAULT_PLUGINS
  const backupRepo = String(merged.backupRepo || BACKUP_REPO_DEFAULT).trim() || BACKUP_REPO_DEFAULT
  let backupBranch = String(merged.backupBranch || BACKUP_BRANCH_DEFAULT).trim() || BACKUP_BRANCH_DEFAULT
  if (!/^[A-Za-z0-9._/-]+$/.test(backupBranch) || backupBranch.includes('..')) backupBranch = BACKUP_BRANCH_DEFAULT
  const configuredSlug = String(merged.backupRepoSlug || '').trim()
  const backupRepoSlug = /^[A-Za-z0-9._-]+$/.test(configuredSlug) && configuredSlug.length <= 100
    ? configuredSlug
    : toGitHubRepoSlug(backupRepo)
  const repoRoot = path.join(safetyRoot, 'github')
  return {
    ...merged,
    backupRepo,
    backupRepoSlug,
    backupBranch,
    home,
    profile,
    dshHome,
    safetyRoot,
    workspaceRoot,
    pluginDir,
    configFile,
    repoRoot,
    mirrorsDir: path.join(repoRoot, 'mirrors'),
    stateFile: path.join(safetyRoot, 'state', 'dsh-safety-state.json'),
    logFile: path.join(safetyRoot, 'logs', 'dsh-safety.log'),
    backupEntry: path.join(safetyRoot, 'bin', 'Invoke-DshSafetyBackup.ps1'),
    protectScript: path.join(pluginDir, 'scripts', 'protect-credentials.ps1'),
  }
}

export function repoUrl(cfg, repo) {
  const base = String(cfg.gitRemoteBase || 'https://github.com').replace(/\/+$/, '')
  return `${base}/${cfg.githubOwner}/${repo}.git`
}

export function repoWebUrl(cfg, repo) {
  return `https://github.com/${cfg.githubOwner}/${repo}`
}

export function backupRepoName(cfg) {
  return cfg.backupRepoSlug || toGitHubRepoSlug(cfg.backupRepo || BACKUP_REPO_DEFAULT)
}

export function backupRepoUrl(cfg) {
  return repoUrl(cfg, backupRepoName(cfg))
}

export function backupRepoWebUrl(cfg) {
  return repoWebUrl(cfg, backupRepoName(cfg))
}

export function backupRepoTitle(cfg) {
  const logical = cfg.backupRepo || BACKUP_REPO_DEFAULT
  const slug = backupRepoName(cfg)
  return logical === slug ? logical : `${logical} (${slug})`
}
