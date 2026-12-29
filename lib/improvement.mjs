/**
 * Improvement guard for DSH-Safety 3.4:
 * - detects improvement targets: custom DSH plugins + agent-preset bundles ("modes");
 * - captures a local scoped pre-change snapshot of every target file BEFORE the
 *   first mutating tool call (payload + manifest + SHA-256, plus portable ZIP);
 * - enforces the mandatory test gate (syntax → full plugin tests / preset
 *   validator) after the retrospective turn;
 * - rolls back modified/created files from the snapshot when tests fail.
 *
 * Only ordinary top-level improvement sessions call these helpers; the runtime
 * in index.js gates them by session phase.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { makeMirrorFilter } from './config.mjs'
import { extractCandidatePaths, normalizePath } from './scope.mjs'
import {
  appendLog,
  ensureDirSync,
  nowIso,
  readJsonSync,
  run,
  sha256Buffer,
  sha256FileSync,
  writeJsonAtomicSync,
} from './util.mjs'
import { createZip } from './zip.mjs'
import { loadState, saveState } from './fingerprint.mjs'

export const PRECHANGE_SCHEMA_VERSION = 1
export const PRECHANGE_KIND = 'dsh-prechange-snapshot'

/** Tools that can mutate files; reads are deliberately ignored. */
export const MUTATION_TOOLS = new Set([
  'write', 'edit', 'delete_file', 'move_file', 'apply_patch',
  'pwsh', 'powershell', 'bash', 'sh', 'shell', 'run_code', 'exec', 'terminal',
])

const TAIL_CHARS = 1400

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function log(cfg, message) {
  appendLog(cfg.logFile, '[improvement] ' + message)
}

function stamp(date = new Date()) {
  const p = n => String(n).padStart(2, '0')
  return String(date.getFullYear()) + p(date.getMonth() + 1) + p(date.getDate()) + '-' + p(date.getHours()) + p(date.getMinutes()) + p(date.getSeconds())
}

function readPackage(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  } catch {
    return null
  }
}

function makeTarget(cfg, dirName, declared) {
  const root = path.resolve(cfg.workspaceRoot, dirName)
  let st
  try { st = fs.statSync(root) } catch { return null }
  if (!st.isDirectory()) return null
  const pkg = readPackage(root)
  if (!pkg) return null
  const patchRel = typeof pkg?.dsh?.bundle?.patch === 'string' ? pkg.dsh.bundle.patch : null
  const patchPath = patchRel ? path.resolve(root, patchRel) : null
  let isPreset = false
  try {
    if (patchPath && fs.existsSync(patchPath)) {
      isPreset = fs.readFileSync(patchPath, 'utf8').includes('@deepseek-ai/dsh-agent-preset')
    }
  } catch {}
  const kind = isPreset ? 'preset' : 'plugin'
  const id = declared?.id || pkg.name || dirName
  const plugin = { id, dir: dirName }
  return {
    key: kind + ':' + dirName,
    id,
    dir: dirName,
    kind,
    root,
    title: kind === 'preset' ? 'режим ' + id : id,
    plugin,
    filter: makeMirrorFilter(plugin),
    package: pkg,
    patchPath,
  }
}

/**
 * Improvement targets: every custom plugin from DSH-Safety config plus every
 * agent-preset bundle discovered in the workspace (including bundles that are
 * not in the backup plugin list, e.g. dsh-capability-pool-preset).
 */
