import fs from 'node:fs'
import path from 'node:path'
import { makeMirrorFilter } from './config.mjs'
import { collectSettingsEntries, credentialsPath } from './settings.mjs'
import { listFilesRecursive, sha256FileSync } from './util.mjs'
import { loadState, saveState } from './fingerprint.mjs'

export const ARTIFACT_BASELINE_VERSION = 1
export const CREDENTIALS_KEY = '__credentials__'

export function normalizePath(value) {
  return path.resolve(String(value)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export function pluginRoot(cfg, plugin) {
  return path.resolve(cfg.workspaceRoot, plugin.dir)
}

function pluginFilter(plugin) {
  return makeMirrorFilter(plugin)
}

export function snapshotPlugin(cfg, plugin) {
  const root = pluginRoot(cfg, plugin)
  const out = {}
  if (!fs.existsSync(root)) return out
  const filter = pluginFilter(plugin)
  for (const rel of listFilesRecursive(root, filter)) {
    try {
      out[rel] = sha256FileSync(path.join(root, ...rel.split('/')))
    } catch {}
  }
  return out
}

export function snapshotSettings(cfg) {
  const out = {}
  for (const entry of collectSettingsEntries(cfg)) {
    if (!entry.watch) continue
    try {
      if (fs.existsSync(entry.source)) out[entry.target] = sha256FileSync(entry.source)
    } catch {}
  }
  const cred = credentialsPath(cfg)
  try {
    if (fs.existsSync(cred)) out[CREDENTIALS_KEY] = sha256FileSync(cred)
  } catch {}
  return out
}

export function captureAllBaseline(cfg) {
  const plugins = {}
  for (const plugin of cfg.plugins) plugins[plugin.id] = snapshotPlugin(cfg, plugin)
  return {
    version: ARTIFACT_BASELINE_VERSION,
    capturedAt: new Date().toISOString(),
    plugins,
    settings: snapshotSettings(cfg),
  }
}

export function isArtifactBaselineValid(value) {
  return Boolean(
    value &&
    value.version === ARTIFACT_BASELINE_VERSION &&
    value.plugins &&
    typeof value.plugins === 'object' &&
    value.settings &&
    typeof value.settings === 'object'
  )
}

export function ensureArtifactBaseline(cfg, { force = false } = {}) {
  const state = loadState(cfg)
  if (!force && isArtifactBaselineValid(state.artifactBaseline)) {
    return { state, baseline: state.artifactBaseline, created: false }
  }
  const baseline = captureAllBaseline(cfg)
  state.artifactBaseline = baseline
  saveState(cfg, state)
  return { state, baseline, created: true }
}

function statSafe(file) {
  try { return fs.statSync(file) } catch { return null }
}

function currentSha(file) {
  try {
    const st = fs.statSync(file)
    if (!st.isFile()) return null
    return sha256FileSync(file)
  } catch {
    return null
  }
}

function addFile(group, file) {
  if (!group.files.has(file.key)) group.files.set(file.key, file)
}

function addPluginChanged(cfg, group, plugin, baselineMap, rel) {
  const filter = pluginFilter(plugin)
  if (!filter(rel)) return
  const root = pluginRoot(cfg, plugin)
  const absPath = path.join(root, ...rel.split('/'))
  const base = baselineMap ? baselineMap[rel] : undefined
  const cur = currentSha(absPath)
  if ((base ?? null) === (cur ?? null)) return
  addFile(group, {
    key: rel,
    rel,
    absPath,
    change: base === undefined || base === null ? 'added' : cur === null ? 'deleted' : 'modified',
    baselineSha: base ?? null,
    currentSha: cur ?? null,
    bytes: (() => { const st = statSafe(absPath); return st && st.isFile() ? st.size : 0 })(),
  })
}

function addSettingsChanged(group, entry, baselineMap) {
  const cur = currentSha(entry.source)
  const base = baselineMap[entry.target]
  if ((base ?? null) === (cur ?? null)) return
  addFile(group, {
    key: entry.target,
    target: entry.target,
    rel: entry.target,
    absPath: entry.source,
    change: base === undefined || base === null ? 'added' : cur === null ? 'deleted' : 'modified',
    baselineSha: base ?? null,
    currentSha: cur ?? null,
    bytes: (() => { const st = statSafe(entry.source); return st && st.isFile() ? st.size : 0 })(),
  })
}

export function evaluateSessionScope(cfg, candidatePaths, baseline) {
  const artifacts = new Map()
  const base = isArtifactBaselineValid(baseline) ? baseline : { plugins: {}, settings: {} }
  const normalizedCandidates = new Map()
  for (const raw of candidatePaths || []) {
    if (!raw) continue
    try {
      const abs = path.resolve(String(raw))
      normalizedCandidates.set(normalizePath(abs), abs)
    } catch {}
  }

  const ensureGroup = (key, kind, id, title, plugin) => {
    let group = artifacts.get(key)
    if (!group) {
      group = { key, kind, id, title, ...(plugin ? { plugin } : {}), files: new Map() }
      artifacts.set(key, group)
    }
    return group
  }

  for (const [cand, absCand] of normalizedCandidates.entries()) {
    const candStat = statSafe(absCand)
    const candIsDir = Boolean(candStat && candStat.isDirectory())

    for (const plugin of cfg.plugins) {
      const root = pluginRoot(cfg, plugin)
      const nroot = normalizePath(root)
      if (cand !== nroot && !cand.startsWith(nroot + '/')) continue
      const group = ensureGroup('plugin:' + plugin.id, 'plugin', plugin.id, plugin.id, plugin)
      const baselineMap = base.plugins?.[plugin.id] || {}
      const prefix = absCand === root ? '' : absCand.slice(root.length + 1).replace(/\\/g, '/')
      if (candIsDir || cand === nroot) {
        const liveMap = snapshotPlugin(cfg, plugin)
        const filter = pluginFilter(plugin)
        const keys = new Set([...Object.keys(baselineMap), ...Object.keys(liveMap)])
        for (const rel of keys) {
          if (prefix && !(rel === prefix || rel.startsWith(prefix + '/'))) continue
          if (!filter(rel)) continue
          addPluginChanged(cfg, group, plugin, baselineMap, rel)
        }
      } else {
        let rel = prefix
        try {
          if (fs.existsSync(root)) {
            const first = rel.split('/')[0]
            const actual = fs.readdirSync(root).find(name => name.toLowerCase() === first.toLowerCase())
            if (actual) rel = [actual, ...rel.split('/').slice(1)].join('/')
          }
        } catch {}
        if (!rel) continue
        addPluginChanged(cfg, group, plugin, baselineMap, rel)
      }
    }

    const entries = collectSettingsEntries(cfg)
    for (const entry of entries) {
      if (!entry.watch) continue
      const nsrc = normalizePath(entry.source)
      if (cand !== nsrc && !(candIsDir && nsrc.startsWith(cand + '/'))) continue
      const group = ensureGroup('settings', 'settings', 'settings', 'настройки DSH')
      addSettingsChanged(group, entry, base.settings || {})
    }
    const cred = credentialsPath(cfg)
    if (cand === normalizePath(cred)) {
      const group = ensureGroup('settings', 'settings', 'settings', 'настройки DSH')
      const cur = currentSha(cred)
      const old = (base.settings || {})[CREDENTIALS_KEY]
      if ((old ?? null) !== (cur ?? null)) {
        addFile(group, {
          key: CREDENTIALS_KEY,
          target: CREDENTIALS_KEY,
          rel: CREDENTIALS_KEY,
          absPath: cred,
          change: old === undefined || old === null ? 'added' : cur === null ? 'deleted' : 'modified',
          baselineSha: old ?? null,
          currentSha: cur,
          bytes: (() => { const st = statSafe(cred); return st && st.isFile() ? st.size : 0 })(),
        })
      }
    }
  }

  const list = []
  for (const group of artifacts.values()) {
    const files = [...group.files.values()].sort((a, b) => String(a.rel).localeCompare(String(b.rel)))
    if (files.length === 0) continue
    list.push({
      key: group.key,
      kind: group.kind,
      id: group.id,
      title: group.title,
      ...(group.plugin ? { plugin: group.plugin } : {}),
      files,
    })
  }
  list.sort((a, b) => a.key.localeCompare(b.key))
  return {
    artifacts: list,
    totalFiles: list.reduce((sum, item) => sum + item.files.length, 0),
    isEmpty: list.length === 0 || list.every(item => item.files.length === 0),
    createdAt: new Date().toISOString(),
  }
}

export function scopeSummary(scope) {
  if (!scope || scope.isEmpty) return 'изменений, требующих бэкапа, нет'
  return scope.artifacts.map(item => item.title + ' (файлов: ' + item.files.length + ')').join(', ')
}

export function markScopeHandled(cfg, scope, choice = 'none') {
  const state = loadState(cfg)
  const baseline = isArtifactBaselineValid(state.artifactBaseline)
    ? structuredClone(state.artifactBaseline)
    : captureAllBaseline(cfg)
  for (const artifact of scope?.artifacts || []) {
    if (artifact.kind === 'plugin') {
      const map = baseline.plugins[artifact.id] || (baseline.plugins[artifact.id] = {})
      for (const file of artifact.files) {
        if (file.currentSha == null) delete map[file.rel]
        else map[file.rel] = file.currentSha
      }
    } else if (artifact.kind === 'settings') {
      for (const file of artifact.files) {
        const key = file.key || file.target
        if (file.currentSha == null) delete baseline.settings[key]
        else baseline.settings[key] = file.currentSha
      }
    }
  }
  state.artifactBaseline = baseline
  state.lastHandledAt = new Date().toISOString()
  state.lastChoice = choice
  saveState(cfg, state)
  return state
}

const FILE_PATH_TOOLS = new Set(['write', 'edit', 'delete_file', 'move_file'])
const COMMAND_TOOLS = new Set(['pwsh', 'powershell', 'bash', 'sh', 'shell', 'run_code', 'exec', 'terminal'])

export function extractCandidatePaths(name, rawArgs, cwd, cfg) {
  const out = new Set()
  const baseCwd = cwd && fs.existsSync(cwd) ? cwd : (cfg?.workspaceRoot || process.cwd())
  const add = (value) => {
    if (typeof value !== 'string') return
    const cleaned = value.trim().replace(/^["']+|["']+$/g, '')
    if (!cleaned) return
    try {
      const abs = path.isAbsolute(cleaned) || /^[A-Za-z]:[\\/]/.test(cleaned)
        ? path.resolve(cleaned)
        : path.resolve(baseCwd, cleaned)
      out.add(abs)
    } catch {}
  }

  let args = rawArgs
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { args = { input: rawArgs } }
  }
  if (!args || typeof args !== 'object') args = {}

  if (FILE_PATH_TOOLS.has(name)) {
    for (const key of ['file_path', 'path', 'filePath', 'destination', 'target', 'source']) {
      if (typeof args[key] === 'string') add(args[key])
    }
  } else if (name === 'apply_patch') {
    const text = typeof rawArgs === 'string' && !rawArgs.trimStart().startsWith('{')
      ? rawArgs
      : String(args.input || args.patch || '')
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/i) || line.match(/^\*\*\* Move to:\s*(.+?)\s*$/i)
      if (m) add(m[1])
    }
  } else if (COMMAND_TOOLS.has(name)) {
    const strings = []
    const collect = (value) => {
      if (typeof value === 'string') strings.push(value)
      else if (Array.isArray(value)) value.forEach(collect)
      else if (value && typeof value === 'object') for (const v of Object.values(value)) collect(v)
    }
    collect(args)
    const roots = []
    for (const plugin of cfg?.plugins || []) roots.push(pluginRoot(cfg, plugin))
    if (cfg?.dshHome) roots.push(path.resolve(cfg.dshHome))
    if (cfg) roots.push(path.resolve(credentialsPath(cfg)))
    const normRoots = roots.map(normalizePath)

    for (const text of strings) {
      const quoted = /["']([A-Za-z]:[\\/][^"'\r\n]+)["']/g
      let m
      while ((m = quoted.exec(text))) {
        const candidate = path.resolve(m[1].replace(/[),;]+$/, ''))
        if (fs.existsSync(candidate) || normRoots.some(root => normalizePath(candidate) === root || normalizePath(candidate).startsWith(root + '/'))) out.add(candidate)
      }
      const absRe = /[A-Za-z]:[\\/][^\r\n"'\x60<>|*?]+/g
      while ((m = absRe.exec(text))) {
        const raw = m[0].replace(/[),;\]}]+$/, '')
        try {
          const candidate = path.resolve(raw)
          if (fs.existsSync(candidate) || normRoots.some(root => normalizePath(candidate) === root || normalizePath(candidate).startsWith(root + '/'))) out.add(candidate)
        } catch {}
      }
      for (const plugin of cfg?.plugins || []) {
        let idx = text.indexOf(plugin.dir)
        while (idx >= 0) {
          let end = idx + plugin.dir.length
          const sep = text[end]
          if (sep !== '\\' && sep !== '/') { idx = text.indexOf(plugin.dir, end); continue }
          end++
          while (end < text.length) {
            const ch = text[end]
            if (/[A-Za-z0-9_@+.,\-\/\\]/.test(ch)) end++
            else break
          }
          add(text.slice(idx, end).replace(/[),;]+$/, ''))
          idx = text.indexOf(plugin.dir, end)
        }
      }
    }
  }
  return [...out]
}
