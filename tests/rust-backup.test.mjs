import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { loadConfig, makeMirrorFilter } from '../lib/config.mjs'
import { runLocalBackup } from '../lib/engine.mjs'
import { runRustExtract, runRustVerify, rustCorePath } from '../lib/rust-backup.mjs'

const REPO_DIR = path.resolve(import.meta.dirname, '..')
const PS_WRAPPER = path.join(os.homedir(), 'Documents', 'DSH-Safety', 'bin', 'Invoke-DshSafetyBackup.ps1')

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function makeFixture({ deep = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-safety-rust-'))
  const home = path.join(root, 'home')
  const dshHome = path.join(home, '.dsh')
  const profileDir = path.join(dshHome, 'profiles', 'desktop')
  const workspaceRoot = path.join(home, 'workspace')
  const linkedTarget = path.join(root, 'linked-plugin')
  write(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', dependencies: { 'dsh-demo': 'link:x' } }))
  write(path.join(profileDir, 'cordis.patch.yml'), '- id: demo\n  name: demo\n')
  write(path.join(profileDir, 'notes', 'файл.txt'), 'Привет, DSH!\n')
  write(path.join(profileDir, 'data', 'repeat.bin'), Buffer.alloc(4096, 7))
  write(path.join(dshHome, 'dsh-config-manager', 'sync', 'backup-schedule.json'), '{"enabled":false}\n')
  write(path.join(dshHome, '.credentials.yaml'), 'secret: demo-plaintext-value\n')
  write(path.join(workspaceRoot, 'dsh-demo', 'package.json'), '{"name":"dsh-demo"}\n')
  write(path.join(linkedTarget, 'package.json'), '{"name":"linked"}\n')
  write(path.join(linkedTarget, 'index.js'), 'export const linked = true\n')
  const link = path.join(profileDir, 'node_modules', 'dsh-demo')
  fs.mkdirSync(path.dirname(link), { recursive: true })
  execFileSync('cmd.exe', ['/c', 'mklink', '/J', link, linkedTarget], { windowsHide: true })
  let deepRel = ''
  if (deep) {
    deepRel = ['long-' + 'a'.repeat(42), 'long-' + 'b'.repeat(42), 'long-' + 'c'.repeat(42), 'long-' + 'd'.repeat(42), 'long-' + 'e'.repeat(42), 'long-' + 'f'.repeat(42), 'final.txt'].join(path.sep)
    write(path.join(profileDir, deepRel), 'deep-path-ok\n')
  }
  return {
    root, home, dshHome, profileDir, workspaceRoot, linkedTarget, link, deepRel,
    cleanup() {
      try { fs.rmdirSync(link) } catch {}
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

function configFor(fx, safetyRoot, extra = {}) {
  return loadConfig({
    home: fx.home,
    dshHome: fx.dshHome,
    safetyRoot,
    workspaceRoot: fx.workspaceRoot,
    pluginDir: REPO_DIR,
    profile: 'desktop',
    githubOwner: 'testowner',
    plugins: [],
    backupEngine: 'rust',
    backupTimeoutMs: 120000,
    ...extra,
  })
}

function shaFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function treeFiles(dir, rel = '') {
  const out = {}
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const childRel = rel ? path.join(rel, entry.name) : entry.name
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) Object.assign(out, treeFiles(full, childRel))
    else out[childRel.split(path.sep).join('/')] = shaFile(full)
  }
  return out
}

test('Rust core binary is built and available', () => {
  const cfg = loadConfig({ pluginDir: REPO_DIR })
  assert.ok(fs.existsSync(rustCorePath(cfg)), 'dsh-safety-core.exe must be built into bin/ or target/release')
})

test('Rust backup: манифест, пофайловые SHA-256, DPAPI-адаптер, verify и extract', async () => {
  const fx = makeFixture()
  try {
    const safety = path.join(fx.root, 'rust-safety')
    const cfg = configFor(fx, safety)
    const res = await runLocalBackup(cfg, { reason: 'rust test backup' })
    assert.equal(res.ok, true, res.error)
    assert.ok(fs.existsSync(res.zipPath))
    const summary = JSON.parse(fs.readFileSync(res.zipPath.replace(/\.zip$/, '.summary.json'), 'utf8'))
    assert.equal(summary.status, 'success')
    assert.equal(summary.credentialsIncluded, true)
    assert.equal(summary.configManagerSyncIncluded, true)
    assert.equal(summary.links, 1)
    assert.equal(summary.entries, summary.filesBeforeManifest + 1)
    assert.match(summary.zipSha256, /^[0-9A-F]{64}$/)

    const verified = await runRustVerify(cfg, res.zipPath)
    assert.equal(verified.ok, true, JSON.stringify(verified.report || verified.error))
    assert.equal(verified.report.has_file_hashes, true)
    assert.equal(verified.report.files, summary.entries)
    assert.equal(verified.report.hashes_verified, summary.entries - 1)
    assert.deepEqual(verified.report.errors, [])

    const dest = path.join(fx.root, 'extracted-rust')
    const extracted = await runRustExtract(cfg, res.zipPath, dest)
    assert.equal(extracted.ok, true, extracted.error)
    assert.equal(fs.readFileSync(path.join(dest, 'profiles', 'desktop', 'notes', 'файл.txt'), 'utf8'), 'Привет, DSH!\n')
    assert.equal(fs.readFileSync(path.join(dest, 'dsh-config-manager', 'sync', 'backup-schedule.json'), 'utf8'), '{"enabled":false}\n')
    assert.equal(fs.existsSync(path.join(dest, '.credentials.yaml')), false)
    assert.equal(fs.existsSync(path.join(dest, 'profiles', 'desktop', 'node_modules', 'dsh-demo')), false)
    const dpapi = fs.readFileSync(path.join(dest, 'credentials.dpapi'))
    assert.deepEqual([...dpapi.subarray(0, 4)], [1, 0, 0, 0])
    assert.doesNotMatch(dpapi.toString('utf8'), /demo-plaintext-value/)
    const links = JSON.parse(fs.readFileSync(path.join(dest, 'links.json'), 'utf8'))
    assert.equal(links.length, 1)
    assert.equal(links[0].path, 'node_modules\\dsh-demo')
    assert.equal(links[0].linkType, 'Junction')
    const manifest = JSON.parse(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'))
    assert.equal(manifest.schemaVersion, 1)
    assert.equal(manifest.fileSha256['profiles/desktop/notes/файл.txt'], shaFile(path.join(fx.profileDir, 'notes', 'файл.txt')).toUpperCase())
  } finally { fx.cleanup() }
})

test('Rust backup: длинные Windows-пути (>260)', async () => {
  const fx = makeFixture({ deep: true })
  try {
    const safety = path.join(fx.root, 'long-safety')
    const cfg = configFor(fx, safety)
    const res = await runLocalBackup(cfg, { reason: 'rust long path' })
    assert.equal(res.ok, true, res.error)
    const verified = await runRustVerify(cfg, res.zipPath)
    assert.equal(verified.ok, true, JSON.stringify(verified.report || verified.error))
    const entry = 'profiles/desktop/' + fx.deepRel.split(path.sep).join('/')
    assert.ok(verified.report.files >= 8)
    const dest = path.join(fx.root, 'long-extract')
    const extracted = await runRustExtract(cfg, res.zipPath, dest)
    assert.equal(extracted.ok, true, extracted.error)
    assert.equal(fs.readFileSync(path.join(dest, 'profiles', 'desktop', fx.deepRel), 'utf8'), 'deep-path-ok\n')
    assert.ok(entry.length > 260)
  } finally { fx.cleanup() }
})

test('Parity с PowerShell Backup-DshProfile.ps1 на тестовом профиле', { skip: !fs.existsSync(PS_WRAPPER) }, async () => {
  const fx = makeFixture()
  try {
    const rustSafety = path.join(fx.root, 'rust-safety')
    const psSafety = path.join(fx.root, 'ps-safety')
    const rustCfg = configFor(fx, rustSafety)
    const psCfg = configFor(fx, psSafety, { backupEngine: 'powershell' })
    psCfg.backupEntry = PS_WRAPPER
    const rustRes = await runLocalBackup(rustCfg, { reason: 'parity fixture' })
    assert.equal(rustRes.ok, true, rustRes.error)
    const psRes = await runLocalBackup(psCfg, { reason: 'parity fixture' })
    assert.equal(psRes.ok, true, psRes.error)
    const rustVerifyPs = await runRustVerify(rustCfg, psRes.zipPath)
    assert.equal(rustVerifyPs.ok, true, JSON.stringify(rustVerifyPs.report || rustVerifyPs.error))
    assert.equal(rustVerifyPs.report.has_file_hashes, false)
    const psDest = path.join(fx.root, 'ps-extract')
    const rustDest = path.join(fx.root, 'rust-extract')
    assert.equal((await runRustExtract(rustCfg, psRes.zipPath, psDest)).ok, true)
    assert.equal((await runRustExtract(rustCfg, rustRes.zipPath, rustDest)).ok, true)
    const normalize = (dir) => {
      const tree = treeFiles(dir)
      for (const key of Object.keys(tree)) {
        if (key === 'manifest.json' || key === 'links.json' || key === 'credentials.dpapi') delete tree[key]
      }
      return tree
    }
    assert.deepEqual(normalize(rustDest), normalize(psDest))
    const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    const rustLinksRaw = readJson(path.join(rustDest, 'links.json'))
    const psLinksRaw = readJson(path.join(psDest, 'links.json'))
    const rustLinks = Array.isArray(rustLinksRaw) ? rustLinksRaw : [rustLinksRaw]
    const psLinks = Array.isArray(psLinksRaw) ? psLinksRaw : [psLinksRaw]
    assert.deepEqual(rustLinks.map(x => x.path.toLowerCase()), psLinks.map(x => x.path.toLowerCase()))
    const rustManifest = readJson(path.join(rustDest, 'manifest.json'))
    const psManifest = readJson(path.join(psDest, 'manifest.json'))
    for (const key of ['schemaVersion', 'mode', 'reason', 'profileName', 'credentialsIncluded', 'credentialProtection', 'configManagerSyncIncluded', 'reparseLinks', 'filesBeforeManifest']) {
      assert.deepEqual(rustManifest[key], psManifest[key], 'manifest mismatch: ' + key)
    }
    assert.equal(typeof rustManifest.fileSha256, 'object')
    assert.equal(psManifest.fileSha256, undefined)
  } finally { fx.cleanup() }
})
test('DSH-Safety GitHub-фильтр не включает Rust target, но сохраняет исходники и бинарь', () => {
  const filter = makeMirrorFilter({ id: 'dsh-safety' })
  assert.equal(filter('rust/dsh-safety-core/target/release/dsh-safety-core.exe'), false)
  assert.equal(filter('rust/dsh-safety-core/target/release/build/serde/x.bin'), false)
  assert.equal(filter('rust/dsh-safety-core/src/main.rs'), true)
  assert.equal(filter('rust/dsh-safety-core/Cargo.toml'), true)
  assert.equal(filter('bin/dsh-safety-core.exe'), true)
  assert.equal(filter('tests/rust-backup.test.mjs'), true)
})