export function listImprovementTargets(cfg) {
  const targets = []
  const seen = new Set()
  for (const plugin of cfg.plugins || []) {
    const dir = plugin.dir || plugin.id
    if (!dir) continue
    const key = String(dir).toLowerCase()
    if (seen.has(key)) continue
    const target = makeTarget(cfg, dir, plugin)
    if (!target) continue
    targets.push(target)
    seen.add(key)
  }
  let dirs = []
  try {
    dirs = fs.readdirSync(cfg.workspaceRoot, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  } catch {}
  for (const dir of dirs) {
    if (seen.has(dir.toLowerCase())) continue
    const target = makeTarget(cfg, dir, null)
    if (!target || target.kind !== 'preset') continue
    targets.push(target)
    seen.add(dir.toLowerCase())
  }
  return targets
}

export function matchImprovementTarget(targets, absPath) {
  const norm = normalizePath(absPath)
  let best = null
  for (const target of targets) {
    const nroot = normalizePath(target.root)
    if (norm !== nroot && !norm.startsWith(nroot + '/')) continue
    if (best && nroot.length < normalizePath(best.target.root).length) continue
    const rel = path.relative(target.root, absPath).replace(/\\/g, '/')
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
    best = { target, rel }
  }
  return best
}

export function classifyImprovementCandidates(cfg, name, rawArgs, cwd, targets = null) {
  if (!MUTATION_TOOLS.has(name)) return []
  const list = targets || listImprovementTargets(cfg)
  const candidates = extractCandidatePaths(name, rawArgs, cwd, cfg)
  const out = []
  const seen = new Set()
  for (const absPath of candidates) {
    let st
    try { st = fs.statSync(absPath) } catch {}
    if (st && st.isDirectory()) continue
    const hit = matchImprovementTarget(list, absPath)
    if (!hit || !hit.rel) continue
    if (!hit.target.filter(hit.rel)) continue
    const key = hit.target.key + '::' + hit.rel
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ target: hit.target, absPath, rel: hit.rel })
  }
  return out
}

/* -------------------------------------------------------------------------- */
/* Preset ("mode") validator and test plans                                    */
/* -------------------------------------------------------------------------- */

let yamlCache
export function resetYamlModuleCache() {
  yamlCache = undefined
}

/**
 * Find the YAML parser shipped/installed with DSH. Plain Node can load it from
 * the profile's node_modules; Electron can also load it from app.asar.
 */
export async function resolveYamlModule(cfg) {
  if (yamlCache !== undefined) return yamlCache
  const candidates = []
  if (cfg?.improvementYamlModule) candidates.push(cfg.improvementYamlModule)
  if (process.env.DSH_SAFETY_YAML_MODULE) candidates.push(process.env.DSH_SAFETY_YAML_MODULE)
  try { candidates.push(createRequire(import.meta.url).resolve('yaml')) } catch {}
  const profileDirs = [
    cfg?.dshHome ? path.join(cfg.dshHome, 'profiles', cfg.profile || 'desktop') : '',
    process.env.DSH_PROFILE_DIR || '',
  ].filter(Boolean)
  for (const dir of profileDirs) {
    try { candidates.push(createRequire(path.join(dir, 'package.json')).resolve('yaml')) } catch {}
    candidates.push(path.join(dir, 'node_modules', 'yaml', 'dist', 'index.js'))
  }
  if (process.env.DSH_INSTALL_DIR) {
    candidates.push(path.resolve(process.env.DSH_INSTALL_DIR, '..', '..', 'yaml', 'dist', 'index.js'))
  }
  for (const candidate of candidates) {
    try {
      const mod = await import(pathToFileURL(candidate).href)
      const YAML = mod && typeof mod.parseDocument === 'function' ? mod : (mod && mod.default)
      if (YAML && typeof YAML.parseDocument === 'function') {
        yamlCache = YAML
        return YAML
      }
    } catch {}
  }
  yamlCache = null
  return null
}

/**
 * `!!js` expressions are legitimate DSH patch syntax but not YAML data. Strip
 * just the tag for validation; the expression stays a plain scalar.
 */
export function preprocessPresetYaml(text) {
  return String(text).replace(/(^|\s)!!js\s+/g, '$1')
}

