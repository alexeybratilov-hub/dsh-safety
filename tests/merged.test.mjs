import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadConfig, WORKSPACE_ROOT_DEFAULT, BACKUP_REPO_DEFAULT, toGitHubRepoSlug } from '../lib/config.mjs'
import { run, sha256FileSync } from '../lib/util.mjs'
import { loadState, saveState } from '../lib/fingerprint.mjs'
import {
  CREDENTIALS_KEY,
  captureAllBaseline,
  ensureArtifactBaseline,
  evaluateSessionScope,
  extractCandidatePaths,
  markScopeHandled,
  scopeSummary,
} from '../lib/scope.mjs'
import { createZip, crc32 } from '../lib/zip.mjs'
import { createZip as _createZip } from '../lib/zip.mjs'
import { runScopedSafetyAction, syncPluginScoped, syncSettingsScoped } from '../lib/scoped-backup.mjs'
import { syncSettings } from '../lib/sync.mjs'
import {
  ANSWER_GITHUB,
  ANSWER_LATER,
  ANSWER_LOCAL,
  ANSWER_NO,
  ANSWER_YES,
  FOLLOWUP_PROMPT,
  FOLLOWUP_SOURCE,
  IMPROVEMENT_QUESTION_ID,
  IMPROVEMENT_TOOL_NAME,
  QUESTION_ID,
  TOOL_NAME,
  apply,
  buildScopedOfferQuestion,
  decideAnswer,
  answerIsYes,
} from '../index.js'

const REAL_PLUGIN_DIR = path.resolve(import.meta.dirname, '..')

function tempDir(prefix = 'dsh-merged-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function makeEnv() {
  const root = tempDir()
  const home = path.join(root, 'home')
  const dshHome = path.join(home, '.dsh')
  const safetyRoot = path.join(home, 'Documents', 'DSH-Safety')
  const workspaceRoot = path.join(root, 'workspace')
  const remoteRoot = path.join(root, 'remotes')
  const profileDir = path.join(dshHome, 'profiles', 'desktop')
  write(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: {} }))
  write(path.join(profileDir, 'cordis.patch.yml'), '- id: demo\n  name: demo\n')
  write(path.join(dshHome, 'dsh-windows-mcp.settings.json'), '{"enabled":true,"keep":"old"}\n')
  write(path.join(dshHome, 'openrouter-providers.json'), '{"providers":[]}\n')
  write(path.join(dshHome, 'skills', 'demo', 'SKILL.md'), '# demo skill v1\n')
  write(path.join(dshHome, 'dsh-config-manager', 'sync', 'backup-schedule.json'), '{"enabled":false}\n')
  write(path.join(dshHome, '.credentials.yaml'), 'secret: demo-plaintext-value\n')
  write(path.join(workspaceRoot, 'dsh-grill-me', 'package.json'), JSON.stringify({ name: 'dsh-grill-me', version: '9.9.9' }))
  write(path.join(workspaceRoot, 'dsh-grill-me', 'index.js'), 'export const demo = 1\n')
  write(path.join(workspaceRoot, 'dsh-grill-me', 'README.md'), '# demo one\n')
  write(path.join(workspaceRoot, 'dsh-other', 'package.json'), JSON.stringify({ name: 'dsh-other', version: '1.0.0' }))
  write(path.join(workspaceRoot, 'dsh-other', 'index.js'), 'export const other = 1\n')
  const plugins = [
    { id: 'dsh-grill-me', dir: 'dsh-grill-me', repo: 'dsh-grill-me', mode: 'direct', description: 'demo' },
    { id: 'dsh-other', dir: 'dsh-other', repo: 'dsh-other', mode: 'direct', description: 'other' },
  ]
  const overrides = {
    home,
    dshHome,
    safetyRoot,
    workspaceRoot,
    profile: 'desktop',
    plugins,
    pluginDir: REAL_PLUGIN_DIR,
    githubOwner: 'testowner',
    gitRemoteBase: pathToFileURL(remoteRoot).href,
    debounceMs: 10,
    autoOffer: true,
    backupTimeoutMs: 30000,
    gitTimeoutMs: 60000,
  }
  const cfg = loadConfig(overrides)
  cfg._remoteRoot = remoteRoot
  return { root, home, dshHome, safetyRoot, workspaceRoot, remoteRoot, profileDir, cfg, overrides }
}

