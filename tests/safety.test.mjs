import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { run } from '../lib/util.mjs'
import { loadConfig, makeMirrorFilter } from '../lib/config.mjs'
import {
  buildScopedOfferQuestion,
  decideAnswer,
  isOfferAllowed,
  apply,
  QUESTION_ID,
  TOOL_NAME,
  IMPROVEMENT_TOOL_NAME,
  ANSWER_GITHUB,
  ANSWER_LOCAL,
  ANSWER_LATER,
} from '../index.js'
import {
  collectSettingsEntries,
  scanForSecrets,
  settingsSourceDigest,
} from '../lib/settings.mjs'
import {
  computeFingerprint,
  getPendingChange,
  loadState,
  saveState,
} from '../lib/fingerprint.mjs'
import {
  runSafetyAction,
} from '../lib/engine.mjs'
import {
  syncBackupRepository,
  syncPlugin,
  syncSettings,
} from '../lib/sync.mjs'

const REAL_PLUGIN_DIR = path.resolve(import.meta.dirname, '..')

function tempDir(prefix = 'dsh-safety-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

async function initBare(cfg, repo) {
  const full = path.join(cfg._remoteRoot, cfg.githubOwner, `${repo}.git`)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  const result = await run('git', ['init', '--bare', full], { timeoutMs: 30000 })
  assert.equal(result.code, 0, result.stderr)
  return full
}

function fakeGh(calls = []) {
  return {
    calls,
    async ensureRepo(options) {
      calls.push(options)
      return {
        repo: options.repo,
        created: false,
        visibilityChanged: false,
        data: { private: Boolean(options.isPrivate), html_url: `https://github.com/testowner/${options.repo}` },
      }
    },
  }
}

function makeWorkspace(extraPlugins = []) {
  const root = tempDir()
  const home = path.join(root, 'home')
  const dshHome = path.join(home, '.dsh')
  const safetyRoot = path.join(home, 'Documents', 'DSH-Safety')
  const workspaceRoot = path.join(home, 'Documents', 'deepseek-harness', 'default-workspace')
  const remoteRoot = path.join(root, 'remotes')
  fs.mkdirSync(path.join(workspaceRoot, 'dsh-safety'), { recursive: true })
  const profileDir = path.join(dshHome, 'profiles', 'desktop')
  write(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: { 'dsh-grill-me': 'link:x' } }))
  write(path.join(profileDir, 'cordis.patch.yml'), '- id: demo\n  name: demo\n')
  write(path.join(dshHome, 'dsh-windows-mcp.settings.json'), '{"enabled":true}\n')
  write(path.join(dshHome, 'skills', 'demo', 'SKILL.md'), '# demo skill\n')
  write(path.join(dshHome, 'dsh-config-manager', 'sync', 'backup-schedule.json'), '{"enabled":false}\n')
  write(path.join(dshHome, 'dsh-pet', 'main-config.jsonc'), '{"voice":false}\n')
  write(path.join(dshHome, '.credentials.yaml'), 'secret: demo-plaintext-value\n')
  write(path.join(workspaceRoot, 'dsh-grill-me', 'package.json'), JSON.stringify({ name: 'dsh-grill-me', version: '9.9.9' }))
  write(path.join(workspaceRoot, 'dsh-grill-me', 'index.js'), 'export const demo = true\n')
  const plugins = [
    { id: 'dsh-grill-me', dir: 'dsh-grill-me', repo: 'dsh-grill-me', mode: 'direct', description: 'demo' },
    ...extraPlugins,
  ]
  const cfg = loadConfig({
    home,
    dshHome,
    safetyRoot,
    workspaceRoot,
    pluginDir: REAL_PLUGIN_DIR,
    profile: 'desktop',
    githubOwner: 'testowner',
    plugins,
    gitRemoteBase: pathToFileURL(remoteRoot).href,
    debounceMs: 20,
    backupTimeoutMs: 30000,
    gitTimeoutMs: 60000,
  })
  cfg._remoteRoot = remoteRoot
  return { root, home, dshHome, safetyRoot, workspaceRoot, remoteRoot, cfg }
}