function validateEntryRows(rows, at, errors) {
  if (!Array.isArray(rows)) {
    errors.push(at + ': список плагинов должен быть массивом')
    return
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const label = at + '[' + i + ']'
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      errors.push(label + ': строка плагина должна быть объектом')
      continue
    }
    if (typeof row.name !== 'string' || !row.name) errors.push(label + ': не указано имя плагина')
    if (row.group === true) validateEntryRows(row.config, label + '.config', errors)
    if (row.name === '@deepseek-ai/dsh-tool-todo') {
      if (!row.config || typeof row.config.allowParallelInProgress !== 'boolean') {
        errors.push(label + ': tool-todo требует config.allowParallelInProgress (boolean)')
      }
    }
    if (row.name === '@deepseek-ai/dsh-tool-web') {
      if (!row.config || row.config.fetch !== true) {
        errors.push(label + ': tool-web требует config.fetch: true')
      }
    }
  }
}

export async function validatePresetTarget(target, cfg, { yamlModule } = {}) {
  const errors = []
  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(target.root, 'package.json'), 'utf8'))
  } catch (error) {
    return { ok: false, errors: ['package.json не читается: ' + errorText(error)] }
  }
  if (!pkg || !pkg.name) errors.push('package.json: нет name')
  const patchRel = pkg?.dsh?.bundle?.patch
  if (typeof patchRel !== 'string' || !patchRel.trim()) errors.push('package.json: нет dsh.bundle.patch')
  const patchPath = typeof patchRel === 'string' && patchRel.trim() ? path.resolve(target.root, patchRel) : null
  if (!patchPath || !fs.existsSync(patchPath)) {
    errors.push('файл патча не найден: ' + String(patchRel))
  } else {
    let text = null
    try { text = fs.readFileSync(patchPath, 'utf8') } catch (error) { errors.push('патч не читается: ' + errorText(error)) }
    if (typeof text === 'string') {
      if (!/@deepseek-ai\/dsh-agent-preset/.test(text)) errors.push('в патче не найден плагин @deepseek-ai/dsh-agent-preset')
      const YAML = yamlModule || await resolveYamlModule(cfg)
      if (!YAML) {
        errors.push('YAML-валидатор DSH недоступен (не найден пакет yaml)')
      } else {
        try {
          const preprocessed = preprocessPresetYaml(text)
          const doc = YAML.parseDocument(preprocessed, { logLevel: 'silent' })
          const docErrors = (doc && Array.isArray(doc.errors)) ? doc.errors : []
          if (docErrors.length > 0) {
            for (const item of docErrors.slice(0, 5)) errors.push('YAML: ' + String(item.message || item).split('\n')[0])
          } else {
            let data
            try { data = typeof doc?.toJS === 'function' ? doc.toJS() : YAML.parse(preprocessed) } catch (error) { errors.push('YAML: ' + errorText(error)) }
            if (data !== undefined) {
              if (!Array.isArray(data)) {
                errors.push('корень патча должен быть списком')
              } else {
                const rows = []
                for (const block of data) if (block && Array.isArray(block.insert)) rows.push(...block.insert)
                const presets = rows.filter(row => row && row.name === '@deepseek-ai/dsh-agent-preset')
                if (presets.length === 0) errors.push('в патче нет строки @deepseek-ai/dsh-agent-preset')
                for (const preset of presets) {
                  const config = preset.config || {}
                  if (typeof config.id !== 'string' || !config.id) errors.push('пресет без config.id')
                  if (!Array.isArray(config.plugins)) {
                    errors.push('пресет ' + (config.id || '?') + ': нет config.plugins (массив)')
                  } else {
                    validateEntryRows(config.plugins, 'preset ' + (config.id || '?'), errors)
                  }
                }
              }
            }
          }
        } catch (error) {
          errors.push('YAML: ' + errorText(error))
        }
      }
    }
  }
  const skillsDir = path.join(target.root, 'skills')
  try {
    if (fs.existsSync(skillsDir)) {
      for (const name of fs.readdirSync(skillsDir)) {
        const file = path.join(skillsDir, name, 'SKILL.md')
        if (!fs.existsSync(file)) continue
        const text = fs.readFileSync(file, 'utf8')
        if (!/^---\s*\r?\n/.test(text)) errors.push('skills/' + name + '/SKILL.md: нет YAML frontmatter')
        else if (!/\nname\s*:/.test(text) || !/\ndescription\s*:/.test(text)) errors.push('skills/' + name + '/SKILL.md: нет name/description')
      }
    }
  } catch {}
  return { ok: errors.length === 0, errors: errors.slice(0, 20) }
}

