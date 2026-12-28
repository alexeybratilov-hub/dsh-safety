import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../lib/config.mjs'
import {
  createMemoryVaultBackup,
  decryptMemoryVaultToDirectory,
  applyPreparedMemoryVault,
  loadMemoryVaultKey,
  parseDecryptedMemoryVault,
  memoryVaultPaths,
  memoryVaultBackupReport,
  memoryVaultStatusReport,
} from '../lib/memory-vault.mjs'
import { prepareStage2Restore, stage1MarkerPath } from '../lib/stage2.mjs'

const PLUGIN_DIR = path.resolve(import.meta.dirname, '..')

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-memory-vault-test-'))
  const home = path.join(root, 'home')
  const dshHome = path.join(home, '.dsh')
  const workspaceRoot = path.join(root, 'workspace')
  const safetyRoot = path.join(root, 'safety')
  const vaultDir = path.join(root, 'vault')
  const keyDir = path.join(root, 'keys')
  write(path.join(home, '.mnemon', 'runtime', 'MEMORY.md'), 'memory one\n')
  write(path.join(home, '.mnemon', 'runtime', 'USER.md'), 'user one\n')
  write(path.join(home, '.mnemon', 'documents', 'active', 'doc.md'), '# memory retro\n')
  write(path.join(home, '.mnemon', 'data', 'default', 'mnemon.db'), 'not-a-real-sqlite-db\n')
  write(path.join(home, '.mnemon', 'state', 'sync', 'state.json'), '{"ok":true}\n')
  write(path.join(workspaceRoot, 'valera-reasoning-bank', 'bank.json'), '{"strategies":[{"id":"r1"}]}\n')
  write(path.join(workspaceRoot, 'valera-reasoning-bank', 'bank.md'), '# bank\n')
  write(path.join(dshHome, 'voice-assistant-memory', 'messages.jsonl'), '{"role":"user","text":"hello"}\n')
  write(path.join(dshHome, 'dsh-pet', 'memory.json'), '{"messages":[]}\n')
  write(path.join(dshHome, 'dsh-pet', 'memory.json.bak-valera-1.6.2'), '{"old":true}\n')
  write(path.join(dshHome, 'dsh-pet', 'logs.txt'), 'not memory\n')
  write(path.join(dshHome, 'profiles', 'desktop', '.dsh-memory', 'scope.json'), '{"scope":1}\n')
  write(path.join(dshHome, '.credentials.yaml'), 'OPENCODE_API_KEY: super-secret-value-123456\n')
  write(path.join(dshHome, 'dsh-config-manager', 'vault', '.credentials.yaml'), 'vault-secret-value\n')
  write(path.join(dshHome, 'remote-web-ui-registry', 'desktop.json'), '{"id":"x","secret":"top-secret-value"}\n')
  write(path.join(dshHome, 'remote-web-ui-relay-bridge.json'), '{"state":"connected","secret":"relay-secret"}\n')
  write(path.join(dshHome, 'dsh-pet', 'main-config.jsonc'), '{"memory":{"provider":"native"}}\n')
  const cfg = loadConfig({
    home, dshHome, workspaceRoot, safetyRoot, pluginDir: PLUGIN_DIR,
    memoryVaultDir: vaultDir, memoryKeyDir: keyDir,
    mirrorsDir: path.join(root, 'mirrors'),
  })
  return { root, home, dshHome, workspaceRoot, safetyRoot, vaultDir, keyDir, cfg }
}

