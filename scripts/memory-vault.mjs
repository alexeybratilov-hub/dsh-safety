#!/usr/bin/env node
/**
 * CLI for the separate encrypted DSH memory+secrets vault.
 *
 *   node scripts/memory-vault.mjs backup [--mode full|local|github] [--reason text]
 *   node scripts/memory-vault.mjs status
 *   node scripts/memory-vault.mjs restore --archive <file.vault> --key-file <memory-vault.key> [--home <user-home>] [--workspace <workspace-root>]
 *   node scripts/memory-vault.mjs decrypt-verify --archive <file.vault> --key-file <key> [--expected-sha <sha256>] [--dest <dir>]
 *   node scripts/memory-vault.mjs apply-prepared --prepared <dir> --home <dir> --workspace <dir> --pre-restore <dir>
 *   node scripts/memory-vault.mjs prepare-stage2 [--key-file <path>]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '../lib/config.mjs'
import {
  createMemoryVaultBackup,
  memoryVaultBackupReport,
  memoryVaultStatusReport,
  loadMemoryVaultKey,
  decryptMemoryVaultToDirectory,
  restoreMemoryVaultFromArchive,
  applyPreparedMemoryVault,
  parseDecryptedMemoryVault,
} from '../lib/memory-vault.mjs'
import { sha256FileSync } from '../lib/util.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const command = args[0] || 'status'
const flags = {}
for (let i = 1; i < args.length; i += 1) {
  const a = args[i]
  if (a.startsWith('--')) {
    const key = a.slice(2)
    const next = args[i + 1]
    if (next === undefined || next.startsWith('--')) flags[key] = true
    else { flags[key] = next; i += 1 }
  }
}
function requireFlag(name) {
  if (!flags[name] || flags[name] === true) throw new Error('не указан обязательный параметр --' + name)
  return String(flags[name])
}
async function main() {
  const cfg = loadConfig({
    ...(flags.home ? { home: flags.home } : {}),
    ...(flags.profile ? { profile: flags.profile } : {}),
    ...(flags['dsh-home'] ? { dshHome: flags['dsh-home'] } : {}),
    ...(flags.workspace ? { workspaceRoot: flags.workspace } : {}),
    ...(flags['safety-root'] ? { safetyRoot: flags['safety-root'] } : {}),
    ...(flags['vault-dir'] ? { memoryVaultDir: flags['vault-dir'] } : {}),
  })
  if (command === 'backup') {
    const result = await createMemoryVaultBackup(cfg, { mode: String(flags.mode || 'full'), reason: String(flags.reason || 'CLI memory-vault') })
    console.log(memoryVaultBackupReport(result))
    return result.ok ? 0 : 1
  }
  if (command === 'status') {
    console.log(memoryVaultStatusReport(cfg))
    return 0
  }
  if (command === 'restore') {
    const result = await restoreMemoryVaultFromArchive(cfg, {
      archive: requireFlag('archive'),
      keyFile: flags['key-file'] ? String(flags['key-file']) : '',
      home: flags.home ? String(flags.home) : cfg.home,
      workspaceRoot: flags.workspace ? String(flags.workspace) : cfg.workspaceRoot,
      preRestoreRoot: flags['pre-restore'] ? String(flags['pre-restore']) : '',
    })
    console.log('MEMORY_VAULT_RESTORE_OK files=' + result.applied.files + ' backup=' + result.applied.preRestoreRoot)
    return 0
  }
  if (command === 'decrypt-verify') {
    const file = requireFlag('archive')
    const expected = flags['expected-sha'] ? String(flags['expected-sha']).toLowerCase() : ''
    if (expected && sha256FileSync(file) !== expected) throw new Error('SHA-256 зашифрованного архива не совпал')
    const keyInfo = await loadMemoryVaultKey(cfg, { keyFile: flags['key-file'] ? String(flags['key-file']) : '', create: false })
    if (flags.dest) {
      const parsed = await decryptMemoryVaultToDirectory(file, keyInfo.key, String(flags.dest))
      console.log('MEMORY_VAULT_DECRYPT_OK files=' + parsed.files.length + ' dest=' + flags.dest)
    } else {
      const parsed = parseDecryptedMemoryVault(fs.readFileSync(file), keyInfo.key)
      console.log('MEMORY_VAULT_VERIFY_OK files=' + parsed.files.length)
    }
    return 0
  }
  if (command === 'apply-prepared') {
    const res = applyPreparedMemoryVault(requireFlag('prepared'), { home: requireFlag('home'), workspaceRoot: requireFlag('workspace'), preRestoreRoot: requireFlag('pre-restore') })
    console.log('MEMORY_VAULT_APPLIED files=' + res.files + ' backup=' + res.preRestoreRoot)
    return 0
  }
  if (command === 'prepare-stage2') {
    const { prepareStage2Restore } = await import('../lib/stage2.mjs')
    const res = await prepareStage2Restore(cfg, { keyFile: flags['key-file'] ? String(flags['key-file']) : '', repoPath: flags['repo-path'] ? String(flags['repo-path']) : '' })
    console.log('STAGE2_PREPARED ' + JSON.stringify(res))
    return 0
  }
  if (command === 'help' || command === '--help') {
    console.log('memory-vault.mjs: backup | status | restore | decrypt-verify | apply-prepared | prepare-stage2')
    return 0
  }
  throw new Error('неизвестная команда memory-vault: ' + command)
}
main().then(code => { process.exitCode = Number(code) || 0 }).catch(error => {
  console.error('MEMORY_VAULT_ERROR ' + (error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
})