/**
 * Determine whether a target has the mandatory test gate. A target without
 * tests is never changed automatically during improvement.
 */
export async function testPlanForTarget(target, cfg) {
  if (target.kind === 'preset') {
    const yamlModule = await resolveYamlModule(cfg)
    if (!yamlModule) return { kind: 'preset-validator', available: false, reason: 'не найден YAML-валидатор пресета DSH (пакет yaml)' }
    return { kind: 'preset-validator', available: true, yamlModule }
  }
  const scripts = target.package?.scripts || {}
  if (typeof scripts.check === 'string' && scripts.check.trim()) return { kind: 'npm', available: true, script: 'check' }
  if (typeof scripts.test === 'string' && scripts.test.trim()) return { kind: 'npm', available: true, script: 'test' }
  const testsDir = path.join(target.root, 'tests')
  let files = []
  try {
    files = fs.readdirSync(testsDir)
      .filter(name => /\.(test|spec)\.[cm]?[jt]sx?$/i.test(name))
      .map(name => path.join('tests', name))
  } catch {}
  if (files.length > 0) return { kind: 'node-test', available: true, files }
  return { kind: 'none', available: false, reason: 'нет npm test / npm run check и тестовых файлов' }
}

/* -------------------------------------------------------------------------- */
/* Pre-change snapshot                                                         */
/* -------------------------------------------------------------------------- */

function snapshotRoot(cfg) {
  return path.join(cfg.safetyRoot, 'backups', 'improvement')
}

function safeRel(rel) {
  const parts = String(rel).replace(/\\/g, '/').split('/')
  if (parts.length === 0 || parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new Error('недопустимый относительный путь снимка: ' + rel)
  }
  return parts.join('/')
}

function safeTargetId(key) {
  return String(key).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'target'
}

function manifestPath(manifest) {
  return path.join(manifest.dir, 'manifest.json')
}

function writeManifest(manifest) {
  writeJsonAtomicSync(manifestPath(manifest), manifest)
}

function snapshotReadme(manifest) {
  return [
    '# DSH-Safety — pre-change снимок улучшения',
    '',
    'Создан автоматически ДО первой правки файлов плагина или режима в ходе улучшения сессии.',
    'Это частичный снимок только затронутых файлов; полный профиль он не заменяет.',
    '',
    '- sessionId: ' + (manifest.sessionId || '—'),
    '- createdAt: ' + manifest.createdAt,
    '- status: ' + manifest.status,
    '',
    'manifest.json содержит originalPath, existed, sha256, bytes каждого файла.',
    'files/ содержит байтовые копии; по ним выполняется автоматический откат при падении тестов.',
    'Портативная копия: ' + path.basename(manifest.zipPath) + ' рядом с каталогом снимка.',
    '',
  ].join('\n')
}

function rebuildSnapshotZip(manifest) {
  if (!manifest.zipPath) return
  const entries = [
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8') },
  ]
  try { entries.push({ name: 'README.md', data: fs.readFileSync(path.join(manifest.dir, 'README.md')) }) } catch {}
  for (const file of manifest.files || []) {
    if (!file.existed || !file.archivedPath) continue
    try { entries.push({ name: file.archivedPath, data: fs.readFileSync(path.join(manifest.dir, ...file.archivedPath.split('/'))) }) } catch {}
  }
  const buffer = createZip(entries)
  const tmp = manifest.zipPath + '.tmp-' + process.pid + '-' + Date.now().toString(36)
  fs.writeFileSync(tmp, buffer)
  fs.renameSync(tmp, manifest.zipPath)
  manifest.zipBytes = buffer.length
  manifest.zipSha256 = sha256Buffer(buffer)
}

function updateState(cfg, manifest) {
  const state = loadState(cfg)
  state.lastPrechange = manifest
  state.lastPrechangeAt = nowIso()
  state.lastPrechangeStatus = manifest.status
  saveState(cfg, state)
}