test('memory vault: локальный зашифрованный снимок всей памяти и секретов + восстановление с pre-restore', async () => {
  const env = makeEnv()
  try {
    const result = await createMemoryVaultBackup(env.cfg, { mode: 'local', reason: 'unit local' })
    assert.equal(result.ok, true, JSON.stringify(result.errors))
    assert.equal(result.local.ok, true)
    assert.equal(result.github, null, 'local-режим не трогает GitHub')
    assert.ok(fs.existsSync(result.local.path))
    const cipher = fs.readFileSync(result.local.path)
    assert.equal(cipher.subarray(0, 8).toString(), 'DSHMVLT1')
    assert.equal(cipher.includes(Buffer.from('super-secret-value-123456')), false, 'открытые секреты не попадают в vault')
    assert.equal(cipher.includes(Buffer.from('memory one')), false, 'открытая память не попадает в vault')
    assert.equal(result.archive.entries, 16)
    assert.deepEqual(result.archive.groups, ['dsh-memory', 'mnemon', 'reasoning-bank', 'secrets', 'valera-legacy-pet', 'valera-legacy-voice'])
    const p = memoryVaultPaths(env.cfg)
    assert.ok(fs.existsSync(p.keyFile), 'recovery key лежит на D:-каталоге (в тесте — temp)')
    assert.ok(fs.existsSync(p.keyDpapi), 'DPAPI-копия ключа создана')
    const keyInfo = await loadMemoryVaultKey(env.cfg)
    assert.equal(keyInfo.source, 'dpapi')
    const report = memoryVaultBackupReport(result)
    assert.match(report, /зашифрованный снимок памяти и секретов готов/)
    assert.doesNotMatch(report, new RegExp(keyInfo.key))
    assert.doesNotMatch(report, /super-secret/)
    assert.match(memoryVaultStatusReport(env.cfg), /Память и секреты/)

    const archive = result.local.path
    const key = keyInfo.key
    // Wrong recovery key and tampered ciphertext must fail authentication.
    const wrong = 'A'.repeat(43)
    assert.throws(() => parseDecryptedMemoryVault(cipher, wrong), /не удалось расшифровать/)
    const tampered = Buffer.from(cipher); tampered[tampered.length - 1] ^= 0xff
    assert.throws(() => parseDecryptedMemoryVault(tampered, key), /не удалось расшифровать/)

    // Restore into a fresh home/workspace, with old memory that must be preserved by pre-restore copy.
    const home2 = path.join(env.root, 'home2')
    const ws2 = path.join(env.root, 'workspace2')
    write(path.join(home2, '.mnemon', 'old.txt'), 'old memory\n')
    const prepared = path.join(env.root, 'prepared')
    const parsed = await decryptMemoryVaultToDirectory(archive, key, prepared)
    assert.equal(parsed.files.length, 16)
    const pre = path.join(env.root, 'pre-restore')
    const applied = applyPreparedMemoryVault(prepared, { home: home2, workspaceRoot: ws2, preRestoreRoot: pre })
    assert.equal(applied.files, 16)
    assert.equal(fs.readFileSync(path.join(home2, '.mnemon', 'runtime', 'MEMORY.md'), 'utf8'), 'memory one\n')
    assert.equal(fs.readFileSync(path.join(home2, '.dsh', '.credentials.yaml'), 'utf8'), 'OPENCODE_API_KEY: super-secret-value-123456\n')
    assert.equal(fs.readFileSync(path.join(ws2, 'valera-reasoning-bank', 'bank.json'), 'utf8'), '{"strategies":[{"id":"r1"}]}\n')
    assert.equal(fs.readFileSync(path.join(home2, '.dsh', 'profiles', 'desktop', '.dsh-memory', 'scope.json'), 'utf8'), '{"scope":1}\n')
    assert.equal(fs.existsSync(path.join(home2, '.mnemon', 'old.txt')), false, 'replace-root заменяет прежний .mnemon')
    assert.equal(fs.existsSync(path.join(pre, 'home', '.mnemon', 'old.txt')), true, 'прежний .mnemon сохранён в pre-restore')
    assert.equal(fs.existsSync(path.join(home2, '.dsh', 'dsh-pet', 'logs.txt')), false, 'логи не входят в vault')
  } finally { fs.rmSync(env.root, { recursive: true, force: true }) }
})