function fakeGh(env) {
  return {
    async ensureRepo({ repo, isPrivate }) {
      return {
        repo,
        created: false,
        visibilityChanged: false,
        data: { private: Boolean(isPrivate), html_url: 'https://github.com/testowner/' + repo },
      }
    },
  }
}

async function initBare(cfg, repo) {
  const full = path.join(cfg._remoteRoot, cfg.githubOwner, repo + '.git')
  fs.mkdirSync(path.dirname(full), { recursive: true })
  const r = await run('git', ['init', '--bare', full], { timeoutMs: 30000 })
  assert.equal(r.code, 0, r.stderr)
  return full
}

function assertCrc() {
  assert.equal(crc32(Buffer.from('hello')), 0x3610a686)
}

async function readZipSummary(zipPath) {
  const safe = zipPath.replace(/'/g, "''")
  const script = [
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    "$zip = [IO.Compression.ZipFile]::OpenRead('" + safe + "')",
    '$names = @($zip.Entries | ForEach-Object { $_.FullName })',
    "$entry = $zip.GetEntry('manifest.json')",
    '$reader = New-Object IO.StreamReader($entry.Open())',
    '$text = $reader.ReadToEnd()',
    '$reader.Dispose()',
    '$zip.Dispose()',
    '@{ names = $names; manifest = ($text | ConvertFrom-Json) } | ConvertTo-Json -Depth 6 -Compress',
  ].join('; ')
  const r = await run('powershell.exe', ['-NoProfile', '-Command', script], { timeoutMs: 60000 })
  assert.equal(r.code, 0, r.stderr || r.stdout)
  return JSON.parse(r.stdout)
}

test('defaults: merged plugin list has no old session-improvement bundle and workspace root is user-scoped', () => {
  const cfg = loadConfig({ home: tempDir(), dshHome: path.join(tempDir(), '.dsh'), safetyRoot: path.join(tempDir(), 'safety'), pluginDir: REAL_PLUGIN_DIR })
  const expectedRoot = path.join(os.homedir(), 'DSH', 'default-workspace')
  assert.equal(WORKSPACE_ROOT_DEFAULT, expectedRoot)
  assert.equal(cfg.workspaceRoot, expectedRoot)
  assert.equal(BACKUP_REPO_DEFAULT, 'РезервDSH')
  assert.equal(cfg.backupRepo, 'РезервDSH')
  assert.equal(cfg.backupRepoSlug, 'RezervDSH')
  assert.equal(toGitHubRepoSlug('РезервDSH'), 'RezervDSH')
  assert.ok(cfg.plugins.some(plugin => plugin.id === 'dsh-safety'))
  assert.ok(cfg.plugins.some(plugin => plugin.id === 'dsh-auto-translator'))
  assert.ok(!cfg.plugins.some(plugin => plugin.id === 'dsh-plugin-session-improvement'))
})

test('scoped card copy, answer parsing and question options stay isolated', () => {
  const scope = { artifacts: [{ title: 'dsh-grill-me', files: [{ rel: 'index.js' }] }], totalFiles: 1, isEmpty: false }
  const q1 = buildScopedOfferQuestion(scope, 'ретроспектива')
  const q2 = buildScopedOfferQuestion(scope)
  assert.equal(q1.id, QUESTION_ID)
  assert.equal(q1.question, 'Сделать бэкап изменений этой сессии?')
  assert.equal(q1.options[0].label, ANSWER_GITHUB + ' (Recommended)')
  assert.equal(q1.options[1].label, ANSWER_LOCAL)
  assert.equal(q1.options[2].label, ANSWER_LATER)
  assert.match(q1.detail, /dsh-grill-me/)
  assert.match(q1.detail, /ретроспектива/)
  q1.options[0].label = 'MUTATED'
  assert.equal(decideAnswer({ selected: [ANSWER_GITHUB] }).kind, 'github')
  assert.equal(decideAnswer({ selected: [ANSWER_GITHUB + ' (Recommended)'] }).kind, 'github')
  assert.equal(decideAnswer({ selected: [ANSWER_LOCAL] }).kind, 'local')
  assert.equal(decideAnswer({ selected: [ANSWER_LATER] }).kind, 'none')
  assert.equal(decideAnswer({ selected: [], custom: 'только локально, без GitHub' }).kind, 'local')
  assert.equal(decideAnswer({ selected: [], custom: 'не сейчас, позже' }).kind, 'none')
  assert.equal(decideAnswer({ selected: [], custom: 'сделай бэкап и потом проверь облако' }).kind, 'custom')
  assert.equal(q2.options[0].label, ANSWER_GITHUB + ' (Recommended)')
})

test('session scope contains only touched backup-worthy files; unrelated and unchanged changes stay out', () => {
  const env = makeEnv()
  try {
    const { cfg } = env
    ensureArtifactBaseline(cfg, { force: true })
    const aIndex = path.join(env.workspaceRoot, 'dsh-grill-me', 'index.js')
    const aReadme = path.join(env.workspaceRoot, 'dsh-grill-me', 'README.md')
    const aUnrelated = path.join(env.workspaceRoot, 'dsh-grill-me', 'unrelated.txt')
    const bIndex = path.join(env.workspaceRoot, 'dsh-other', 'index.js')
    const skill = path.join(env.dshHome, 'skills', 'demo', 'SKILL.md')
    const mcpSettings = path.join(env.dshHome, 'dsh-windows-mcp.settings.json')
    write(aIndex, 'export const demo = 2\n')
    write(aUnrelated, 'not touched by session\n')
    write(bIndex, 'export const other = 2\n')
    write(skill, '# demo skill v2\n')
    write(mcpSettings, '{"enabled":false,"keep":"other"}\n')

    const scope = evaluateSessionScope(cfg, [aIndex, skill, aReadme], loadState(cfg).artifactBaseline)
    assert.equal(scope.isEmpty, false)
    assert.deepEqual(scope.artifacts.map(a => a.key), ['plugin:dsh-grill-me', 'settings'])
    const pluginA = scope.artifacts.find(a => a.key === 'plugin:dsh-grill-me')
    assert.deepEqual(pluginA.files.map(f => f.rel), ['index.js'])
    const settings = scope.artifacts.find(a => a.key === 'settings')
    assert.deepEqual(settings.files.map(f => f.key), ['skills/demo/SKILL.md'])
    assert.match(scopeSummary(scope), /dsh-grill-me \(файлов: 1\)/)
    assert.match(scopeSummary(scope), /настройки DSH \(файлов: 1\)/)

    markScopeHandled(cfg, scope, 'none')
    assert.equal(evaluateSessionScope(cfg, [aIndex, skill], loadState(cfg).artifactBaseline).isEmpty, true)
    const scopeB = evaluateSessionScope(cfg, [bIndex], loadState(cfg).artifactBaseline)
    assert.deepEqual(scopeB.artifacts.map(a => a.key), ['plugin:dsh-other'])
    const scopeMcp = evaluateSessionScope(cfg, [mcpSettings], loadState(cfg).artifactBaseline)
    assert.deepEqual(scopeMcp.artifacts[0].files.map(f => f.rel), ['dsh-home/dsh-windows-mcp.settings.json'])

    fs.rmSync(aReadme, { force: true })
    const scopeDeleted = evaluateSessionScope(cfg, [aReadme], loadState(cfg).artifactBaseline)
    assert.equal(scopeDeleted.artifacts[0].files[0].change, 'deleted')
    assert.equal(scopeDeleted.artifacts[0].files[0].currentSha, null)
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('candidate path extraction understands file tools, apply_patch and command hints', () => {
  const env = makeEnv()
  try {
    const { cfg } = env
    const index = path.join(env.workspaceRoot, 'dsh-grill-me', 'index.js')
    const skill = path.join(env.dshHome, 'skills', 'demo', 'SKILL.md')
    const direct = extractCandidatePaths('write', JSON.stringify({ file_path: index }), env.workspaceRoot, cfg)
    assert.ok(direct.some(p => p.toLowerCase() === index.toLowerCase()))
    const edit = extractCandidatePaths('edit', { file_path: skill }, env.workspaceRoot, cfg)
    assert.ok(edit.some(p => p.toLowerCase() === skill.toLowerCase()))
    const patch = extractCandidatePaths('apply_patch', { input: '*** Begin Patch\n*** Update File: ' + index + '\n@@\n-a\n+b\n*** End Patch' }, env.workspaceRoot, cfg)
    assert.ok(patch.some(p => p.toLowerCase() === index.toLowerCase()))
    const command = extractCandidatePaths('pwsh', { command: "Set-Content -LiteralPath '" + index + "' 'x'; Get-Content dsh-grill-me/README.md" }, env.workspaceRoot, cfg)
    assert.ok(command.some(p => p.toLowerCase() === index.toLowerCase()))
    assert.ok(command.some(p => p.toLowerCase() === path.join(env.workspaceRoot, 'dsh-grill-me', 'README.md').toLowerCase()))
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('ZIP writer creates valid archives and scoped local backup contains only session files', async () => {
  assertCrc()
  const env = makeEnv()
  try {
    const { cfg } = env
    ensureArtifactBaseline(cfg, { force: true })
    const aIndex = path.join(env.workspaceRoot, 'dsh-grill-me', 'index.js')
    const bIndex = path.join(env.workspaceRoot, 'dsh-other', 'index.js')
    const skill = path.join(env.dshHome, 'skills', 'demo', 'SKILL.md')
    write(aIndex, 'export const demo = 3\n')
    write(bIndex, 'export const other = 3\n')
    write(skill, '# demo skill v3\n')
    const scope = evaluateSessionScope(cfg, [aIndex, skill], loadState(cfg).artifactBaseline)
    assert.equal(scope.totalFiles, 2)
    const report = await runScopedSafetyAction('local', cfg, scope, { reason: 'scoped test' })
    assert.equal(report.ok, true, JSON.stringify(report.errors))
    assert.equal(report.backup.ok, true)
    assert.ok(fs.existsSync(report.backup.zipPath))
    assert.match(report.backup.zipPath, /backups[\\/]scoped[\\/]scoped-.*\.zip$/)
    const parsed = await readZipSummary(report.backup.zipPath)
    assert.ok(parsed.names.includes('manifest.json'))
    assert.ok(parsed.names.includes('README.md'))
    assert.ok(parsed.names.includes('payload/workspace/dsh-grill-me/index.js'))
    assert.ok(parsed.names.includes('payload/settings/skills/demo/SKILL.md'))
    assert.ok(!parsed.names.some(name => name.includes('dsh-other')))
    assert.ok(!parsed.names.some(name => name.includes('openrouter-providers.json')))
    assert.equal(parsed.manifest.partial, true)
    assert.equal(parsed.manifest.entries.length, 2)
    assert.ok(parsed.manifest.entries.every(entry => entry.sha256 && entry.sha256.length === 64))
    const state = loadState(cfg)
    assert.equal(state.lastScopedOk, true)
    assert.equal(state.lastScopedMode, 'local')
    assert.ok(fs.existsSync(state.lastScopedBackupPath))
    assert.equal(evaluateSessionScope(cfg, [aIndex, skill], state.artifactBaseline).isEmpty, true)
    assert.equal(evaluateSessionScope(cfg, [bIndex], state.artifactBaseline).artifacts.length, 1)
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('scoped plugin Git backup writes only selected session files under plugins/<id> in РезервDSH and leaves source checkout untouched', async () => {
  const env = makeEnv()
  try {
    const { cfg } = env
    const plugin = cfg.plugins[0]
    const bare = await initBare(cfg, cfg.backupRepoSlug)
    const aDir = path.join(env.workspaceRoot, 'dsh-grill-me')
    const initialFiles = ['package.json', 'index.js', 'README.md'].map(rel => ({ rel, currentSha: sha256FileSync(path.join(aDir, rel)) }))
    const first = await syncPluginScoped(cfg, fakeGh(env), plugin, initialFiles)
    assert.equal(first.ok, true, first.error)
    assert.equal(first.action, 'pushed')
    assert.equal(first.repo, 'RezervDSH')
    write(path.join(aDir, 'index.js'), 'export const demo = 4\n')
    write(path.join(aDir, 'README.md'), '# unrelated change must stay out\n')
    const scoped = await syncPluginScoped(cfg, fakeGh(env), plugin, [{ rel: 'index.js', currentSha: sha256FileSync(path.join(aDir, 'index.js')) }])
    assert.equal(scoped.ok, true, scoped.error)
    assert.equal(scoped.action, 'pushed')
    assert.deepEqual(scoped.paths, ['plugins/dsh-grill-me/index.js'])
    const remoteIndex = await run('git', ['--git-dir', bare, 'show', 'main:plugins/dsh-grill-me/index.js'], { timeoutMs: 30000 })
    assert.equal(remoteIndex.stdout.trim(), 'export const demo = 4')
    const remoteReadme = await run('git', ['--git-dir', bare, 'show', 'main:plugins/dsh-grill-me/README.md'], { timeoutMs: 30000 })
    assert.equal(remoteReadme.stdout.trim(), '# demo one')
    const manifest = JSON.parse((await run('git', ['--git-dir', bare, 'show', 'main:manifest.json'], { timeoutMs: 30000 })).stdout)
    const section = manifest.plugins.find(item => item.id === 'dsh-grill-me')
    assert.equal(section.files.find(file => file.path === 'plugins/dsh-grill-me/index.js').sha256, sha256FileSync(path.join(aDir, 'index.js')))
    assert.equal(fs.existsSync(path.join(aDir, '.git')), false, 'backup must not initialize a git repo inside the source plugin')
    assert.equal(fs.readFileSync(path.join(aDir, 'README.md'), 'utf8').trim(), '# unrelated change must stay out')
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('scoped settings backup updates only selected settings under settings/ and keeps valid manifest/encrypted credentials', async () => {
  const env = makeEnv()
  try {
    const { cfg } = env
    const bare = await initBare(cfg, cfg.backupRepoSlug)
    const gh = fakeGh(env)
    const initial = await syncSettings(cfg, gh)
    assert.equal(initial.ok, true, initial.error)
    assert.equal(initial.repo, 'RezervDSH')
    const mcp = path.join(env.dshHome, 'dsh-windows-mcp.settings.json')
    const skill = path.join(env.dshHome, 'skills', 'demo', 'SKILL.md')
    write(mcp, '{"enabled":false,"keep":"scoped"}\n')
    write(skill, '# unrelated settings change\n')
    const scoped = await syncSettingsScoped(cfg, gh, [{
      key: 'dsh-home/dsh-windows-mcp.settings.json',
      target: 'dsh-home/dsh-windows-mcp.settings.json',
      absPath: mcp,
      currentSha: sha256FileSync(mcp),
    }])
    assert.equal(scoped.ok, true, scoped.error)
    assert.equal(scoped.action, 'pushed')
    assert.equal(scoped.repo, 'RezervDSH')
    assert.ok(scoped.paths.includes('settings/dsh-home/dsh-windows-mcp.settings.json'))
    assert.ok(scoped.paths.includes('manifest.json'))
    const remoteMcp = await run('git', ['--git-dir', bare, 'show', 'main:settings/dsh-home/dsh-windows-mcp.settings.json'], { timeoutMs: 30000 })
    assert.match(remoteMcp.stdout, /scoped/)
    const remoteSkill = await run('git', ['--git-dir', bare, 'show', 'main:settings/skills/demo/SKILL.md'], { timeoutMs: 30000 })
    assert.equal(remoteSkill.stdout.trim(), '# demo skill v1')
    const manifest = JSON.parse((await run('git', ['--git-dir', bare, 'show', 'main:settings/manifest.json'], { timeoutMs: 30000 })).stdout)
    assert.equal(manifest.credentials.included, true)
    assert.ok(manifest.files.some(item => item.path === 'dsh-home/dsh-windows-mcp.settings.json'))
    const names = (await run('git', ['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'main'], { timeoutMs: 30000 })).stdout
    assert.match(names, /settings\/secrets\/credentials\.dpapi/)
    assert.doesNotMatch(names, /\.credentials\.yaml/)
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})

test('automatic improvement and scoped backup offers run at turn end without blocking tool calls', async () => {
  const env = makeEnv()
  try {
    const { cfg, overrides } = env
    const asks = []
    const followups = []
    const observers = new Map()
    const tools = []
    const sections = []
    let turnStopping = null
    const agent = {
      id: 'session-1',
      session: { id: 'session-1', cwd: env.workspaceRoot, header: { delegationDepth: 0, origin: 'user' } },
      ctx: {
        on(event, fn) { assert.equal(event, 'agent/turn-stopping'); turnStopping = fn; return () => {} },
      },
      followup(message) { followups.push(message) },
    }
    const ctx = {
      logger: { warn() {} },
      tools: { register(tool) { tools.push(tool); return () => {} } },
      systemPrompt: { getSectionOrder() { return 2900 }, section(section) { sections.push(section); return () => {} } },
      userQuestions: {
        async ask(request) {
          asks.push(request)
          const q = request.questions[0]
          if (q.id === IMPROVEMENT_QUESTION_ID) return { answers: [{ id: q.id, selected: [ANSWER_YES] }] }
          if (q.id === QUESTION_ID) return { answers: [{ id: q.id, selected: [ANSWER_LOCAL] }] }
          return { answers: [] }
        },
      },
      on(event, fn, options) {
        if (!observers.has(event)) observers.set(event, [])
        observers.get(event).push(fn)
        return () => {}
      },
      effect(fn) { this.cleanup = fn() },
      agents: { list: () => [agent], get: id => (id === agent.id ? agent : undefined) },
    }
    apply(ctx, overrides)
    assert.deepEqual(tools.map(t => t.name).sort(), [IMPROVEMENT_TOOL_NAME, TOOL_NAME].sort())
    assert.equal(sections.length, 1)
    const improvement = tools.find(t => t.name === IMPROVEMENT_TOOL_NAME)
    const safety = tools.find(t => t.name === TOOL_NAME)
    const emit = (session, event) => {
      for (const fn of observers.get('session/event') || []) fn(session, event)
    }
    const flush = () => new Promise(resolve => setTimeout(resolve, 0))
    const statePath = cfg.stateFile
    for (let i = 0; i < 100; i++) {
      try { if (JSON.parse(fs.readFileSync(statePath, 'utf8')).artifactBaseline) break } catch {}
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const aIndex = path.join(env.workspaceRoot, 'dsh-grill-me', 'index.js')
    const bIndex = path.join(env.workspaceRoot, 'dsh-other', 'index.js')
    write(aIndex, 'export const demo = 5\n')
    write(bIndex, 'export const other = 5\n')

    // A normal completed task with a file change: no manual offer_session_improvement call.
    emit(agent.session, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'turn-1' }, content: [{ type: 'text', text: 'Сделай задачу с изменениями' }] } })
    emit(agent.session, { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: aIndex, content: 'x' }) } })
    await turnStopping({ agent })
    for (let i = 0; i < 150 && followups.length < 1; i++) await flush()
    assert.equal(asks.length, 1, 'turn-stopping shows the improvement card by itself')
    assert.equal(asks[0].questions[0].id, IMPROVEMENT_QUESTION_ID)
    assert.equal(followups.length, 1)
    assert.equal(followups[0].source.kind, FOLLOWUP_SOURCE)
    assert.equal(followups[0].content[0].text, FOLLOWUP_PROMPT)
    assert.match(FOLLOWUP_PROMPT, /scoped-бэкапа/)

    // The manual tool is a non-blocking fallback and is skipped while improving.
    const during = await improvement.execute({}, { agent, signal: new AbortController().signal })
    assert.equal(during.result, 'skipped')
    await turnStopping({ agent })
    await flush()
    assert.equal(asks.length, 1, 'no scoped card before the retrospective turn starts')

    // The retrospective follow-up runs and finishes; its turn-stopping starts the scoped backup card automatically.
    emit(agent.session, { type: 'user/message', data: { source: { kind: FOLLOWUP_SOURCE } } })
    emit(agent.session, { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: aIndex, content: 'x' }) } })
    await turnStopping({ agent })
    for (let i = 0; i < 150 && asks.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(asks.length, 2, 'one scoped backup card appears after the retrospective turn')
    const scopedQuestion = asks[1].questions[0]
    assert.equal(scopedQuestion.id, QUESTION_ID)
    assert.match(scopedQuestion.detail, /dsh-grill-me/)
    assert.doesNotMatch(scopedQuestion.detail, /dsh-other/)
    let state
    for (let i = 0; i < 200; i++) {
      state = loadState(cfg)
      if (state.lastScopedOk && state.lastScopedBackupPath && fs.existsSync(state.lastScopedBackupPath) && followups.length >= 2) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(state.lastScopedOk, true)
    assert.ok(state.lastScopedBackupPath && fs.existsSync(state.lastScopedBackupPath))
    const parsed = await readZipSummary(state.lastScopedBackupPath)
    assert.ok(parsed.names.includes('payload/workspace/dsh-grill-me/index.js'))
    assert.ok(!parsed.names.some(name => name.includes('dsh-other')))
    assert.ok(followups.length >= 2)
    assert.equal(followups[1].source.kind, 'dsh-safety')
    assert.match(followups[1].content[0].text, /scoped/i)
    const status = await safety.execute({ action: 'status' }, { agent, signal: new AbortController().signal })
    assert.match(status.message, /Scoped|scoped|сессионный/i)

    // A task without changes gets no automatic card.
    const quietSession = { id: 'session-quiet', cwd: env.workspaceRoot, header: { delegationDepth: 0, origin: 'user' } }
    const quietAgent = { id: 'session-quiet', session: quietSession, followup() {} }
    emit(quietSession, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'turn-quiet' }, content: [{ type: 'text', text: 'Просто ответь на вопрос' }] } })
    await turnStopping({ agent: quietAgent })
    await flush()
    assert.equal(asks.length, 2, 'read-only/answer-only turns do not trigger an improvement card')

    // Merely mentioning a plugin file inside a read-only run_code script is not a change.
    const readSession = { id: 'session-readonly-code', cwd: env.workspaceRoot, header: { delegationDepth: 0, origin: 'user' } }
    const readFollowups = []
    const readAgent = { id: 'session-readonly-code', session: readSession, followup(message) { readFollowups.push(message) } }
    for (const fn of observers.get('agent/created') || []) fn({ agent: readAgent })
    emit(readSession, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'turn-readonly-code' }, content: [{ type: 'text', text: 'Прочитай плагин и объясни' }] } })
    emit(readSession, { type: 'tool/call', data: { name: 'run_code', arguments: JSON.stringify({ description: 'Read plugin source', code: "await tools.read({ file_path: 'C:/work/dsh-grill-me/index.js' })" }) } })
    await turnStopping({ agent: readAgent })
    await flush()
    assert.equal(asks.length, 2, 'read-only run_code mentioning plugin paths does not trigger an improvement card')
    assert.equal(readFollowups.length, 0)

    // If workspace/changes arrives after turn-stopping, the session event itself still triggers the auto offer.
    const wsSession = { id: 'session-workspace-event', cwd: env.workspaceRoot, header: { delegationDepth: 0, origin: 'user' } }
    const wsFollowups = []
    const wsAgent = { id: 'session-workspace-event', session: wsSession, followup(message) { wsFollowups.push(message) } }
    for (const fn of observers.get('agent/created') || []) fn({ agent: wsAgent })
    emit(wsSession, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'turn-ws' }, content: [{ type: 'text', text: 'Измени файл' }] } })
    emit(wsSession, { type: 'workspace/changes', data: { turn: 1 } })
    for (let i = 0; i < 150 && wsFollowups.length < 1; i++) await flush()
    assert.equal(asks.length, 3, 'workspace/changes with a changed task shows the improvement card on its own')
    assert.equal(asks[2].questions[0].id, IMPROVEMENT_QUESTION_ID)
    assert.equal(wsFollowups.length, 1)
    assert.equal(wsFollowups[0].source.kind, FOLLOWUP_SOURCE)

    // Manual fallback returns pending immediately; a new direct user message aborts that card.
    let manualRequest = null
    ctx.userQuestions.ask = (request) => {
      manualRequest = request
      return new Promise((_resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted')
          error.code = 'ASK_ABORTED'
          reject(error)
        }, { once: true })
      })
    }
    const session2 = { id: 'session-2', cwd: env.workspaceRoot, header: { delegationDepth: 0, origin: 'user' } }
    const followups2 = []
    const agent2 = { id: 'session-2', session: session2, followup(message) { followups2.push(message) } }
    const pending = await improvement.execute({}, { agent: agent2, signal: new AbortController().signal })
    assert.equal(pending.result, 'pending')
    assert.ok(manualRequest)
    assert.equal(manualRequest.questions[0].id, IMPROVEMENT_QUESTION_ID)
    assert.equal(manualRequest.signal.aborted, false)
    assert.equal(followups2.length, 0, 'tool returns before the user answers')
    emit(session2, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'turn-2' }, content: [{ type: 'text', text: 'Новая задача' }] } })
    await flush()
    assert.equal(manualRequest.signal.aborted, true, 'a new direct user message cancels the stale improvement card')
    assert.equal(followups2.length, 0)
    if (typeof ctx.cleanup === 'function') ctx.cleanup()
  } finally {
    fs.rmSync(env.root, { recursive: true, force: true })
  }
})