test('scoped offer card has three choices, a recommended first option and a session-scoped question', () => {
  const scope = {
    artifacts: [{ title: 'dsh-grill-me', files: [{ rel: 'index.js' }] }],
    totalFiles: 1,
    isEmpty: false,
  }
  const q = buildScopedOfferQuestion(scope, 'проверка сессии')
  assert.equal(q.id, QUESTION_ID)
  assert.equal(q.question, 'Сделать бэкап изменений этой сессии?')
  assert.equal(q.options[0].label, `${ANSWER_GITHUB} (Recommended)`)
  assert.equal(q.options[1].label, ANSWER_LOCAL)
  assert.equal(q.options[2].label, ANSWER_LATER)
  assert.match(q.detail, /проверка сессии/)
  assert.match(q.detail, /dsh-grill-me/)
  assert.match(q.options[0].description, /только затронутых/)
})

test('answer mapping supports labels, stripped Recommendation suffix and custom text', () => {
  assert.deepEqual(decideAnswer({ selected: [ANSWER_GITHUB] }), { kind: 'github' })
  assert.deepEqual(decideAnswer({ selected: [ANSWER_GITHUB + ' (Recommended)'] }), { kind: 'github' })
  assert.deepEqual(decideAnswer({ selected: [ANSWER_LOCAL] }), { kind: 'local' })
  assert.deepEqual(decideAnswer({ selected: [ANSWER_LATER] }), { kind: 'none' })
  assert.deepEqual(decideAnswer({ selected: [], custom: 'Да, локально + GitHub' }), { kind: 'github' })
  assert.deepEqual(decideAnswer({ selected: [ANSWER_GITHUB], custom: 'только локально, без GitHub' }), { kind: 'local' })
  assert.deepEqual(decideAnswer({ selected: [ANSWER_GITHUB], custom: 'не сейчас, позже' }), { kind: 'none' })
  assert.deepEqual(decideAnswer({ selected: [ANSWER_LOCAL], custom: 'сделай бэкап и потом проверь облако' }), { kind: 'custom', text: 'сделай бэкап и потом проверь облако' })
  assert.deepEqual(decideAnswer({ selected: [], custom: '' }), { kind: 'none' })
})

test('top-level ordinary sessions are allowed; subagents and side sessions are not', () => {
  assert.equal(isOfferAllowed({ session: { header: {} } }), true)
  assert.equal(isOfferAllowed({ session: { header: { delegationDepth: 0 } } }), true)
  assert.equal(isOfferAllowed({ session: { header: { delegationDepth: 1 } } }), false)
  assert.equal(isOfferAllowed({ session: { header: { origin: 'subagent' } } }), false)
})