test('memory vault: этап 2 запрещён без маркера этапа 1', async () => {
  const env = makeEnv()
  try {
    await assert.rejects(() => prepareStage2Restore(env.cfg, {}), /только на машине после bootstrap этапа 1/)
    fs.mkdirSync(path.dirname(stage1MarkerPath(env.cfg)), { recursive: true })
    fs.writeFileSync(stage1MarkerPath(env.cfg), JSON.stringify({ kind: 'dsh-stage1-restored', repoPath: 'C:/missing-repo' }))
    await assert.rejects(() => prepareStage2Restore(env.cfg, {}), /не найден постоянный полный резерв RezervDSH/)
  } finally { fs.rmSync(env.root, { recursive: true, force: true }) }
})

test('stage2: готовит staging и plan, запускает отсоединённый помощник и запрещает повторный запуск', async () => {
  const env = makeEnv()
  try {
    const repo = path.join(env.root, 'mirror-rezerv')
    write(path.join(repo, 'manifest.json'), '{"kind":"dsh-single-repo-backup"}\n')
    write(path.join(repo, 'plugins', 'dsh-safety', 'bootstrap', 'Restore-DSH.ps1'), '# full restore\n')
    write(path.join(env.workspaceRoot, 'dsh-safety', 'scripts', 'memory-vault.mjs'), '// cli\n')
    const markerPath = stage1MarkerPath(env.cfg)
    write(markerPath, JSON.stringify({ kind: 'dsh-stage1-restored', repoPath: repo, profile: 'desktop' }))
    const calls = []
    const fakeSpawn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() { calls.at(-1).unref = true } } }
    const fakeFetch = async (_cfg, { destination }) => {
      write(path.join(destination, 'home', '.dsh', '.credentials.yaml'), 'restored secret\n')
      write(path.join(destination, '__manifest__.json'), JSON.stringify({
        schemaVersion: 1, kind: 'dsh-memory-vault',
        files: [{ path: 'home/.dsh/.credentials.yaml', group: 'secrets' }],
      }))
      return { manifest: { files: [{ path: 'home/.dsh/.credentials.yaml' }] }, sourceRepo: 'RezervDSH-Memory' }
    }
    const result = await prepareStage2Restore(env.cfg, { spawnImpl: fakeSpawn, fetchVault: fakeFetch })
    assert.equal(result.ok, true)
    assert.equal(result.repoPath, path.resolve(repo))
    assert.equal(result.memoryFiles, 1)
    assert.ok(fs.existsSync(result.planPath))
    const plan = JSON.parse(fs.readFileSync(result.planPath, 'utf8'))
    assert.equal(plan.kind, 'dsh-stage2-restore-plan')
    assert.equal(plan.repoPath, path.resolve(repo))
    assert.equal(plan.memoryDir, result.memoryDir)
    assert.equal(plan.restoreScript, path.join(repo, 'plugins', 'dsh-safety', 'bootstrap', 'Restore-DSH.ps1'))
    assert.ok(fs.existsSync(path.join(result.stagingDir, 'Apply-Stage2.ps1')), 'помощник скопирован в staging до перезаписи плагина')
    assert.ok(fs.existsSync(path.join(result.memoryDir, '__manifest__.json')))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].opts.detached, true)
    assert.equal(calls[0].opts.windowsHide, true)
    assert.equal(calls[0].unref, true)
    assert.ok(calls[0].args.includes('-File') && calls[0].args.includes(plan.stagingDir + path.sep + 'Apply-Stage2.ps1'))
    const updated = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
    assert.ok(updated.stage2PreparedAt)
    assert.equal(updated.stage2Plan, result.planPath)
    // A second call must neither spawn another helper nor re-prepare staging.
    await assert.rejects(() => prepareStage2Restore(env.cfg, { spawnImpl: fakeSpawn, fetchVault: fakeFetch }), /уже подготовлен/)
    assert.equal(calls.length, 1)
  } finally { fs.rmSync(env.root, { recursive: true, force: true }) }
})
