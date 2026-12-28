[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$PlanPath
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$plan = Get-Content -Raw -Encoding UTF8 -LiteralPath $PlanPath | ConvertFrom-Json
$log = [string]$plan.applyLog
$logParent = Split-Path -Parent $log
if (-not (Test-Path -LiteralPath $logParent)) { New-Item -ItemType Directory -Path $logParent -Force | Out-Null }
function Write-ApplyLog([string]$message) {
  try { Add-Content -LiteralPath $log -Value ('[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $message) -Encoding UTF8 } catch {}
}
function Test-DshProcess { return @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue).Count -gt 0 }

try {
  Write-ApplyLog 'stage2 helper started; plan=' + $PlanPath
  $dshExe = ''
  $p = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($p) { try { $dshExe = $p.Path } catch {} }
  if (-not $dshExe) {
    foreach ($cand in @(
      (Join-Path $env:USERPROFILE 'DSharness\DeepSeek Harness.exe'),
      (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'),
      (Join-Path $env:LOCALAPPDATA 'Programs\DSharness\DeepSeek Harness.exe'),
      'C:\Program Files\DeepSeek Harness\DeepSeek Harness.exe'
    )) { if (Test-Path -LiteralPath $cand -PathType Leaf) { $dshExe = $cand; break } }
  }
  Write-ApplyLog ('waiting for full DSH shutdown; exe=' + $dshExe)
  $deadline = (Get-Date).AddMinutes(30)
  while (Test-DshProcess) {
    if ((Get-Date) -gt $deadline) { throw 'DSH не был полностью закрыт за 30 минут; восстановление этапа 2 не применялось.' }
    Start-Sleep -Milliseconds 750
  }
  Start-Sleep -Seconds 1

  Write-ApplyLog 'DSH closed; stage 2: full profile restore from persistent RezervDSH'
  $restoreArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', [string]$plan.restoreScript,
    '-BackupRepoPath', [string]$plan.repoPath,
    '-DshHome', [string]$plan.dshHome,
    '-WorkspaceRoot', [string]$plan.workspaceRoot,
    '-OverwriteExisting')
  & powershell.exe @restoreArgs 2>&1 | ForEach-Object { Write-ApplyLog ('restore: ' + [string]$_) }
  if ($LASTEXITCODE -ne 0) { throw ('Restore-DSH.ps1 (Full) завершился с кодом ' + $LASTEXITCODE + '; память не применялась, см. ' + $log) }
  Write-ApplyLog 'full profile/plugins/settings restore OK; applying prepared memory vault'

  $memArgs = @([string]$plan.memoryVaultScript, 'apply-prepared', '--prepared', [string]$plan.memoryDir, '--home', [string]$plan.home, '--workspace', [string]$plan.workspaceRoot, '--pre-restore', [string]$plan.preRestoreMemoryDir)
  & ([string]$plan.nodeExe) @memArgs 2>&1 | ForEach-Object { Write-ApplyLog ('memory: ' + [string]$_) }
  if ($LASTEXITCODE -ne 0) { throw ('memory-vault apply-prepared завершился с кодом ' + $LASTEXITCODE + '; профиль восстановлен, память проверить вручную.') }
  Write-ApplyLog ('memory vault applied OK; pre-restore memory copy: ' + [string]$plan.preRestoreMemoryDir)

  $markerPath = [string]$plan.stage1Marker
  $stateDir = Split-Path -Parent $markerPath
  $applied = [ordered]@{
    schemaVersion = 1; kind = 'dsh-stage2-applied'; appliedAt = (Get-Date).ToString('o');
    stagingDir = [string]$plan.stagingDir; memoryFiles = [int]$plan.memoryFiles; applyLog = $log;
    preRestoreMemoryDir = [string]$plan.preRestoreMemoryDir
  }
  New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
  [IO.File]::WriteAllText((Join-Path $stateDir 'stage2-applied.json'), ($applied | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding($false)))
  if (Test-Path -LiteralPath $markerPath) { Remove-Item -LiteralPath $markerPath -Force }
  # The decrypted prepared secrets are no longer needed after successful apply.
  if (Test-Path -LiteralPath ([string]$plan.memoryDir)) { Remove-Item -LiteralPath ([string]$plan.memoryDir) -Recurse -Force -ErrorAction SilentlyContinue }

  Write-ApplyLog 'stage2 applied OK; relaunching DSH'
  if ($dshExe -and (Test-Path -LiteralPath $dshExe -PathType Leaf)) {
    Start-Process -FilePath $dshExe | Out-Null
    Write-ApplyLog ('DSH relaunched: ' + $dshExe)
  } else {
    Write-ApplyLog 'DSH exe not found; start DeepSeek Harness manually'
  }
} catch {
  Write-ApplyLog ('STAGE2_APPLY_FAIL ' + $_.Exception.Message)
  exit 1
}