test('settings plan includes configs/skills and never includes plaintext credentials', () => {
  const env = makeWorkspace()
  try {
    const entries = collectSettingsEntries(env.cfg)
    const targets = entries.map(entry => entry.target)
    assert.ok(targets.includes('dsh-home/dsh-windows-mcp.settings.json'))
    assert.ok(targets.includes('profile/desktop/package.json'))
    assert.ok(targets.includes('profile/desktop/cordis.patch.yml'))
    assert.ok(targets.includes('skills/demo/SKILL.md'))
    assert.ok(targets.includes('plugin-settings/dsh-pet/main-config.jsonc'))
    assert.ok(targets.includes('dsh-config-manager/sync/backup-schedule.json'))
    assert.ok(targets.every(target => !target.includes('.credentials')))
    const digest1 = settingsSourceDigest(env.cfg, { watchOnly: true })
    write(path.join(env.dshHome, 'dsh-windows-mcp.settings.json'), '{"enabled":false}\n')
    const digest2 = settingsSourceDigest(env.cfg, { watchOnly: true })
    assert.notEqual(digest1, digest2)
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('secret scan catches tokens and private keys but accepts the encrypted blob', () => {
  const root = tempDir()
  try {
    write(path.join(root, 'config.yml'), 'apiKey: ghp_' + 'A'.repeat(32) + '\n')
    write(path.join(root, 'key.pem'), '-----BEGIN PRIVATE KEY-----\nabc\n')
    write(path.join(root, 'secrets', 'credentials.dpapi'), 'ghp_' + 'B'.repeat(32))
    const findings = scanForSecrets(root)
    const files = findings.map(item => item.file)
    assert.ok(files.includes('config.yml'))
    assert.ok(files.includes('key.pem'))
    assert.ok(!files.includes('secrets/credentials.dpapi'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('secret scan ignores env-based assignments but still flags literal secret values', () => {
  const root = tempDir()
  try {
    write(path.join(root, 'env-example.js'), "const cfg = {\n  secret: process.env.MAX_WEBHOOK_SECRET,\n  password: import.meta.env.SECRET,\n}\n")
    write(path.join(root, 'literal.js'), "const cfg = {\n  password: 'abcdefghijklmnopqrstuvwxyz',\n}\n")
    const files = scanForSecrets(root).map(item => item.file)
    assert.ok(!files.includes('env-example.js'), 'environment references are not literal secrets')
    assert.ok(files.includes('literal.js'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Valera mirror filter excludes models, engine binaries, venv and caches but keeps code/assets', () => {
  const filter = makeMirrorFilter({ id: 'dsh-plugin-valera' })
  assert.equal(filter('index.js'), true)
  assert.equal(filter('assets/webm/demo.webm'), true)
  assert.equal(filter('engine/voice/valera_voice.py'), true)
  assert.equal(filter('engine/voice/setup-voice.ps1'), true)
  assert.equal(filter('README.md'), true)
  assert.equal(filter('engine/models/sherpa-streaming-ru/encoder.int8.onnx'), false)
  assert.equal(filter('engine/sherpa-onnx-v2.0.3-win-x64-shared-MT-Release/bin/sherpa-onnx.exe'), false)
  assert.equal(filter('engine/voice/.venv/Lib/site-packages/x.py'), false)
  assert.equal(filter('engine/voice/.cache/gigaam/v3.bin'), false)
  assert.equal(filter('engine/voice/__pycache__/x.pyc'), false)
  assert.equal(filter('node_modules/foo/index.js'), false)
  assert.equal(filter('engine/voice/out/result.txt'), false)
})

test('fingerprint detects settings and plugin changes after a baseline is saved', async () => {
  const env = makeWorkspace()
  try {
    const first = await computeFingerprint(env.cfg)
    saveState(env.cfg, { schemaVersion: 1, baselineFingerprint: first })
    assert.equal((await getPendingChange(env.cfg)).changed, false)
    write(path.join(env.dshHome, 'dsh-windows-mcp.settings.json'), '{"enabled":false,"extra":true}\n')
    assert.equal((await getPendingChange(env.cfg)).changed, true)
    const fp2 = await computeFingerprint(env.cfg)
    saveState(env.cfg, { schemaVersion: 1, baselineFingerprint: fp2 })
    write(path.join(env.workspaceRoot, 'dsh-grill-me', 'index.js'), 'export const demo = "changed"\n')
    assert.equal((await getPendingChange(env.cfg)).changed, true)
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('local action runs the DSH-Safety backup entry and stores the baseline', async () => {
  const env = makeWorkspace()
  try {
    write(
      path.join(env.cfg.backupEntry),
      [
        "param([string]$Reason,[switch]$UserRequested,[string]$DshHome,[string]$ProfileName,[string]$SafetyRoot)",
        "$dir = Join-Path $SafetyRoot 'backups\\manual'",
        'New-Item -ItemType Directory -Path $dir -Force | Out-Null',
        "$zip = Join-Path $dir 'manual-test.zip'",
        "[IO.File]::WriteAllText($zip, 'fake zip')",
        "Write-Output ('BACKUP_OK Manual ' + $zip + ' sha256=fake entries=1 bytes=8')",
        "Write-Output 'DSH_SAFETY_BACKUP_OK'",
        'exit 0',
      ].join('\r\n'),
    )
    const report = await runSafetyAction('local', env.cfg, { reason: 'test local' })
    assert.equal(report.ok, true)
    assert.equal(report.backup.ok, true)
    assert.ok(fs.existsSync(report.backup.zipPath))
    const state = loadState(env.cfg)
    assert.equal(state.lastActionMode, 'local')
    assert.equal(state.lastBackupPath, report.backup.zipPath)
    assert.ok(state.baselineFingerprint)
    assert.equal((await getPendingChange(env.cfg)).changed, false)
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('full backup publishes ALL plugins and settings into ONE private repository РезервDSH', async () => {
  const env = makeWorkspace([{ id: 'dsh-other', dir: 'dsh-other', repo: 'dsh-other', mode: 'direct', description: 'other' }])
  try {
    write(path.join(env.workspaceRoot, 'dsh-other', 'package.json'), JSON.stringify({ name: 'dsh-other', version: '2.0.0' }))
    write(path.join(env.workspaceRoot, 'dsh-other', 'index.js'), 'export const other = true\n')
    assert.equal(env.cfg.backupRepo, 'РезервDSH')
    assert.equal(env.cfg.backupRepoSlug, 'RezervDSH')
    const remote = await initBare(env.cfg, env.cfg.backupRepoSlug)
    const calls = []
    const first = await syncBackupRepository(env.cfg, fakeGh(calls))
    assert.equal(first.ok, true, first.error)
    assert.equal(first.action, 'pushed')
    assert.equal(first.repo, 'RezervDSH')
    assert.equal(first.logicalName, 'РезервDSH')
    assert.equal(first.private, true)
    assert.deepEqual(first.plugins.map(item => item.id), ['dsh-grill-me', 'dsh-other'])
    assert.equal(first.settings.ok, true)
    assert.equal(first.settings.credentialsEncrypted, true)
    assert.equal(calls.length, 1, 'only one GitHub repository may be touched')
    assert.equal(calls[0].repo, 'RezervDSH')
    assert.equal(calls[0].isPrivate, true)
    assert.match(calls[0].description, /РезервDSH/)
    assert.match(first.commit || '', /^[0-9a-f]{40}$/)
    const head = await run('git', ['--git-dir', remote, 'rev-parse', 'main'])
    assert.equal(head.code, 0, head.stderr)
    assert.equal(head.stdout.trim(), first.commit)
    const tree = await run('git', ['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main'])
    const names = tree.stdout.split(/\r?\n/).filter(Boolean)
    assert.ok(names.includes('README.md'))
    assert.ok(names.includes('manifest.json'))
    assert.ok(names.includes('restore.ps1'))
    assert.ok(names.includes('plugins/dsh-safety/bootstrap/Restore-DSH.ps1') === false, 'test workspace lists explicit plugins only')
    assert.ok(names.includes('plugins/dsh-grill-me/index.js'))
    assert.ok(names.includes('plugins/dsh-grill-me/package.json'))
    assert.ok(names.includes('plugins/dsh-other/index.js'))
    assert.ok(names.includes('settings/profile/desktop/package.json'))
    assert.ok(names.includes('settings/profile/desktop/cordis.patch.yml'))
    assert.ok(names.includes('settings/dsh-home/dsh-windows-mcp.settings.json'))
    assert.ok(names.includes('settings/skills/demo/SKILL.md'))
    assert.ok(names.includes('settings/manifest.json'))
    assert.ok(names.includes('settings/secrets/credentials.dpapi'))
    assert.ok(!names.some(name => name.endsWith('.credentials.yaml')))
    assert.ok(!names.includes('index.js'), 'plugins must not be published at repository root')
    const readme = await run('git', ['--git-dir', remote, 'show', 'main:README.md'])
    assert.match(readme.stdout, /^# РезервDSH/)
    const manifest = JSON.parse((await run('git', ['--git-dir', remote, 'show', 'main:manifest.json'])).stdout)
    assert.equal(manifest.kind, 'dsh-single-repo-backup')
    assert.equal(manifest.title, 'РезервDSH')
    assert.equal(manifest.repository.logicalName, 'РезервDSH')
    assert.equal(manifest.repository.githubName, 'RezervDSH')
    assert.equal(manifest.repository.private, true)
    assert.deepEqual(manifest.plugins.map(item => item.id), ['dsh-grill-me', 'dsh-other'])
    assert.ok(manifest.plugins.every(item => item.files.every(file => file.sha256.length === 64)))
    assert.equal(manifest.settings.credentials.included, true)
    assert.equal(manifest.settings.credentials.protection, 'Windows DPAPI CurrentUser')
    assert.ok(manifest.settings.files.some(file => file.path === 'settings/profile/desktop/package.json'))
    const blob = await run('git', ['--git-dir', remote, 'show', 'main:settings/secrets/credentials.dpapi'], { timeoutMs: 30000, maxOutputBytes: 1024 * 1024 })
    assert.equal(blob.code, 0)
    assert.ok(!blob.stdout.includes('demo-plaintext-value'))

    const second = await syncBackupRepository(env.cfg, fakeGh(calls))
    assert.equal(second.ok, true, second.error)
    assert.equal(second.action, 'up-to-date')
    assert.equal(second.commit, first.commit)
    assert.equal(calls.length, 2)
    assert.ok(calls.every(call => call.repo === 'RezervDSH'))

    write(path.join(env.workspaceRoot, 'dsh-other', 'index.js'), 'export const other = 3\n')
    const third = await syncBackupRepository(env.cfg, fakeGh(calls))
    assert.equal(third.ok, true, third.error)
    assert.equal(third.action, 'pushed')
    assert.notEqual(third.commit, first.commit)
    const updated = await run('git', ['--git-dir', remote, 'show', 'main:plugins/dsh-other/index.js'])
    assert.equal(updated.stdout.trim(), 'export const other = 3')
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('mirror plugin backup goes under plugins/<id> in the unified repo while excluding heavy runtime files', async () => {
  const root = tempDir()
  const env = makeWorkspace()
  try {
    const valera = path.join(env.workspaceRoot, 'dsh-plugin-valera')
    write(path.join(valera, 'package.json'), JSON.stringify({ name: 'dsh-plugin-valera', version: '1.8.0' }))
    write(path.join(valera, 'index.js'), 'export const valera = true\n')
    write(path.join(valera, 'README.md'), '# Valera\n')
    write(path.join(valera, 'assets', 'demo.webm'), 'fake-media')
    write(path.join(valera, 'engine', 'voice', 'valera_voice.py'), 'print("voice")\n')
    write(path.join(valera, 'engine', 'models', 'huge.onnx'), 'model')
    write(path.join(valera, 'engine', 'sherpa-onnx-bin', 'sherpa.exe'), 'binary')
    write(path.join(valera, 'engine', 'voice', '.venv', 'python.exe'), 'binary')
    write(path.join(valera, 'engine', 'voice', '.cache', 'cache.bin'), 'cache')
    const remote = await initBare(env.cfg, env.cfg.backupRepoSlug)
    const plugin = { id: 'dsh-plugin-valera', dir: 'dsh-plugin-valera', repo: 'dsh-plugin-valera', mode: 'mirror', description: 'valera' }
    env.cfg.plugins.push(plugin)
    const result = await syncPlugin(env.cfg, fakeGh(), plugin)
    assert.equal(result.ok, true, result.error)
    assert.equal(result.action, 'pushed')
    assert.equal(result.repo, 'RezervDSH')
    const tree = await run('git', ['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main'])
    const names = tree.stdout.split(/\r?\n/).filter(Boolean)
    assert.ok(names.includes('plugins/dsh-plugin-valera/index.js'))
    assert.ok(names.includes('plugins/dsh-plugin-valera/README.md'))
    assert.ok(names.includes('plugins/dsh-plugin-valera/assets/demo.webm'))
    assert.ok(names.includes('plugins/dsh-plugin-valera/engine/voice/valera_voice.py'))
    assert.ok(names.every(name => !name.includes('engine/models')))
    assert.ok(names.every(name => !name.includes('sherpa-onnx-bin')))
    assert.ok(names.every(name => !name.includes('.venv')))
    assert.ok(names.every(name => !name.includes('.cache')))
    assert.ok(names.every(name => !name.includes('node_modules')))
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('settings section is pushed into the same private repository with encrypted credentials and skips unchanged repeats', async () => {
  const env = makeWorkspace()
  try {
    const remote = await initBare(env.cfg, env.cfg.backupRepoSlug)
    const calls = []
    const first = await syncSettings(env.cfg, fakeGh(calls))
    assert.equal(first.ok, true, first.error)
    assert.equal(first.action, 'pushed')
    assert.equal(first.repo, 'RezervDSH')
    assert.equal(first.private, true)
    assert.equal(first.credentialsEncrypted, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].repo, 'RezervDSH')
    assert.equal(calls[0].isPrivate, true)
    const tree = await run('git', ['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'main'])
    const names = tree.stdout.split(/\r?\n/).filter(Boolean)
    assert.ok(names.includes('manifest.json'))
    assert.ok(names.includes('settings/manifest.json'))
    assert.ok(names.includes('settings/profile/desktop/cordis.patch.yml'))
    assert.ok(names.includes('settings/secrets/credentials.dpapi'))
    assert.ok(names.every(name => !name.endsWith('.credentials.yaml')))
    const blob = await run('git', ['--git-dir', remote, 'show', 'main:settings/secrets/credentials.dpapi'], { timeoutMs: 30000, maxOutputBytes: 1024 * 1024 })
    assert.equal(blob.code, 0)
    assert.ok(!blob.stdout.includes('demo-plaintext-value'))
    const manifest = JSON.parse((await run('git', ['--git-dir', remote, 'show', 'main:settings/manifest.json'])).stdout)
    assert.equal(manifest.credentials.included, true)
    assert.equal(manifest.credentials.protection, 'Windows DPAPI CurrentUser')
    assert.ok(Array.isArray(manifest.files))
    assert.ok(manifest.files.some(file => file.path === 'secrets/README.md'))
    assert.ok(manifest.files.every(file => !file.path.includes('.credentials')))

    const second = await syncSettings(env.cfg, fakeGh(calls))
    assert.equal(second.ok, true, second.error)
    assert.equal(second.action, 'up-to-date')
    assert.equal(second.commit, first.commit)

    write(path.join(env.dshHome, 'dsh-windows-mcp.settings.json'), '{"enabled":false}\n')
    const third = await syncSettings(env.cfg, fakeGh(calls))
    assert.equal(third.ok, true, third.error)
    assert.equal(third.action, 'pushed')
    assert.notEqual(third.commit, first.commit)
    assert.ok(calls.every(call => call.repo === 'RezervDSH'))
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('backup refuses to push when a plaintext secret appears in settings', async () => {
  const env = makeWorkspace()
  try {
    const remote = await initBare(env.cfg, env.cfg.backupRepoSlug)
    write(path.join(env.dshHome, 'openrouter-providers.json'), JSON.stringify({ apiKey: 'ghp_' + 'C'.repeat(32) }))
    const result = await syncSettings(env.cfg, fakeGh())
    assert.equal(result.ok, false)
    assert.match(result.error, /открытые секреты/)
    assert.match(result.error, /openrouter-providers\.json/)
    const head = await run('git', ['--git-dir', remote, 'rev-parse', '--verify', 'main'])
    assert.notEqual(head.code, 0, 'no commit should have been pushed')
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('plugin apply registers both merged tools, prompt guidance and only session listeners', async () => {
  const env = makeWorkspace()
  try {
    const registered = { tools: [], sections: [], listeners: [], cleanups: [] }
    const fakeCtx = {
      tools: { register: tool => { registered.tools.push(tool); return () => {} } },
      systemPrompt: {
        getSectionOrder: () => 123,
        section: section => { registered.sections.push(section); return () => {} },
      },
      userQuestions: { ask: async () => ({ answers: [] }) },
      on: (name, handler, options) => { registered.listeners.push({ name, handler, options }); return () => {} },
      effect: fn => { const dispose = fn(); registered.cleanups.push(dispose) },
      agents: { list: () => [], get: () => undefined },
    }
    const cleanup = apply(fakeCtx, {
      home: env.home,
      dshHome: env.dshHome,
      safetyRoot: env.safetyRoot,
      workspaceRoot: env.workspaceRoot,
      profile: 'desktop',
      plugins: env.cfg.plugins,
      autoOffer: false,
      memoryVaultDir: path.join(env.root, 'memory-vault'),
      memoryKeyDir: path.join(env.root, 'memory-keys'),
    })
    assert.equal(registered.tools.length, 2)
    assert.deepEqual(registered.tools.map(tool => tool.name).sort(), [IMPROVEMENT_TOOL_NAME, TOOL_NAME].sort())
    const safetyTool = registered.tools.find(tool => tool.name === TOOL_NAME)
    const improvementTool = registered.tools.find(tool => tool.name === IMPROVEMENT_TOOL_NAME)
    assert.deepEqual(safetyTool.parameters.properties.action.enum, ['status', 'backup', 'memory-backup', 'restore-stage2'])
    assert.deepEqual(improvementTool.parameters.properties, {})
    assert.equal(registered.sections.length, 1)
    assert.match(registered.sections[0].text, /dsh_safety/)
    assert.match(registered.sections[0].text, /offer_session_improvement/)
    const names = registered.listeners.map(item => item.name)
    assert.ok(names.includes('agent/created'))
    assert.ok(names.includes('session/event'))
    assert.ok(names.includes('session/disposed'))
    assert.ok(!names.includes('plugin-manager/changed'))
    assert.ok(!names.includes('settings/document-updated'))
    assert.ok(!names.includes('app-boot/config-reload'))
    const sessionListener = registered.listeners.find(item => item.name === 'session/event')
    assert.equal(sessionListener.options.global, true)
    write(
      path.join(env.cfg.backupEntry),
      [
        "param([string]$Reason,[switch]$UserRequested,[string]$DshHome,[string]$ProfileName,[string]$SafetyRoot)",
        "$dir = Join-Path $SafetyRoot 'backups\\manual'",
        'New-Item -ItemType Directory -Path $dir -Force | Out-Null',
        "$zip = Join-Path $dir 'manual-tool-test.zip'",
        "[IO.File]::WriteAllText($zip, 'fake zip')",
        "Write-Output ('BACKUP_OK Manual ' + $zip + ' sha256=fake entries=1 bytes=8')",
        "Write-Output 'DSH_SAFETY_BACKUP_OK'",
        'exit 0',
      ].join('\r\n'),
    )
    const toolResult = await safetyTool.execute(
      { action: 'backup', mode: 'local', reason: 'tool binding test' },
      { agent: { id: 's1', session: { header: {} } }, signal: new AbortController().signal },
    )
    assert.equal(toolResult.ok, true, toolResult.message)
    assert.match(toolResult.message, /запущено/i)
    const expectedZip = path.join(env.safetyRoot, 'backups', 'manual', 'manual-tool-test.zip')
    for (let i = 0; i < 100 && !fs.existsSync(expectedZip); i++) await new Promise(resolve => setTimeout(resolve, 50))
    assert.ok(fs.existsSync(expectedZip), 'background local backup should produce its archive')
    await new Promise(resolve => setTimeout(resolve, 1200))
    // Regression: memory-backup must be dispatched as its own action, not swallowed by the status branch.
    const memoryToolResult = await safetyTool.execute(
      { action: 'memory-backup', mode: 'local', reason: 'memory action dispatch test' },
      { agent: { id: 's1', session: { header: {} } }, signal: new AbortController().signal },
    )
    assert.equal(memoryToolResult.ok, true, memoryToolResult.message)
    assert.match(memoryToolResult.message, /отдельный зашифрованный бэкап памяти и секретов/i)
    const vaultDir = path.join(env.root, 'memory-vault')
    for (let i = 0; i < 100; i++) {
      if (fs.existsSync(vaultDir) && fs.readdirSync(vaultDir).some(name => name.endsWith('.vault'))) break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    // Calling cleanup must be idempotent enough for plugin unload.
    cleanup()
    for (const fn of registered.cleanups) fn()
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})
