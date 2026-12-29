import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/config.mjs'
import { loadState } from '../lib/fingerprint.mjs'
import { sha256Buffer } from '../lib/util.mjs'
import {
  capturePrechangeFiles,
  changedSnapshotFiles,
  classifyImprovementCandidates,
  listImprovementTargets,
  markPrechangeStatus,
  openPrechangeSnapshot,
  resetYamlModuleCache,
  rollbackPrechangeSnapshot,
  testPlanForTarget,
  validatePresetTarget,
  verifyImprovementSnapshot,
} from '../lib/improvement.mjs'
import { FOLLOWUP_SOURCE, apply } from '../index.js'

const REAL_PLUGIN_DIR = path.resolve(import.meta.dirname, '..')

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitFor(fn, timeoutMs = 90000) {
  const start = Date.now()
  let last
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn()
      if (value) return value
      last = value
    } catch (error) {
      last = error
    }
    await sleep(50)
  }
  throw new Error('timeout waiting for condition; last=' + String(last))
}

function findYamlModule() {
  const candidates = []
  if (process.env.DSH_SAFETY_YAML_MODULE) candidates.push(process.env.DSH_SAFETY_YAML_MODULE)
  if (process.env.DSH_PROFILE_DIR) candidates.push(path.join(process.env.DSH_PROFILE_DIR, 'node_modules', 'yaml', 'dist', 'index.js'))
  if (process.env.DSH_INSTALL_DIR) candidates.push(path.resolve(process.env.DSH_INSTALL_DIR, '..', '..', 'yaml', 'dist', 'index.js'))
  for (const candidate of candidates) {
    try { if (fs.existsSync(candidate)) return candidate } catch {}
  }
  return ''
}

const YAML_MODULE = findYamlModule()

const PRESET_YAML = [
  '- insert:',
  '    - id: preset-demo-mode',
  "      name: '@deepseek-ai/dsh-agent-preset'",
  '      config:',
  '        id: demo-mode',
  '        name: Demo Mode',
  '        plugins:',
  '          - id: tool-todo',
  "            name: '@deepseek-ai/dsh-tool-todo'",
  '            config:',
  '              allowParallelInProgress: true',
  '',
].join('\n')

function makeTestPlugin(root, id) {
  const dir = path.join(root, id)
  write(path.join(dir, 'package.json'), JSON.stringify({
    name: id,
    version: '1.0.0',
    type: 'module',
    scripts: { test: 'node --test tests/a.test.mjs' },
  }, null, 2))
  write(path.join(dir, 'index.js'), 'export const value = 1\n')
  write(path.join(dir, 'tests', 'a.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    "import { fileURLToPath } from 'node:url'",
    'const here = path.dirname(fileURLToPath(import.meta.url))',
    "test('plugin value is two', () => {",
    "  const text = fs.readFileSync(path.join(here, '..', 'index.js'), 'utf8')",
    '  assert.match(text, /value = 2/)',
    '})',
    '',
  ].join('\n'))
  return dir
}

function makeMode(root, name, presetId) {
  const dir = path.join(root, name)
  write(path.join(dir, 'package.json'), JSON.stringify({
    name,
    version: '1.0.0',
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }, null, 2))
  write(path.join(dir, 'cordis.patch.yml'), PRESET_YAML.replace('demo-mode', presetId))
  write(path.join(dir, 'skills', 'demo', 'SKILL.md'), ['---', 'name: demo', 'description: demo', '---', '', '# Demo', ''].join('\n'))
  return dir
}