export function openPrechangeSnapshot(cfg, sessionId, target) {
  const root = snapshotRoot(cfg)
  ensureDirSync(root)
  const base = 'prechange-' + stamp() + '-' + String(sessionId || 'session').replace(/[^a-zA-Z0-9_-]+/g, '').slice(0, 8)
  let id = base
  let n = 2
  while (fs.existsSync(path.join(root, id)) || fs.existsSync(path.join(root, id + '.zip'))) id = base + '-' + n++
  const dir = path.join(root, id)
  ensureDirSync(dir)
  const manifest = {
    schemaVersion: PRECHANGE_SCHEMA_VERSION,
    kind: PRECHANGE_KIND,
    id,
    sessionId: sessionId || null,
    createdAt: nowIso(),
    status: 'open',
    dir,
    zipPath: path.join(root, id + '.zip'),
    targets: [],
    files: [],
  }
  fs.writeFileSync(path.join(dir, 'README.md'), snapshotReadme(manifest), 'utf8')
  writeManifest(manifest)
  rebuildSnapshotZip(manifest)
  writeManifest(manifest)
  updateState(cfg, manifest)
  log(cfg, 'pre-change snapshot opened: ' + manifest.zipPath + ' for ' + (target ? target.title : '—'))
  return manifest
}

/**
 * Add target files to the snapshot. Every file is copied BEFORE the mutating
 * tool body executes; missing files are recorded as existed=false so rollback
 * can remove them.
 */
export function capturePrechangeFiles(cfg, manifest, candidates) {
  if (!manifest || manifest.status !== 'open') throw new Error('pre-change снимок закрыт: ' + (manifest ? manifest.status : 'нет'))
  let added = 0
  for (const candidate of candidates || []) {
    const target = candidate.target
    const rel = safeRel(candidate.rel)
    if (!manifest.targets.some(item => item.key === target.key)) {
      manifest.targets.push({ key: target.key, id: target.id, kind: target.kind, title: target.title, root: target.root })
    }
    if (manifest.files.some(item => item.targetKey === target.key && item.rel === rel)) continue
    const absPath = path.resolve(candidate.absPath)
    let existed = false
    let data = null
    try {
      const st = fs.statSync(absPath)
      if (st.isFile()) {
        existed = true
        data = fs.readFileSync(absPath)
      }
    } catch {}
    const archivedPath = existed ? ('files/' + safeTargetId(target.key) + '/' + rel) : null
    if (existed) {
      const dest = path.join(manifest.dir, ...archivedPath.split('/'))
      ensureDirSync(path.dirname(dest))
      fs.writeFileSync(dest, data)
    }
    manifest.files.push({
      targetKey: target.key,
      targetKind: target.kind,
      targetId: target.id,
      targetTitle: target.title,
      rel,
      originalPath: absPath,
      existed,
      sha256: existed ? sha256Buffer(data) : null,
      bytes: existed ? data.length : 0,
      archivedPath,
    })
    added++
  }
  if (added > 0) {
    writeJsonAtomicSync(manifestPath(manifest), manifest)
    rebuildSnapshotZip(manifest)
    writeManifest(manifest)
    updateState(cfg, manifest)
    log(cfg, 'pre-change captured ' + added + ' file(s) in ' + manifest.id + ' total=' + manifest.files.length)
  }
  return manifest
}

export function changedSnapshotFiles(manifest) {
  const changed = []
  for (const file of manifest.files || []) {
    let currentSha = null
    try {
      if (fs.statSync(file.originalPath).isFile()) currentSha = sha256FileSync(file.originalPath)
    } catch {}
    const before = file.existed ? (file.sha256 || null) : null
    if (currentSha !== before) changed.push({ ...file, currentSha })
  }
  return changed
}

function resultTail(result) {
  const text = String((result && (result.stderr || '') + '\n' + (result && (result.stdout || ''))).trim())
  return text.length > TAIL_CHARS ? '…' + text.slice(-TAIL_CHARS) : text
}

