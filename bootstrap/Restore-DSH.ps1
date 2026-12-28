<#
.SYNOPSIS
  One-command bootstrap restore of a new DeepSeek Harness client from the
  private GitHub backup repository RezervDSH (logical title: РезервDSH).

.DESCRIPTION
  Verifies every file in manifest.json by SHA-256, restores all clean plugin
  copies to the workspace and DSH settings/skills to ~/.dsh, recreates local
  plugin junctions and optionally installs npm/pnpm dependencies with the
  bundled DSH runtime. Plaintext credentials are never stored in the backup;
  DPAPI credentials are restored only with -RestoreCredentials on the same
  Windows account, otherwise enter API keys again on the new client.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\restore.ps1 -SkipDependencies

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\restore.ps1
#>
[CmdletBinding()]
param(
  [string]$BackupRepoUrl = 'https://github.com/alexeybratilov-hub/RezervDSH.git',
  [string]$Branch = 'main',
  [string]$BackupRepoPath = '',
  [string]$DshHome = '',
  [string]$WorkspaceRoot = '',
  [string]$NodeExe = '',
  [string]$PnpmScript = '',
  [switch]$SkipDependencies,
  [switch]$RestoreCredentials,
  [switch]$OverwriteExisting,
  [switch]$KeepClone,
  [switch]$PlanOnly,
  [switch]$AllowRunningDsh
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (-not $WorkspaceRoot) { $WorkspaceRoot = if ($env:DSH_SAFETY_WORKSPACE) { $env:DSH_SAFETY_WORKSPACE } else { Join-Path $env:USERPROFILE 'DSH\default-workspace' } }
if (-not $DshHome) { $DshHome = Join-Path $env:USERPROFILE '.dsh' }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$script:cloned = $false
$script:cloneDir = ''
$script:repoRoot = ''
$script:preRoot = Join-Path (Join-Path $env:USERPROFILE 'Documents\DSH-Safety') ('pre-restore\' + $stamp)
$script:backedFiles = 0
$script:backedDirs = 0
$script:installErrors = @()
$script:installWarnings = @()
$script:nodeExe = $NodeExe
$script:pnpmScript = $PnpmScript
$script:exitCode = 0

function Write-Step([string]$message) { Write-Host ('[DSH restore] ' + $message) }
function Write-Warn([string]$message) { Write-Host ('[DSH restore] WARN: ' + $message) -ForegroundColor Yellow }

function Remove-WorkClone {
  if ($script:cloned -and -not $KeepClone -and $script:cloneDir -and (Test-Path -LiteralPath $script:cloneDir)) {
    try { Remove-Item -LiteralPath $script:cloneDir -Recurse -Force } catch { Write-Warn ('не удалось удалить временный клон: ' + $_.Exception.Message) }
  }
}

function Invoke-GitCloneWithOptionalToken([string]$url, [string]$branch, [string]$destination) {
  $git = Get-Command git -ErrorAction SilentlyContinue
  if (-not $git) { throw 'git не найден в PATH. Установите Git for Windows или передайте локальный путь в -BackupRepoPath.' }
  $token = $env:GH_TOKEN
  if (-not $token) { $token = $env:GITHUB_TOKEN }
  $keys = @('GIT_CONFIG_COUNT','GIT_CONFIG_KEY_0','GIT_CONFIG_VALUE_0')
  $old = @{}
  foreach ($k in $keys) { $old[$k] = [Environment]::GetEnvironmentVariable($k, 'Process') }
  try {
    if ($token) {
      $pair = 'x-access-token:' + $token
      $basic = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($pair))
      [Environment]::SetEnvironmentVariable('GIT_CONFIG_COUNT', '1', 'Process')
      [Environment]::SetEnvironmentVariable('GIT_CONFIG_KEY_0', 'http.https://github.com/.extraheader', 'Process')
      [Environment]::SetEnvironmentVariable('GIT_CONFIG_VALUE_0', 'AUTHORIZATION: basic ' + $basic, 'Process')
    }
    & git clone --depth 1 --branch $branch $url $destination 2>&1 | ForEach-Object { Write-Host ([string]$_) }
    return $LASTEXITCODE
  } finally {
    foreach ($k in $keys) {
      if ($null -eq $old[$k]) { Remove-Item -Path ('Env:' + $k) -ErrorAction SilentlyContinue }
      else { [Environment]::SetEnvironmentVariable($k, $old[$k], 'Process') }
    }
  }
}

function Assert-SafeRepoRelative([string]$relative) {
  if ([string]::IsNullOrWhiteSpace($relative)) { throw 'пустой путь в манифесте' }
  $rel = $relative.Replace('\', '/')
  if ($rel.StartsWith('/') -or $rel -match '^[A-Za-z]:' -or $rel.Contains(':') -or $rel -match '(^|/)\.\.(/|$)' -or $rel -match '(^|/)\.(/|$)') {
    throw ('недопустимый путь в манифесте: ' + $relative)
  }
  $full = [IO.Path]::GetFullPath((Join-Path $script:repoRoot ($rel.Replace('/', '\'))))
  $prefix = $script:repoRoot.TrimEnd('\') + '\'
  if (-not $full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw ('путь выходит за пределы резерва: ' + $relative) }
  return $full
}

function Get-RelativeToRepo([string]$full) {
  return $full.Substring($script:repoRoot.Length).TrimStart('\').Replace('\', '/')
}

function Add-BackupCopy([string]$source, [string]$category, [string]$relative) {
  $dest = Join-Path (Join-Path $script:preRoot $category) $relative
  $parent = Split-Path -Parent $dest
  if ($parent) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  Copy-Item -LiteralPath $source -Destination $dest -Force
  $script:backedFiles++
}

function Ensure-ProfileLinks([string]$profileName) {
  $profileDir = Join-Path (Join-Path $DshHome 'profiles') $profileName
  $pkgPath = Join-Path $profileDir 'package.json'
  if (-not (Test-Path -LiteralPath $pkgPath -PathType Leaf)) { return 0 }
  try { $pkg = Get-Content -Raw -Encoding UTF8 -LiteralPath $pkgPath | ConvertFrom-Json } catch { Write-Warn ('profile package.json не разобран: ' + $_.Exception.Message); return 0 }
  if (-not $pkg.dependencies) { return 0 }
  $nodeModules = Join-Path $profileDir 'node_modules'
  New-Item -ItemType Directory -Path $nodeModules -Force | Out-Null
  $created = 0
  foreach ($prop in $pkg.dependencies.PSObject.Properties) {
    $value = [string]$prop.Value
    if (-not $value.StartsWith('link:')) { continue }
    $target = $value.Substring(5).Replace('/', '\')
    if (-not [IO.Path]::IsPathRooted($target)) { continue }
    if (-not (Test-Path -LiteralPath $target -PathType Container)) { Write-Warn ('цель ссылки плагина не найдена: ' + $prop.Name + ' -> ' + $target); continue }
    $link = Join-Path $nodeModules ($prop.Name.Replace('/', '\'))
    if (Test-Path -LiteralPath $link) { continue }
    $parent = Split-Path -Parent $link
    if ($parent) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    try {
      New-Item -ItemType Junction -Path $link -Target $target | Out-Null
      $created++
    } catch { Write-Warn ('не удалось создать junction ' + $link + ': ' + $_.Exception.Message) }
  }
  return $created
}

function Find-DshRuntime {
  if ($script:nodeExe -and $script:pnpmScript) {
    if ((Test-Path -LiteralPath $script:nodeExe -PathType Leaf) -and (Test-Path -LiteralPath $script:pnpmScript -PathType Leaf)) { return $true }
    throw 'указанные -NodeExe/-PnpmScript не найдены'
  }
  $bases = @()
  if ($env:DSH_INSTALL_DIR) { $bases += $env:DSH_INSTALL_DIR }
  $bases += @(
    (Join-Path $env:USERPROFILE 'DSharness'),
    (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'),
    (Join-Path $env:LOCALAPPDATA 'Programs\deepseek-harness'),
    (Join-Path $env:LOCALAPPDATA 'Programs\DSharness'),
    'C:\Program Files\DeepSeek Harness',
    'C:\Program Files\DSharness'
  )
  $programs = Join-Path $env:LOCALAPPDATA 'Programs'
  if (Test-Path -LiteralPath $programs) {
    try {
      foreach ($dir in @(Get-ChildItem -LiteralPath $programs -Directory -ErrorAction SilentlyContinue)) {
        if ($dir.Name -match 'deepseek|harness|dsh') { $bases += $dir.FullName }
      }
    } catch {}
  }
  foreach ($base in $bases) {
    $rt = Join-Path $base 'resources\runtime\primary-runtime'
    $node = Join-Path $rt 'dependencies\node\bin\node.exe'
    $pnpm = Join-Path $rt 'dependencies\pnpm\bin\pnpm.cjs'
    if ((Test-Path -LiteralPath $node -PathType Leaf) -and (Test-Path -LiteralPath $pnpm -PathType Leaf)) {
      $script:nodeExe = $node
      $script:pnpmScript = $pnpm
      return $true
    }
  }
  return $false
}

function Invoke-BundledPnpm([string]$workingDirectory, [bool]$frozen) {
  Push-Location -LiteralPath $workingDirectory
  try {
    $pnpmArgs = @($script:pnpmScript, 'install')
    if ($frozen) { $pnpmArgs += '--frozen-lockfile' }
    & $script:nodeExe @pnpmArgs 2>&1 | ForEach-Object { Write-Host ([string]$_) }
    return $LASTEXITCODE
  } finally { Pop-Location }
}

try {
  if (-not $PlanOnly -and -not $AllowRunningDsh -and @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue).Count -gt 0) {
    throw 'DeepSeek Harness запущен. Полностью закройте DSH и повторите восстановление (профиль не должен быть занят).'
  }

  if ($BackupRepoPath) {
    if (-not (Test-Path -LiteralPath $BackupRepoPath -PathType Container)) { throw ('не найден локальный путь резерва: ' + $BackupRepoPath) }
    $script:repoRoot = (Resolve-Path -LiteralPath $BackupRepoPath).Path
    Write-Step ('использую локальную копию резерва: ' + $script:repoRoot)
  } else {
    $tempBase = [IO.Path]::GetTempPath()
    $script:cloneDir = Join-Path $tempBase ('dsh-restore-' + $stamp + '-' + [guid]::NewGuid().ToString('N').Substring(0, 6))
    Write-Step ('получаю приватный резерв ' + $BackupRepoUrl + ' (' + $Branch + ')')
    $code = Invoke-GitCloneWithOptionalToken $BackupRepoUrl $Branch $script:cloneDir
    if ($code -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $script:cloneDir 'manifest.json'))) {
      if (Test-Path -LiteralPath $script:cloneDir) { Remove-Item -LiteralPath $script:cloneDir -Recurse -Force -ErrorAction SilentlyContinue }
      throw 'не удалось склонировать приватный RezervDSH. Войдите в GitHub под аккаунтом с доступом (Git Credential Manager / gh auth login) или задайте переменную GH_TOKEN; репозиторий должен быть доступен этому аккаунту.'
    }
    $script:cloned = $true
    $script:repoRoot = $script:cloneDir
  }
  $script:repoRoot = (Resolve-Path -LiteralPath $script:repoRoot).Path.TrimEnd('\')

  Write-Step 'проверяю манифест и SHA-256 каждого файла резерва...'
  $manifestPath = Join-Path $script:repoRoot 'manifest.json'
  if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { throw 'в резерве нет manifest.json' }
  $manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $manifestPath | ConvertFrom-Json
  if ([string]$manifest.kind -ne 'dsh-single-repo-backup') { throw ('неожиданный тип резерва: ' + [string]$manifest.kind) }
  if (-not $manifest.plugins -or @($manifest.plugins).Count -eq 0) { throw 'в манифесте нет плагинов' }
  if (-not $manifest.settings) { throw 'в манифесте нет раздела settings' }

  $listed = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  $verified = 0
  foreach ($plugin in @($manifest.plugins)) {
    foreach ($entry in @($plugin.files)) {
      $rel = [string]$entry.path
      if (-not $rel.StartsWith('plugins/')) { throw ('файл плагина вне plugins/: ' + $rel) }
      $full = Assert-SafeRepoRelative $rel
      if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { throw ('в резерве отсутствует файл: ' + $rel) }
      $expected = ([string]$entry.sha256).ToUpperInvariant()
      if ($expected.Length -ne 64) { throw ('некорректный SHA-256 для ' + $rel) }
      $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $full).Hash.ToUpperInvariant()
      if ($actual -ne $expected) { throw ('SHA-256 не совпал: ' + $rel) }
      if (-not $listed.Add($rel)) { throw ('дубль пути в манифесте: ' + $rel) }
      $verified++
    }
  }
  foreach ($entry in @($manifest.settings.files)) {
    $rel = [string]$entry.path
    if (-not $rel.StartsWith('settings/')) { throw ('файл настроек вне settings/: ' + $rel) }
    if ($rel.EndsWith('.credentials.yaml')) { throw ('в резерве обнаружен открытый текст credentials: ' + $rel) }
    $full = Assert-SafeRepoRelative $rel
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { throw ('в резерве отсутствует файл: ' + $rel) }
    $expected = ([string]$entry.sha256).ToUpperInvariant()
    if ($expected.Length -ne 64) { throw ('некорректный SHA-256 для ' + $rel) }
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $full).Hash.ToUpperInvariant()
    if ($actual -ne $expected) { throw ('SHA-256 не совпал: ' + $rel) }
    if (-not $listed.Add($rel)) { throw ('дубль пути в манифесте: ' + $rel) }
    $verified++
  }
  $expectedTotal = [int]$manifest.totals.files
  if ($verified -ne $expectedTotal) { throw ('манифест заявляет файлов ' + $expectedTotal + ', проверено ' + $verified) }
  foreach ($top in @('plugins','settings')) {
    $dir = Join-Path $script:repoRoot $top
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) { throw ('нет каталога резерва: ' + $top) }
    foreach ($file in @(Get-ChildItem -LiteralPath $dir -Recurse -Force -File)) {
      $rel = Get-RelativeToRepo $file.FullName
      if (-not $listed.Contains($rel)) { throw ('в репозитории есть незаявленный файл (не манифест): ' + $rel) }
    }
  }
  Write-Step ('SHA-256 подтверждён для ' + $verified + ' файлов; структура plugins/ и settings/ совпадает с манифестом.')

  $pluginList = @($manifest.plugins)
  $settingsFiles = @($manifest.settings.files | Where-Object { $p = [string]$_.path; $p -ne 'settings/README.md' -and $p -ne 'settings/manifest.json' -and -not $p.StartsWith('settings/secrets/') })
  $profileName = [string]$manifest.repository.profile
  if (-not $profileName) { $profileName = [string]$manifest.profile }
  if (-not $profileName) { $profileName = 'desktop' }

  if ($PlanOnly) {
    Write-Host ''
    Write-Host 'DSH-RESTORE PLAN_OK (изменения не вносились)'
    Write-Host ('  Проверено файлов: ' + $verified)
    Write-Host ('  Плагинов: ' + $pluginList.Count + ' -> ' + $WorkspaceRoot)
    Write-Host ('  Файлов настроек/навыков: ' + $settingsFiles.Count + ' -> ' + $DshHome)
    Write-Host ('  Зависимости: ' + $(if ($SkipDependencies) { 'пропустить (-SkipDependencies)' } else { 'установить встроенным pnpm DSH' }))
    return
  }

  $driveQualifier = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($WorkspaceRoot))
  if (-not (Test-Path -LiteralPath $driveQualifier)) { throw ('целевой диск рабочей области недоступен: ' + $driveQualifier + '. Подготовьте диск или передайте -WorkspaceRoot с путём, соответствующим package.json вашего профиля.') }

  New-Item -ItemType Directory -Path $DshHome -Force | Out-Null
  New-Item -ItemType Directory -Path $WorkspaceRoot -Force | Out-Null

  $restoredPlugins = 0
  foreach ($plugin in $pluginList) {
    $dir = ([string]$plugin.dir).Replace('\', '/').Trim('/')
    if (-not $dir -or $dir.Contains('..') -or $dir.Contains('/')) {
      $dir = [string]$plugin.id
    }
    if (-not $dir -or $dir -match '[\\/:]' -or $dir -eq '..') { throw ('недопустимый каталог плагина в манифесте: ' + [string]$plugin.dir) }
    $source = Join-Path (Join-Path $script:repoRoot 'plugins') $dir
    if (-not (Test-Path -LiteralPath $source -PathType Container)) { throw ('нет каталога плагина в резерве: ' + $dir) }
    $dest = Join-Path $WorkspaceRoot $dir
    if (Test-Path -LiteralPath $dest) {
      if (-not $OverwriteExisting) {
        throw ('каталог плагина уже существует: ' + $dest + '. Для нового клиента выберите чистый каталог рабочей области или явно укажите -OverwriteExisting (существующий каталог будет перемещён в ' + $script:preRoot + ').')
      }
      $backupDest = Join-Path (Join-Path $script:preRoot 'workspace') $dir
      $backupParent = Split-Path -Parent $backupDest
      if ($backupParent) { New-Item -ItemType Directory -Path $backupParent -Force | Out-Null }
      Move-Item -LiteralPath $dest -Destination $backupDest -Force
      $script:backedDirs++
    }
    Copy-Item -LiteralPath $source -Destination $dest -Recurse -Force
    $restoredPlugins++
    Write-Step ('плагин восстановлен: ' + $dir + ' (' + [int]$plugin.fileCount + ' файлов)')
  }

  $restoredSettings = 0
  foreach ($entry in $settingsFiles) {
    $rel = [string]$entry.path
    $sub = $rel.Substring('settings/'.Length)
    $dshRel = $null
    if ($sub.StartsWith('profile/')) { $dshRel = 'profiles/' + $sub.Substring('profile/'.Length) }
    elseif ($sub.StartsWith('dsh-home/')) { $dshRel = $sub.Substring('dsh-home/'.Length) }
    elseif ($sub.StartsWith('skills/')) { $dshRel = $sub }
    elseif ($sub.StartsWith('dsh-config-manager/')) { $dshRel = $sub }
    elseif ($sub.StartsWith('plugin-settings/dsh-pet/')) { $dshRel = 'dsh-pet/' + $sub.Substring('plugin-settings/dsh-pet/'.Length) }
    elseif ($sub.StartsWith('plugin-settings/dsh-config-manager/')) { $dshRel = 'plugin-data/dsh-config-manager/' + $sub.Substring('plugin-settings/dsh-config-manager/'.Length) }
    else { throw ('неизвестное назначение файла настроек в резерве: ' + $rel) }
    $dshRel = $dshRel.Replace('/', '\')
    $target = Join-Path $DshHome $dshRel
    if (Test-Path -LiteralPath $target -PathType Container) { throw ('ожидался файл, но найден каталог: ' + $target) }
    if (Test-Path -LiteralPath $target -PathType Leaf) { Add-BackupCopy $target 'dsh' $dshRel }
    $parent = Split-Path -Parent $target
    if ($parent) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    $sourceFile = Assert-SafeRepoRelative $rel
    Copy-Item -LiteralPath $sourceFile -Destination $target -Force
    $restoredSettings++
  }
  Write-Step ('настройки и навыки восстановлены: ' + $restoredSettings + ' файлов в ' + $DshHome)

  $credRestored = $false
  if ($RestoreCredentials) {
    $enc = Join-Path $script:repoRoot 'settings\secrets\credentials.dpapi'
    if (Test-Path -LiteralPath $enc -PathType Leaf) {
      try {
        Add-Type -AssemblyName System.Security
        $entropy = [Text.Encoding]::UTF8.GetBytes('DSH-Safety|credentials|v1')
        $protected = [IO.File]::ReadAllBytes($enc)
        $plain = [System.Security.Cryptography.ProtectedData]::Unprotect($protected, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
        $credTarget = Join-Path $DshHome '.credentials.yaml'
        if (Test-Path -LiteralPath $credTarget -PathType Leaf) { Add-BackupCopy $credTarget 'dsh' '.credentials.yaml' }
        [IO.File]::WriteAllBytes($credTarget, $plain)
        $credRestored = $true
        Write-Step 'credentials расшифрованы DPAPI и восстановлены для этой учётной записи Windows.'
      } catch {
        $script:installWarnings += ('credentials.dpapi не расшифрован (ожидаемо на другой машине/учётной записи): ' + $_.Exception.Message)
      }
    } else { $script:installWarnings += 'в резерве отсутствует settings/secrets/credentials.dpapi' }
  }

  $linksBefore = Ensure-ProfileLinks $profileName
  Write-Step ('локальные junction-ссылки профиля: создано ' + $linksBefore)

  if ($SkipDependencies) {
    Write-Warn 'установка npm-зависимостей пропущена (-SkipDependencies). Часть сторонних плагинов может не загрузиться до установки зависимостей.'
  } else {
    try {
      if (-not (Find-DshRuntime)) {
        throw 'не найден встроенный runtime DSH (node.exe + pnpm.cjs). Установите/укажите -NodeExe и -PnpmScript либо повторите с -SkipDependencies.'
      }
      Write-Step ('использую runtime DSH: ' + $script:nodeExe)
      $profileDir = Join-Path (Join-Path $DshHome 'profiles') $profileName
      if ((Test-Path -LiteralPath (Join-Path $profileDir 'package.json')) -and (Test-Path -LiteralPath (Join-Path $profileDir 'pnpm-lock.yaml'))) {
        Write-Step 'устанавливаю внешние зависимости профиля по pnpm-lock.yaml (интернет обязателен)...'
        $code = Invoke-BundledPnpm $profileDir $true
        if ($code -ne 0) { $script:installErrors += ('pnpm install профиля завершился с кодом ' + $code) }
      } else { $script:installWarnings += ('профиль ' + $profileName + ' не содержит package.json/pnpm-lock.yaml; зависимости профиля не ставились') }

      foreach ($plugin in $pluginList) {
        $dir = ([string]$plugin.dir).Replace('\', '/').Trim('/')
        $pluginDir = Join-Path $WorkspaceRoot $dir
        $pkgPath = Join-Path $pluginDir 'package.json'
        if (-not (Test-Path -LiteralPath $pkgPath -PathType Leaf)) { continue }
        $pkg = $null
        try { $pkg = Get-Content -Raw -Encoding UTF8 -LiteralPath $pkgPath | ConvertFrom-Json } catch { $script:installWarnings += ('package.json плагина не разобран: ' + $dir); continue }
        $hasDeps = ($pkg.dependencies -and @($pkg.dependencies.PSObject.Properties).Count -gt 0) -or ($pkg.optionalDependencies -and @($pkg.optionalDependencies.PSObject.Properties).Count -gt 0)
        if (-not $hasDeps) { continue }
        $frozen = Test-Path -LiteralPath (Join-Path $pluginDir 'pnpm-lock.yaml') -PathType Leaf
        $lockLabel = ''
        if ($frozen) { $lockLabel = ' (frozen lockfile)' }
        Write-Step ('устанавливаю зависимости плагина ' + $dir + $lockLabel + '...')
        $code = Invoke-BundledPnpm $pluginDir $frozen
        if ($code -ne 0) { $script:installErrors += ('pnpm install плагина ' + $dir + ' завершился с кодом ' + $code) }
      }
      $linksAfter = Ensure-ProfileLinks $profileName
      if ($linksAfter -gt 0) { Write-Step ('дополнительно создано junction-ссылок: ' + $linksAfter) }
    } catch {
      $script:installErrors += $_.Exception.Message
    }
  }

  Write-Host ''
  Write-Host ('DSH-RESTORE ' + $(if ($script:installErrors.Count -eq 0) { 'OK' } else { 'PARTIAL' }))
  Write-Host ('  Проверено SHA-256 файлов: ' + $verified)
  Write-Host ('  Плагинов восстановлено: ' + $restoredPlugins + ' -> ' + $WorkspaceRoot)
  Write-Host ('  Файлов настроек/навыков: ' + $restoredSettings + ' -> ' + $DshHome)
  Write-Host ('  Зависимости: ' + $(if ($SkipDependencies) { 'не устанавливались (-SkipDependencies)' } elseif ($script:installErrors.Count -eq 0) { 'установлены встроенным pnpm' } else { 'есть ошибки, см. ниже' }))
  Write-Host ('  Сохранено прежних файлов перед перезаписью: ' + $script:backedFiles + '; каталогов: ' + $script:backedDirs + ' -> ' + $script:preRoot)
  Write-Host ('  credentials.dpapi: ' + $(if ($credRestored) { 'расшифрованы и восстановлены (DPAPI CurrentUser)' } else { 'НЕ переносились как открытый текст. На новом ПК/аккаунте введите API-ключи и входы заново.' }))
  Write-Host '  Дальше: запустите DeepSeek Harness. Тяжёлые runtime-модели/бинарники (например, голосовые движки Valera/voice-dialog) в GitHub не входят по политике DSH-Safety; их ставьте штатным setup-скриптом плагина из его README.'
  foreach ($w in $script:installWarnings) { Write-Host ('  WARN: ' + $w) -ForegroundColor Yellow }
  foreach ($e in $script:installErrors) { Write-Host ('  ERROR: ' + $e) -ForegroundColor Red }
  if ($script:installErrors.Count -gt 0) { $script:exitCode = 1 }
} catch {
  Write-Host ('RESTORE_FAIL ' + $_.Exception.Message) -ForegroundColor Red
  $script:exitCode = 1
} finally {
  Remove-WorkClone
}
exit $script:exitCode
