/**
 * Stage 2 of a two-step client restore.
 *
 * Stage 1 (bootstrap/Restore-Base.ps1) restores only DSH + dsh-opencode-go +
 * dsh-safety + Valera. Valera then prepares stage 2:
 *  - verifies the persistent full mirror RezervDSH;
 *  - fetches the private RezervDSH-Memory vault, verifies and decrypts it;
 *  - writes a staging plan and launches detached bootstrap/Apply-Stage2.ps1.
 * The helper waits until every DeepSeek Harness process exits, restores the
 * full profile/settings/plugins, applies the prepared memory vault with a
 * pre-restore backup and starts DSH again. Nothing is overwritten while DSH
 * is running.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { ensureDirSync, readJsonSync, writeJsonAtomicSync } from './util.mjs'
import { fetchAndPrepareMemoryVault } from './memory-vault.mjs'

function errorText(error) { return error instanceof Error ? error.message : String(error) }
function powerShellExe() {
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}
function stampOf(date = new Date()) {
  const z = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}${z(date.getMonth() + 1)}${z(date.getDate())}-${z(date.getHours())}${z(date.getMinutes())}${z(date.getSeconds())}`
}
export function stage1MarkerPath(cfg) { return path.join(cfg.safetyRoot, 'state', 'stage1-restored.json') }
export function stage2PrepRoot(cfg) { return path.join(cfg.memoryVaultDir, '..', 'pending-restore') }

export async function prepareStage2Restore(cfg, { keyFile = '', repoPath = '', signal, spawnImpl = spawn, fetchVault = fetchAndPrepareMemoryVault } = {}) {
  const markerPath = stage1MarkerPath(cfg)
  if (!fs.existsSync(markerPath)) throw new Error('этап 2 доступен только на машине после bootstrap этапа 1 (нет ' + markerPath + ')')
  const marker = readJsonSync(markerPath, null)
  if (!marker || marker.kind !== 'dsh-stage1-restored') throw new Error('маркер этапа 1 повреждён: ' + markerPath)
  if (marker.stage2PreparedAt) throw new Error('этап 2 уже подготовлен (' + marker.stage2PreparedAt + '). Закройте DSH полностью — фоновый помощник применит восстановление и перезапустит DSH; повторно запускать не нужно.')
  const fullRepo = path.resolve(repoPath || marker.repoPath || path.join(cfg.mirrorsDir, cfg.backupRepo || 'РезервDSH'))
  if (!fs.existsSync(path.join(fullRepo, 'manifest.json')) || !fs.existsSync(path.join(fullRepo, 'plugins', 'dsh-safety'))) {
    throw new Error('не найден постоянный полный резерв RezervDSH: ' + fullRepo + '. Запустите этап 1 заново с доступом к GitHub.')
  }
  const restoreScript = path.join(fullRepo, 'plugins', 'dsh-safety', 'bootstrap', 'Restore-DSH.ps1')
  if (!fs.existsSync(restoreScript)) throw new Error('в резерве нет bootstrap/Restore-DSH.ps1: ' + restoreScript)
  const helperSource = path.join(cfg.pluginDir, 'bootstrap', 'Apply-Stage2.ps1')
  if (!fs.existsSync(helperSource)) throw new Error('не найден помощник этапа 2: ' + helperSource)
  const memoryVaultScript = path.join(cfg.workspaceRoot, 'dsh-safety', 'scripts', 'memory-vault.mjs')
  if (!fs.existsSync(memoryVaultScript)) throw new Error('не найден CLI памяти: ' + memoryVaultScript)

  const started = new Date()
  const stamp = stampOf(started)
  const stagingDir = path.join(stage2PrepRoot(cfg), 'stage2-' + stamp)
  const memoryDir = path.join(stagingDir, 'memory')
  const applyLog = path.join(cfg.memoryVaultDir, 'stage2-apply-' + stamp + '.log')
  const preRestoreMemoryDir = path.join(cfg.memoryVaultDir, 'pre-restore-' + stamp)
  ensureDirSync(stagingDir)
  ensureDirSync(cfg.memoryVaultDir)
  // Decrypt + SHA-256 verification of every memory/secrets file into staging.
  const vault = await fetchVault(cfg, { destination: memoryDir, keyFile, signal })
  if (!vault || !vault.manifest || !Array.isArray(vault.manifest.files)) throw new Error('подготовка vault памяти не вернула манифест')
  const helperPath = path.join(stagingDir, 'Apply-Stage2.ps1')
  fs.copyFileSync(helperSource, helperPath)
  const planPath = path.join(stagingDir, 'plan.json')
  const plan = {
    schemaVersion: 1,
    kind: 'dsh-stage2-restore-plan',
    createdAt: started.toISOString(),
    stagingDir,
    memoryDir,
    memoryFiles: vault.manifest.files.length,
    repoPath: fullRepo,
    restoreScript,
    memoryVaultScript,
    nodeExe: process.execPath,
    dshHome: cfg.dshHome,
    workspaceRoot: cfg.workspaceRoot,
    home: cfg.home,
    profile: cfg.profile,
    preRestoreMemoryDir,
    applyLog,
    stage1Marker: markerPath,
  }
  writeJsonAtomicSync(planPath, plan)
  // Persist the preparation marker before launching the helper so restore-stage2 cannot be doubled.
  const nextMarker = { ...marker, stage2PreparedAt: started.toISOString(), stage2StagingDir: stagingDir, stage2Plan: planPath, stage2ApplyLog: applyLog }
  writeJsonAtomicSync(markerPath, nextMarker)
  const child = spawnImpl(powerShellExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helperPath, '-PlanPath', planPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: stagingDir,
  })
  if (child && typeof child.unref === 'function') child.unref()
  return {
    ok: true,
    stagingDir,
    memoryDir,
    memoryFiles: vault.manifest.files.length,
    repoPath: fullRepo,
    restoreScript,
    planPath,
    applyLog,
    preRestoreMemoryDir,
    githubRepo: vault.sourceRepo,
  }
}

export function stage1MarkerInfo(cfg) {
  const marker = readJsonSync(stage1MarkerPath(cfg), null)
  return marker && marker.kind === 'dsh-stage1-restored' ? marker : null
}