async function runSyntaxSteps(changed, signal) {
  const steps = []
  for (const file of changed) {
    const ext = path.extname(file.rel).toLowerCase()
    if (['.js', '.mjs', '.cjs'].includes(ext)) {
      if (!fs.existsSync(file.originalPath)) {
        steps.push({ step: 'node --check ' + file.rel, ok: true, note: 'файл удалён — проверять нечего' })
        continue
      }
      try {
        const result = await run(process.execPath, ['--check', file.originalPath], {
          env: { ELECTRON_RUN_AS_NODE: '1' },
          timeoutMs: 60000,
          signal,
        })
        steps.push({
          step: 'node --check ' + file.rel,
          ok: result.code === 0,
          code: result.code,
          output: result.code === 0 ? '' : resultTail(result),
        })
      } catch (error) {
        steps.push({ step: 'node --check ' + file.rel, ok: false, error: errorText(error) })
      }
    } else if (ext === '.json') {
      try {
        JSON.parse(fs.readFileSync(file.originalPath, 'utf8'))
        steps.push({ step: 'JSON ' + file.rel, ok: true })
      } catch (error) {
        steps.push({ step: 'JSON ' + file.rel, ok: false, error: errorText(error) })
      }
    }
  }
  return steps
}

function liveTarget(cfg, savedTarget) {
  const found = listImprovementTargets(cfg).find(item => item.key === savedTarget.key)
  if (found) return found
  return {
    key: savedTarget.key,
    id: savedTarget.id,
    kind: savedTarget.kind,
    title: savedTarget.title,
    root: savedTarget.root,
    dir: path.basename(savedTarget.root),
    package: readPackage(savedTarget.root),
    filter: () => true,
    patchPath: null,
  }
}

/**
 * `npm.cmd` cannot be spawned directly without a shell on Windows. Script
 * names are fixed ("check"/"test") from package.json, so invoking cmd.exe with
 * the constant command string is safe here.
 */
function runNpmScript(script, cwd, options) {
  if (process.platform === 'win32') {
    return run('cmd.exe', ['/d', '/s', '/c', 'npm run ' + script], { cwd, ...options })
  }
  return run('npm', ['run', script], { cwd, ...options })
}

/**
 * Run the mandatory test gate for every changed target:
 * 1) syntax checks on changed files (node --check / JSON);
 * 2) full `npm run check` or `npm test` for the affected plugin, or the DSH
 *    preset validator for a mode bundle.
 * Returns { ok, changedFiles, steps } without touching the files.
 */