function makeEnv({ includeNoTests = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-improvement-test-'))
  const home = path.join(root, 'home')
  const dshHome = path.join(home, '.dsh')
  const safetyRoot = path.join(home, 'Documents', 'DSH-Safety')
  const workspaceRoot = path.join(root, 'workspace')
  const profileDir = path.join(dshHome, 'profiles', 'desktop')
  write(path.join(profileDir, 'package.json'), '{"name":"profile"}\n')
  const pluginDir = makeTestPlugin(workspaceRoot, 'dsh-plugin-a')
  const modeDir = makeMode(workspaceRoot, 'dsh-mode-b', 'demo-mode')
  makeMode(workspaceRoot, 'dsh-mode-c', 'mode-c')
  if (includeNoTests) {
    write(path.join(workspaceRoot, 'dsh-no-tests', 'package.json'), JSON.stringify({ name: 'dsh-no-tests', version: '1.0.0', type: 'module' }))
    write(path.join(workspaceRoot, 'dsh-no-tests', 'index.js'), 'export const x = 1\n')
  }
  const plugins = [
    { id: 'dsh-plugin-a', dir: 'dsh-plugin-a', mode: 'direct' },
    { id: 'dsh-mode-b', dir: 'dsh-mode-b', mode: 'direct' },
  ]
  if (includeNoTests) plugins.push({ id: 'dsh-no-tests', dir: 'dsh-no-tests', mode: 'direct' })
  const overrides = {
    home,
    dshHome,
    safetyRoot,
    workspaceRoot,
    profile: 'desktop',
    plugins,
    pluginDir: REAL_PLUGIN_DIR,
    githubOwner: 'testowner',
    autoOffer: true,
    improvementTestTimeoutMs: 120000,
    ...(YAML_MODULE ? { improvementYamlModule: YAML_MODULE } : {}),
  }
  const cfg = loadConfig(overrides)
  return { root, home, dshHome, safetyRoot, workspaceRoot, profileDir, cfg, overrides, pluginDir, modeDir }
}

function readState(cfg) {
  return JSON.parse(fs.readFileSync(cfg.stateFile, 'utf8'))
}

test('targets: cfg plugins plus preset bundles, including auto-discovered modes; only mutations of targets are candidates', () => {
  const env = makeEnv()
  try {
    resetYamlModuleCache()
    const targets = listImprovementTargets(env.cfg)
    assert.deepEqual(targets.map(item => item.key).sort(), ['plugin:dsh-plugin-a', 'preset:dsh-mode-b', 'preset:dsh-mode-c'])
    const modeB = targets.find(item => item.key === 'preset:dsh-mode-b')
    assert.equal(modeB.kind, 'preset')
    assert.match(modeB.title, /режим/)
    const pluginA = targets.find(item => item.key === 'plugin:dsh-plugin-a')
    const hit = classifyImprovementCandidates(env.cfg, 'write', { file_path: path.join(pluginA.root, 'index.js'), content: 'x' }, env.workspaceRoot)
    assert.equal(hit.length, 1)
    assert.equal(hit[0].rel, 'index.js')
    const modeHit = classifyImprovementCandidates(env.cfg, 'write', { file_path: path.join(env.workspaceRoot, 'dsh-mode-c', 'cordis.patch.yml'), content: 'x' }, env.workspaceRoot)
    assert.equal(modeHit[0].target.key, 'preset:dsh-mode-c')
    assert.equal(classifyImprovementCandidates(env.cfg, 'write', { file_path: path.join(env.workspaceRoot, 'dsh-mode-c', 'node_modules', 'x.js'), content: 'x' }, env.workspaceRoot).length, 0)
    assert.equal(classifyImprovementCandidates(env.cfg, 'read', { file_path: path.join(pluginA.root, 'index.js') }, env.workspaceRoot).length, 0)
    const patch = [
      '*** Begin Patch',
      '*** Update File: ' + path.join(pluginA.root, 'index.js'),
      '@@',
      '-export const value = 1',
      '+export const value = 2',
      '*** End Patch',
    ].join('\n')
    const patched = classifyImprovementCandidates(env.cfg, 'apply_patch', { input: patch }, env.workspaceRoot)
    assert.equal(patched.length, 1)
    assert.equal(patched[0].rel, 'index.js')
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('pre-change snapshot: captures target files with SHA-256, is idempotent, restores bytes and removes created files', () => {
  const env = makeEnv()
  try {
    const target = listImprovementTargets(env.cfg).find(item => item.key === 'plugin:dsh-plugin-a')
    const indexAbs = path.join(target.root, 'index.js')
    const newAbs = path.join(target.root, 'new-file.js')
    const original = fs.readFileSync(indexAbs, 'utf8')
    const snapshot = openPrechangeSnapshot(env.cfg, 'session-snap', target)
    capturePrechangeFiles(env.cfg, snapshot, [
      { target, absPath: indexAbs, rel: 'index.js' },
      { target, absPath: newAbs, rel: 'new-file.js' },
    ])
    capturePrechangeFiles(env.cfg, snapshot, [{ target, absPath: indexAbs, rel: 'index.js' }])
    assert.equal(snapshot.files.length, 2)
    assert.equal(snapshot.files[0].sha256, sha256Buffer(Buffer.from(original)))
    assert.equal(snapshot.files[1].existed, false)
    assert.ok(fs.existsSync(snapshot.zipPath))
    assert.match(snapshot.zipSha256, /^[a-f0-9]{64}$/)
    assert.equal(readState(env.cfg).lastPrechange.status, 'open')
    write(indexAbs, 'changed bytes\n')
    write(newAbs, 'created bytes\n')
    assert.equal(changedSnapshotFiles(snapshot).length, 2)
    const rollback = rollbackPrechangeSnapshot(env.cfg, snapshot)
    assert.equal(rollback.ok, true, rollback.errors.join('; '))
    assert.equal(rollback.restored, 1)
    assert.equal(rollback.removed, 1)
    assert.equal(fs.readFileSync(indexAbs, 'utf8'), original)
    assert.equal(fs.existsSync(newAbs), false)
    markPrechangeStatus(env.cfg, snapshot, 'rolledBack', { rollback })
    assert.equal(readState(env.cfg).lastPrechange.status, 'rolledBack')
    assert.equal(readState(env.cfg).lastPrechangeStatus, 'rolledBack')
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('test gate: syntax first, then full npm test; a passing fix is verified', async () => {
  const env = makeEnv()
  try {
    const target = listImprovementTargets(env.cfg).find(item => item.key === 'plugin:dsh-plugin-a')
    const indexAbs = path.join(target.root, 'index.js')
    const snapshot = openPrechangeSnapshot(env.cfg, 'session-verify-ok', target)
    capturePrechangeFiles(env.cfg, snapshot, [{ target, absPath: indexAbs, rel: 'index.js' }])
    write(indexAbs, 'export const value = 2\n')
    const result = await verifyImprovementSnapshot(env.cfg, snapshot)
    assert.equal(result.ok, true, JSON.stringify(result.steps))
    const names = result.steps.map(step => step.step)
    const syntaxIndex = names.findIndex(name => name.startsWith('node --check index.js'))
    const npmIndex = names.findIndex(name => name.includes('npm run test'))
    assert.ok(syntaxIndex >= 0)
    assert.ok(npmIndex > syntaxIndex, 'full npm test runs after syntax checks: ' + names.join(' | '))
    assert.equal(result.changedFiles.length, 1)
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('test gate: failing npm test and syntax error are both rejected; rollback restores pre-change bytes', async () => {
  const env = makeEnv()
  try {
    const target = listImprovementTargets(env.cfg).find(item => item.key === 'plugin:dsh-plugin-a')
    const indexAbs = path.join(target.root, 'index.js')
    const original = fs.readFileSync(indexAbs, 'utf8')

    const redSnapshot = openPrechangeSnapshot(env.cfg, 'session-verify-red', target)
    capturePrechangeFiles(env.cfg, redSnapshot, [{ target, absPath: indexAbs, rel: 'index.js' }])
    write(indexAbs, 'export const value = 3\n')
    const red = await verifyImprovementSnapshot(env.cfg, redSnapshot)
    assert.equal(red.ok, false)
    const npmStep = red.steps.find(step => step.step.includes('npm run test'))
    assert.ok(npmStep && npmStep.ok === false)
    const rb = rollbackPrechangeSnapshot(env.cfg, redSnapshot)
    assert.equal(rb.ok, true)
    assert.equal(fs.readFileSync(indexAbs, 'utf8'), original)
    markPrechangeStatus(env.cfg, redSnapshot, 'rolledBack', { verification: { ok: red.ok, steps: red.steps } })

    const syntaxSnapshot = openPrechangeSnapshot(env.cfg, 'session-verify-syntax', target)
    capturePrechangeFiles(env.cfg, syntaxSnapshot, [{ target, absPath: indexAbs, rel: 'index.js' }])
    write(indexAbs, 'export const value = (\n')
    const broken = await verifyImprovementSnapshot(env.cfg, syntaxSnapshot)
    assert.equal(broken.ok, false)
    const syntaxStep = broken.steps.find(step => step.step.startsWith('node --check index.js'))
    assert.ok(syntaxStep && syntaxStep.ok === false)
    assert.equal(broken.steps.some(step => step.step.includes('npm run test')), false, 'full tests are skipped after a syntax failure')
    const rb2 = rollbackPrechangeSnapshot(env.cfg, syntaxSnapshot)
    assert.equal(rb2.ok, true)
    assert.equal(fs.readFileSync(indexAbs, 'utf8'), original)
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('preset validator: valid mode passes; invalid tool-todo config and broken YAML fail; valid mode edit is verified', async (t) => {
  if (!YAML_MODULE) {
    t.skip('yaml module is not available in this environment')
    return
  }
  const env = makeEnv()
  try {
    resetYamlModuleCache()
    const target = listImprovementTargets(env.cfg).find(item => item.key === 'preset:dsh-mode-b')
    const plan = await testPlanForTarget(target, env.cfg)
    assert.equal(plan.available, true)
    assert.equal(plan.kind, 'preset-validator')
    const valid = await validatePresetTarget(target, env.cfg, { yamlModule: plan.yamlModule })
    assert.equal(valid.ok, true, valid.errors.join('; '))

    const patchPath = path.join(target.root, 'cordis.patch.yml')
    const snapshot = openPrechangeSnapshot(env.cfg, 'session-preset-ok', target)
    capturePrechangeFiles(env.cfg, snapshot, [{ target, absPath: patchPath, rel: 'cordis.patch.yml' }])
    write(patchPath, PRESET_YAML.replace('name: Demo Mode', 'name: Demo Mode 2'))
    const okEdit = await verifyImprovementSnapshot(env.cfg, snapshot)
    assert.equal(okEdit.ok, true, JSON.stringify(okEdit.steps))
    assert.ok(okEdit.steps.some(step => step.step.startsWith('валидатор пресета')))

    const badSnapshot = openPrechangeSnapshot(env.cfg, 'session-preset-bad', target)
    capturePrechangeFiles(env.cfg, badSnapshot, [{ target, absPath: patchPath, rel: 'cordis.patch.yml' }])
    write(patchPath, PRESET_YAML.replace('allowParallelInProgress: true', 'allowParallelInProgress: nope'))
    const bad = await verifyImprovementSnapshot(env.cfg, badSnapshot)
    assert.equal(bad.ok, false)
    assert.match(JSON.stringify(bad.steps), /allowParallelInProgress/)
    const rb = rollbackPrechangeSnapshot(env.cfg, badSnapshot)
    assert.equal(rb.ok, true)
    assert.match(fs.readFileSync(patchPath, 'utf8'), /allowParallelInProgress: true/)

    write(patchPath, 'not: [valid')
    const broken = await validatePresetTarget(target, env.cfg, { yamlModule: plan.yamlModule })
    assert.equal(broken.ok, false)
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

function bootRuntime(env) {
  const tools = []
  const observers = new Map()
  const asks = []
  const sections = []
  const holder = { turnStopping: null }
  const session = { id: 'session-int', cwd: env.workspaceRoot, header: { delegationDepth: 0, origin: 'user' } }
  const agent = {
    id: 'session-int',
    session,
    followups: [],
    followup(message) { this.followups.push(message) },
    ctx: { on(event, fn) { if (event === 'agent/turn-stopping') holder.turnStopping = fn; return () => {} } },
  }
  let cleanup = () => {}
  const ctx = {
    tools: { register(tool) { tools.push(tool); return () => {} } },
    systemPrompt: { getSectionOrder() { return 2900 }, section(section) { sections.push(section); return () => {} } },
    userQuestions: { async ask(request) { asks.push(request); return { answers: [] } } },
    on(event, fn) {
      if (!observers.has(event)) observers.set(event, [])
      observers.get(event).push(fn)
      return () => {}
    },
    effect(fn) { cleanup = fn() },
    agents: { list: () => [agent], get: () => agent },
  }
  const cleanupResult = apply(ctx, env.overrides)
  const emit = (targetSession, event) => {
    for (const fn of observers.get('session/event') || []) fn(targetSession, event)
  }
  const preExecute = async (exec) => {
    const listeners = observers.get('tools/pre-execute') || []
    const next = index => async () => {
      if (index >= listeners.length) return { kind: 'allow' }
      return listeners[index](exec, next(index + 1))
    }
    return next(0)()
  }
  return {
    tools, observers, asks, sections, agent, session, holder, emit, preExecute,
    cleanup() {
      try { if (typeof cleanup === 'function') cleanup() } catch {}
      try { if (typeof cleanupResult === 'function') cleanupResult() } catch {}
    },
  }
}

async function waitBaseline(cfg) {
  await waitFor(() => {
    if (!fs.existsSync(cfg.stateFile)) return false
    return Boolean(readState(cfg).artifactBaseline)
  })
}

test('runtime: pre-execute snapshot is created before mutation; successful fix passes tests and stays', async () => {
  const env = makeEnv()
  const rt = bootRuntime(env)
  try {
    await waitBaseline(env.cfg)
    rt.emit(rt.session, { type: 'user/message', data: { source: { kind: FOLLOWUP_SOURCE } } })
    const indexAbs = path.join(env.workspaceRoot, 'dsh-plugin-a', 'index.js')
    const decision = await rt.preExecute({ name: 'write', arguments: { file_path: indexAbs, content: 'export const value = 2\n' }, agent: rt.agent })
    assert.equal(decision.kind, 'allow', JSON.stringify(decision))
    const before = readState(env.cfg)
    assert.equal(before.lastPrechange.status, 'open')
    assert.equal(before.lastPrechange.files.length, 1)
    assert.equal(before.lastPrechange.files[0].sha256, sha256Buffer(Buffer.from('export const value = 1\n')))
    assert.ok(fs.existsSync(before.lastPrechange.zipPath), 'pre-change snapshot exists before the file is changed')
    write(indexAbs, 'export const value = 2\n')
    rt.emit(rt.session, { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: indexAbs, content: '...' }) } })
    await rt.holder.turnStopping({ agent: rt.agent })
    await waitFor(() => readState(env.cfg).lastPrechange?.status === 'verified')
    assert.equal(fs.readFileSync(indexAbs, 'utf8'), 'export const value = 2\n')
    const state = readState(env.cfg)
    assert.ok(state.lastPrechange.verification.steps.some(step => step.step.includes('npm run test') && step.ok))
    assert.equal(state.lastPrechangeStatus, 'verified')
  } finally {
    rt.cleanup()
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('runtime: failing tests restore the snapshot, notify, and seal the session against retries', async () => {
  const env = makeEnv()
  const rt = bootRuntime(env)
  try {
    await waitBaseline(env.cfg)
    rt.emit(rt.session, { type: 'user/message', data: { source: { kind: FOLLOWUP_SOURCE } } })
    const indexAbs = path.join(env.workspaceRoot, 'dsh-plugin-a', 'index.js')
    const decision = await rt.preExecute({ name: 'edit', arguments: { file_path: indexAbs, old_string: 'value = 1', new_string: 'value = 3' }, agent: rt.agent })
    assert.equal(decision.kind, 'allow', JSON.stringify(decision))
    write(indexAbs, 'export const value = 3\n')
    rt.emit(rt.session, { type: 'tool/call', data: { name: 'edit', arguments: JSON.stringify({ file_path: indexAbs }) } })
    await rt.holder.turnStopping({ agent: rt.agent })
    await waitFor(() => readState(env.cfg).lastPrechange?.status === 'rolledBack')
    assert.equal(fs.readFileSync(indexAbs, 'utf8'), 'export const value = 1\n', 'failed fix is rolled back')
    assert.ok(rt.agent.followups.some(message => message.content[0].text.includes('автоматически откатана')))
    const denied = await rt.preExecute({ name: 'write', arguments: { file_path: indexAbs, content: 'export const value = 4\n' }, agent: rt.agent })
    assert.equal(denied.kind, 'deny')
    assert.match(denied.reason, /уже откатано/)
    assert.equal(fs.readFileSync(indexAbs, 'utf8'), 'export const value = 1\n')
  } finally {
    rt.cleanup()
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('runtime: a target without tests is denied before any change and reported without a snapshot', async () => {
  const env = makeEnv({ includeNoTests: true })
  const rt = bootRuntime(env)
  try {
    await waitBaseline(env.cfg)
    rt.emit(rt.session, { type: 'user/message', data: { source: { kind: FOLLOWUP_SOURCE } } })
    const indexAbs = path.join(env.workspaceRoot, 'dsh-no-tests', 'index.js')
    const decision = await rt.preExecute({ name: 'write', arguments: { file_path: indexAbs, content: 'export const x = 2\n' }, agent: rt.agent })
    assert.equal(decision.kind, 'deny')
    assert.match(decision.reason, /нет обязательных тестов/)
    assert.equal(fs.readFileSync(indexAbs, 'utf8'), 'export const x = 1\n')
    await rt.holder.turnStopping({ agent: rt.agent })
    await waitFor(() => rt.agent.followups.some(message => message.content[0].text.includes('без тестов')))
    assert.equal(readState(env.cfg).lastPrechange, undefined)
  } finally {
    rt.cleanup()
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})