export async function verifyImprovementSnapshot(cfg, manifest, { signal } = {}) {
  const changed = changedSnapshotFiles(manifest)
  if (changed.length === 0) return { ok: true, changedFiles: [], steps: [], noChanges: true }
  const steps = await runSyntaxSteps(changed, signal)
  let ok = steps.every(step => step.ok)
  if (!ok) {
    // Fail fast: a syntax error makes the full test run meaningless.
    return {
      ok: false,
      changedFiles: changed.map(file => ({ rel: file.rel, targetKey: file.targetKey, targetTitle: file.targetTitle })),
      steps,
    }
  }
  const byTarget = new Map()
  for (const file of changed) {
    if (!byTarget.has(file.targetKey)) byTarget.set(file.targetKey, [])
    byTarget.get(file.targetKey).push(file)
  }
  for (const savedTarget of manifest.targets || []) {
    if (!byTarget.has(savedTarget.key)) continue
    const target = liveTarget(cfg, savedTarget)
    let plan
    try {
      plan = await testPlanForTarget(target, cfg)
    } catch (error) {
      steps.push({ step: 'план тестов (' + savedTarget.title + ')', ok: false, error: errorText(error) })
      ok = false
      continue
    }
    if (!plan.available) {
      steps.push({ step: 'тесты (' + savedTarget.title + ')', ok: false, error: plan.reason })
      ok = false
      continue
    }
    if (plan.kind === 'npm') {
      try {
        const result = await runNpmScript(plan.script, target.root, {
          timeoutMs: cfg.improvementTestTimeoutMs || 10 * 60 * 1000,
          signal,
        })
        steps.push({
          step: 'npm run ' + plan.script + ' (' + savedTarget.title + ')',
          ok: result.code === 0,
          code: result.code,
          output: result.code === 0 ? '' : resultTail(result),
        })
        if (result.code !== 0) ok = false
      } catch (error) {
        steps.push({ step: 'npm run ' + plan.script + ' (' + savedTarget.title + ')', ok: false, error: errorText(error) })
        ok = false
      }
    } else if (plan.kind === 'node-test') {
      try {
        const result = await run(process.execPath, ['--test', ...plan.files], {
          cwd: target.root,
          env: { ELECTRON_RUN_AS_NODE: '1' },
          timeoutMs: cfg.improvementTestTimeoutMs || 10 * 60 * 1000,
          signal,
        })
        steps.push({
          step: 'node --test (' + savedTarget.title + ')',
          ok: result.code === 0,
          code: result.code,
          output: result.code === 0 ? '' : resultTail(result),
        })
        if (result.code !== 0) ok = false
      } catch (error) {
        steps.push({ step: 'node --test (' + savedTarget.title + ')', ok: false, error: errorText(error) })
        ok = false
      }
    } else if (plan.kind === 'preset-validator') {
      const validation = await validatePresetTarget(target, cfg, { yamlModule: plan.yamlModule })
      steps.push({
        step: 'валидатор пресета (' + savedTarget.title + ')',
        ok: validation.ok,
        error: validation.ok ? '' : validation.errors.join('; '),
      })
      if (!validation.ok) ok = false
    }
  }
  return {
    ok,
    changedFiles: changed.map(file => ({ rel: file.rel, targetKey: file.targetKey, targetTitle: file.targetTitle })),
    steps,
  }
}

/**
 * Restore every captured file to its pre-change bytes. Files that did not
 * exist before the change are removed. All operations stay inside the files
 * listed in the snapshot manifest.
 */
export function rollbackPrechangeSnapshot(cfg, manifest) {
  const errors = []
  let restored = 0
  let removed = 0
  for (const file of manifest.files || []) {
    try {
      if (file.existed) {
        if (!file.archivedPath) throw new Error('нет archivedPath')
        const source = path.join(manifest.dir, ...file.archivedPath.split('/'))
        const data = fs.readFileSync(source)
        if (sha256Buffer(data) !== file.sha256) throw new Error('SHA-256 снимка не совпал для ' + file.rel)
        ensureDirSync(path.dirname(file.originalPath))
        const tmp = file.originalPath + '.dsh-safety-restore-' + process.pid + '-' + Date.now().toString(36)
        fs.writeFileSync(tmp, data)
        fs.renameSync(tmp, file.originalPath)
        if (sha256FileSync(file.originalPath) !== file.sha256) throw new Error('SHA-256 после восстановления не совпал для ' + file.rel)
        restored++
      } else if (fs.existsSync(file.originalPath)) {
        fs.rmSync(file.originalPath, { force: true })
        removed++
      }
    } catch (error) {
      errors.push(file.rel + ': ' + errorText(error))
    }
  }
  return { ok: errors.length === 0, restored, removed, errors }
}

export function markPrechangeStatus(cfg, manifest, status, extra = {}) {
  manifest.status = status
  manifest.statusAt = nowIso()
  Object.assign(manifest, extra)
  writeJsonAtomicSync(manifestPath(manifest), manifest)
  try { rebuildSnapshotZip(manifest) } catch {}
  writeManifest(manifest)
  updateState(cfg, manifest)
  log(cfg, 'pre-change snapshot ' + manifest.id + ' status=' + status)
  return manifest
}

export function prechangeSummary(manifest) {
  if (!manifest) return 'нет'
  const targets = (manifest.targets || []).map(item => item.title).join(', ') || '—'
  return manifest.id + ' [' + manifest.status + '] — ' + targets + ', файлов: ' + (manifest.files || []).length
}
