<#
.SYNOPSIS
  Stage 1 (Base) restore of a new DeepSeek Harness client from private RezervDSH.
  Restores ONLY the minimal working set: dsh-opencode-go provider + dsh-safety,
  dsh-plugin-valera and dsh-valera-admin-preset. Memory, secrets and all other
  settings/plugins are restored later by Valera on OpenCode Go via stage 2
  (dsh_safety action=restore-stage2), which waits until DSH closes.

.DESCRIPTION
  The repository is cloned/fetched into the persistent local mirror
  ~/Documents/DSH-Safety/github/mirrors/RezervDSH (needed by stage 2).
  A clean minimal profile is written with only the base bundles/dependencies.
  A marker state/stage1-restored.json is created on success.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\restore.ps1
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\restore.ps1 -PlanOnly
#>
[CmdletBinding()]
param(
  [string]$BackupRepoUrl = 'https://github.com/alexeybratilov-hub/RezervDSH.git',
  [string]$Branch = 'main',
  [string]$BackupRepoPath = '',
  [string]$DshHome = '',
  [string]$WorkspaceRoot = '',
  [string]$SafetyRoot = '',
  [string]$NodeExe = '',
  [string]$PnpmScript = '',
  [switch]$SkipDependencies,
  [switch]$OverwriteExisting,
  [switch]$AllowRunningDsh,
  [switch]$PlanOnly
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (-not $WorkspaceRoot) { $WorkspaceRoot = if ($env:DSH_SAFETY_WORKSPACE) { $env:DSH_SAFETY_WORKSPACE } else { Join-Path $env:USERPROFILE 'DSH\default-workspace' } }
if (-not $DshHome) { $DshHome = Join-Path $env:USERPROFILE '.dsh' }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$safetyRoot = $SafetyRoot
if (-not $safetyRoot) { $safetyRoot = Join-Path $env:USERPROFILE 'Documents\DSH-Safety' }
$preRoot = Join-Path $safetyRoot ('pre-restore\' + $stamp)
$baseIds = @('dsh-safety', 'dsh-plugin-valera', 'dsh-valera-admin-preset')
$script:nodeExe = $NodeExe
$script:pnpmScript = $PnpmScript
$script:backedFiles = 0
$script:backedDirs = 0
$script:installErrors = @()
$script:installWarnings = @()

function Write-Step([string]$message) { Write-Host ('[DSH restore base] ' + $message) }
function Write-Warn([string]$message) { Write-Host ('[DSH restore base] WARN: ' + $message) -ForegroundColor Yellow }
function Assert-SafeRepoRelative([string]$relative) {
  if ([string]::IsNullOrWhiteSpace($relative)) { throw 'пустой путь в манифесте' }
  $rel = $relative.Replace('\', '/')
  if ($rel.StartsWith('/') -or $rel -match '^[A-Za-z]:' -or $rel.Contains(':') -or $rel -match '(^|/)\.\.(/|$)' -or $rel -match '(^|/)\.(/|$)') { throw ('недопустимый путь в манифесте: ' + $relative) }
  $full = [IO.Path]::GetFullPath((Join-Path $script:repoRoot ($rel.Replace('/', '\'))))
  $prefix = $script:repoRoot.TrimEnd('\') + '\'
  if (-not $full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw ('путь выходит за пределы резерва: ' + $relative) }
  return $full
}
function Get-RelativeToRepo([string]$full) { return $full.Substring($script:repoRoot.Length).TrimStart('\').Replace('\', '/') }
function Add-BackupCopy([string]$source, [string]$category, [string]$relative) {
  $dest = Join-Path (Join-Path $preRoot $category) $relative
  $parent = Split-Path -Parent $dest
  if ($parent) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  Copy-Item -LiteralPath $source -Destination $dest -Force
  $script:backedFiles++
}
function Invoke-GitWithOptionalToken([string[]]$gitArgs) {
  $git = Get-Command git -ErrorAction SilentlyContinue
  if (-not $git) { throw 'git не найден в PATH. Установите Git for Windows.' }
  $token = $env:GH_TOKEN
  if (-not $token) { $token = $env:GITHUB_TOKEN }
  $keys = @('GIT_CONFIG_COUNT','GIT_CONFIG_KEY_0','GIT_CONFIG_VALUE_0')
  $old = @{}
  foreach ($k in $keys) { $old[$k] = [Environment]::GetEnvironmentVariable($k, 'Process') }
  try {
    if ($token) {
      $basic = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes('x-access-token:' + $token))
      [Environment]::SetEnvironmentVariable('GIT_CONFIG_COUNT', '1', 'Process')
      [Environment]::SetEnvironmentVariable('GIT_CONFIG_KEY_0', 'http.https://github.com/.extraheader', 'Process')
      [Environment]::SetEnvironmentVariable('GIT_CONFIG_VALUE_0', 'AUTHORIZATION: basic ' + $basic, 'Process')
    }
    & git @gitArgs
    return $LASTEXITCODE
  } finally {
    foreach ($k in $keys) {
      if ($null -eq $old[$k]) { Remove-Item -Path ('Env:' + $k) -ErrorAction SilentlyContinue }
      else { [Environment]::SetEnvironmentVariable($k, $old[$k], 'Process') }
    }
  }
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
    try { New-Item -ItemType Junction -Path $link -Target $target | Out-Null; $created++ } catch { Write-Warn ('не удалось создать junction ' + $link + ': ' + $_.Exception.Message) }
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
  $bases += @((Join-Path $env:USERPROFILE 'DSharness'), (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'), (Join-Path $env:LOCALAPPDATA 'Programs\DSharness'), 'C:\Program Files\DeepSeek Harness')
  $programs = Join-Path $env:LOCALAPPDATA 'Programs'
  if (Test-Path -LiteralPath $programs) { foreach ($dir in @(Get-ChildItem -LiteralPath $programs -Directory -ErrorAction SilentlyContinue)) { if ($dir.Name -match 'deepseek|harness|dsh') { $bases += $dir.FullName } } }
  foreach ($base in $bases) {
    $rt = Join-Path $base 'resources\runtime\primary-runtime'
    $node = Join-Path $rt 'dependencies\node\bin\node.exe'
    $pnpm = Join-Path $rt 'dependencies\pnpm\bin\pnpm.cjs'
    if ((Test-Path -LiteralPath $node -PathType Leaf) -and (Test-Path -LiteralPath $pnpm -PathType Leaf)) { $script:nodeExe = $node; $script:pnpmScript = $pnpm; return $true }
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
  if (-not $PlanOnly -and -not $AllowRunningDsh -and @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue).Count -gt 0) { throw 'DeepSeek Harness запущен. Полностью закройте DSH и повторите этап 1 (профиль не должен быть занят).' }
  $mirrorDir = Join-Path $safetyRoot 'github\mirrors\RezervDSH'
  if ($BackupRepoPath) {
    if (-not (Test-Path -LiteralPath $BackupRepoPath -PathType Container)) { throw ('не найден локальный путь резерва: ' + $BackupRepoPath) }
    $script:repoRoot = (Resolve-Path -LiteralPath $BackupRepoPath).Path.TrimEnd('\')
    Write-Step ('использую локальную копию резерва: ' + $script:repoRoot)
  } else {
    $needClone = -not (Test-Path -LiteralPath (Join-Path $mirrorDir 'manifest.json') -PathType Leaf)
    if ($needClone) {
      $parent = Split-Path -Parent $mirrorDir
      New-Item -ItemType Directory -Path $parent -Force | Out-Null
      if (Test-Path -LiteralPath $mirrorDir) { Remove-Item -LiteralPath $mirrorDir -Recurse -Force -ErrorAction SilentlyContinue }
      Write-Step ('клонирую приватный RezervDSH в постоянный mirror: ' + $mirrorDir)
      $code = Invoke-GitWithOptionalToken @('clone', '--depth', '1', '--branch', $Branch, $BackupRepoUrl, $mirrorDir)
      if ($code -ne 0) { throw 'не удалось склонировать приватный RezervDSH. Войдите в GitHub (Git Credential Manager) или задайте GH_TOKEN; репозиторий должен быть доступен аккаунту.' }
    } else {
      Write-Step ('обновляю постоянный mirror RezervDSH: ' + $mirrorDir)
      $code = Invoke-GitWithOptionalToken @('-C', $mirrorDir, 'fetch', '--depth', '1', 'origin', $Branch)
      if ($code -ne 0) { throw 'не удалось обновить приватный RezervDSH (проверьте доступ GitHub).' }
      $reset = Invoke-GitWithOptionalToken @('-C', $mirrorDir, 'reset', '--hard', 'FETCH_HEAD')
      if ($reset -ne 0) { throw 'не удалось переключить постоянный mirror RezervDSH на FETCH_HEAD.' }
      $clean = Invoke-GitWithOptionalToken @('-C', $mirrorDir, 'clean', '-fdx')
      if ($clean -ne 0) { throw 'не удалось очистить постоянный mirror RezervDSH.' }
    }
    $script:repoRoot = (Resolve-Path -LiteralPath $mirrorDir).Path.TrimEnd('\')
  }

  Write-Step 'проверяю манифест и SHA-256 файлов RezervDSH...'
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
      if ((Get-FileHash -Algorithm SHA256 -LiteralPath $full).Hash.ToUpperInvariant() -ne ([string]$entry.sha256).ToUpperInvariant()) { throw ('SHA-256 не совпал: ' + $rel) }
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
    if ((Get-FileHash -Algorithm SHA256 -LiteralPath $full).Hash.ToUpperInvariant() -ne ([string]$entry.sha256).ToUpperInvariant()) { throw ('SHA-256 не совпал: ' + $rel) }
    if (-not $listed.Add($rel)) { throw ('дубль пути в манифесте: ' + $rel) }
    $verified++
  }
  $expectedTotal = [int]$manifest.totals.files
  if ($verified -ne $expectedTotal) { throw ('манифест заявляет файлов ' + $expectedTotal + ', проверено ' + $verified) }
  Write-Step ('SHA-256 подтверждён для ' + $verified + ' файлов.')

  $profileName = [string]$manifest.repository.profile
  if (-not $profileName) { $profileName = [string]$manifest.profile }
  if (-not $profileName) { $profileName = 'desktop' }
  $basePlugins = @($manifest.plugins | Where-Object { $baseIds -contains [string]$_.id })
  foreach ($id in $baseIds) { if (-not ($basePlugins | Where-Object { [string]$_.id -eq $id })) { throw ('в резерве отсутствует обязательный базовый плагин: ' + $id) } }
  $settingsMap = @{}
  foreach ($entry in @($manifest.settings.files)) { $settingsMap[[string]$entry.path] = $true }
  foreach ($rel in @(('settings/profile/' + $profileName + '/package.json'), ('settings/profile/' + $profileName + '/cordis.patch.yml'))) { if (-not $settingsMap.ContainsKey($rel)) { throw ('в резерве нет обязательного файла настроек: ' + $rel) } }

  if ($PlanOnly) {
    Write-Host ''
    Write-Host 'DSH-RESTORE BASE PLAN_OK (изменения не вносились)'
    Write-Host ('  Проверено SHA-256 файлов: ' + $verified)
    Write-Host ('  Базовые плагины: ' + (($basePlugins | ForEach-Object { [string]$_.id }) -join ', ') + ' -> ' + $WorkspaceRoot)
    Write-Host ('  Провайдер: dsh-opencode-go из полного package.json (profile ' + $profileName + ')')
    Write-Host ('  Постоянный mirror: ' + $script:repoRoot)
    Write-Host ('  Зависимости: ' + $(if ($SkipDependencies) { 'пропустить (-SkipDependencies)' } else { 'установить встроенным pnpm DSH (opencode-go + базовые плагины)' }))
    return
  }

  $driveQualifier = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($WorkspaceRoot))
  if (-not (Test-Path -LiteralPath $driveQualifier)) { throw ('целевой диск рабочей области недоступен: ' + $driveQualifier + '. Подготовьте диск D: или передайте -WorkspaceRoot.') }
  New-Item -ItemType Directory -Path $DshHome -Force | Out-Null
  New-Item -ItemType Directory -Path $WorkspaceRoot -Force | Out-Null

  $restoredPlugins = 0
  foreach ($plugin in $basePlugins) {
    $dir = ([string]$plugin.dir).Replace('\', '/').Trim('/')
    if (-not $dir -or $dir.Contains('..') -or $dir.Contains('/')) { $dir = [string]$plugin.id }
    if (-not $dir -or $dir -match '[\\/:]' -or $dir -eq '..') { throw ('недопустимый каталог плагина в манифесте: ' + [string]$plugin.dir) }
    $source = Join-Path (Join-Path $script:repoRoot 'plugins') $dir
    if (-not (Test-Path -LiteralPath $source -PathType Container)) { throw ('нет каталога плагина в резерве: ' + $dir) }
    $dest = Join-Path $WorkspaceRoot $dir
    if (Test-Path -LiteralPath $dest) {
      if (-not $OverwriteExisting) { throw ('каталог базового плагина уже существует: ' + $dest + '. Для чистого этапа 1 уберите его или укажите -OverwriteExisting.') }
      $backupDest = Join-Path (Join-Path $preRoot 'workspace') $dir
      $backupParent = Split-Path -Parent $backupDest
      if ($backupParent) { New-Item -ItemType Directory -Path $backupParent -Force | Out-Null }
      Move-Item -LiteralPath $dest -Destination $backupDest -Force
      $script:backedDirs++
    }
    Copy-Item -LiteralPath $source -Destination $dest -Recurse -Force
    $restoredPlugins++
    Write-Step ('базовый плагин восстановлен: ' + $dir)
  }

  $fullPkgRel = 'settings/profile/' + $profileName + '/package.json'
  $fullPatchRel = 'settings/profile/' + $profileName + '/cordis.patch.yml'
  $fullPkg = Get-Content -Raw -Encoding UTF8 -LiteralPath (Assert-SafeRepoRelative $fullPkgRel) | ConvertFrom-Json
  $fullPatch = Get-Content -Raw -Encoding UTF8 -LiteralPath (Assert-SafeRepoRelative $fullPatchRel)
  $depNames = @('dsh-opencode-go', 'dsh-safety', 'dsh-plugin-valera', 'dsh-valera-admin-preset')
  $deps = [ordered]@{}
  foreach ($name in $depNames) {
    $prop = $fullPkg.dependencies.PSObject.Properties[$name]
    if (-not $prop) { throw ('в полном package.json профиля нет зависимости ' + $name) }
    if ($name -eq 'dsh-opencode-go') { $deps[$name] = [string]$prop.Value; continue }
    $pluginEntry = $basePlugins | Where-Object { [string]$_.id -eq $name } | Select-Object -First 1
    $linkDir = ([string]$pluginEntry.dir).Replace('\', '/').Trim('/')
    if (-not $linkDir) { $linkDir = $name }
    $deps[$name] = 'link:' + $WorkspaceRoot.TrimEnd('\').Replace('\', '/') + '/' + $linkDir
  }
  $bundles = @('@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-desktop-host', 'dsh-opencode-go', 'dsh-safety', 'dsh-plugin-valera', 'dsh-valera-admin-preset')
  $minimalPkg = [ordered]@{ name = 'dsh-profile-desktop'; private = $true; dependencies = $deps; dsh = [ordered]@{ profile = [ordered]@{ bundles = $bundles } } }
  $profileDir = Join-Path (Join-Path $DshHome 'profiles') $profileName
  New-Item -ItemType Directory -Path $profileDir -Force | Out-Null
  $modelMatch = [regex]::Match($fullPatch, "(?m)^- id: 'agent-default-model'[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*")
  if (-not $modelMatch.Success) { throw 'в cordis.patch.yml резерва не найден блок agent-default-model; этап 1 не может настроить провайдера opencode-go для Валеры.' }
  $modelBlock = $modelMatch.Value.TrimEnd() + "`n"
  $pkgPath = Join-Path $profileDir 'package.json'
  if (Test-Path -LiteralPath $pkgPath -PathType Leaf) { Add-BackupCopy $pkgPath 'dsh' ('profiles\' + $profileName + '\package.json') }
  [IO.File]::WriteAllText($pkgPath, ($minimalPkg | ConvertTo-Json -Depth 8), (New-Object Text.UTF8Encoding($false)))
  $patchPath = Join-Path $profileDir 'cordis.patch.yml'
  if (Test-Path -LiteralPath $patchPath -PathType Leaf) { Add-BackupCopy $patchPath 'dsh' ('profiles\' + $profileName + '\cordis.patch.yml') }
  [IO.File]::WriteAllText($patchPath, $modelBlock, (New-Object Text.UTF8Encoding($false)))
  $minimalCordis = Join-Path $profileDir 'cordis.yml'
  $cordisSource = Assert-SafeRepoRelative ('settings/profile/' + $profileName + '/cordis.yml')
  if (Test-Path -LiteralPath $cordisSource -PathType Leaf) { Copy-Item -LiteralPath $cordisSource -Destination $minimalCordis -Force } else { Set-Content -LiteralPath $minimalCordis -Value '[]' -Encoding UTF8 }
  $wsSource = Assert-SafeRepoRelative ('settings/profile/' + $profileName + '/pnpm-workspace.yaml')
  if (Test-Path -LiteralPath $wsSource -PathType Leaf) { Copy-Item -LiteralPath $wsSource -Destination (Join-Path $profileDir 'pnpm-workspace.yaml') -Force }
  Write-Step ('минимальный профиль записан: провайдер dsh-opencode-go + ' + $baseIds.Count + ' базовых плагина; полный package.json/настройки НЕ восстанавливались.')

  $linksBefore = Ensure-ProfileLinks $profileName
  Write-Step ('локальные junction-ссылки профиля: создано ' + $linksBefore)

  if ($SkipDependencies) {
    Write-Warn 'установка npm-зависимостей пропущена (-SkipDependencies); DSH может не запустить opencode-go/Валеру.'
  } else {
    try {
      if (-not (Find-DshRuntime)) { throw 'не найден встроенный runtime DSH (node.exe + pnpm.cjs). Установите DSH или укажите -NodeExe и -PnpmScript.' }
      Write-Step ('использую runtime DSH: ' + $script:nodeExe)
      Write-Step 'устанавливаю минимальные зависимости профиля (dsh-opencode-go + локальные базовые плагины)...'
      $code = Invoke-BundledPnpm $profileDir $false
      if ($code -ne 0) { $script:installErrors += ('pnpm install минимального профиля завершился с кодом ' + $code) }
      foreach ($plugin in $basePlugins) {
        $dir = ([string]$plugin.dir).Replace('\', '/').Trim('/')
        if (-not $dir -or $dir.Contains('..') -or $dir.Contains('/')) { $dir = [string]$plugin.id }
        $pluginDir = Join-Path $WorkspaceRoot $dir
        $pkg = $null
        try { $pkg = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $pluginDir 'package.json') | ConvertFrom-Json } catch { $script:installWarnings += ('package.json плагина не разобран: ' + $dir); continue }
        $hasDeps = ($pkg.dependencies -and @($pkg.dependencies.PSObject.Properties).Count -gt 0) -or ($pkg.optionalDependencies -and @($pkg.optionalDependencies.PSObject.Properties).Count -gt 0)
        if (-not $hasDeps) { continue }
        $frozen = Test-Path -LiteralPath (Join-Path $pluginDir 'pnpm-lock.yaml') -PathType Leaf
        Write-Step ('устанавливаю зависимости базового плагина ' + $dir + $(if ($frozen) { ' (frozen lockfile)' } else { '' }) + '...')
        $code = Invoke-BundledPnpm $pluginDir $frozen
        if ($code -ne 0) { $script:installErrors += ('pnpm install плагина ' + $dir + ' завершился с кодом ' + $code) }
      }
      $linksAfter = Ensure-ProfileLinks $profileName
      if ($linksAfter -gt 0) { Write-Step ('дополнительно создано junction-ссылок: ' + $linksAfter) }
    } catch { $script:installErrors += $_.Exception.Message }
  }

  Write-Host ''
  if ($script:installErrors.Count -eq 0) {
    $stateDir = Join-Path $safetyRoot 'state'
    New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
    $marker = [ordered]@{
      schemaVersion = 1; kind = 'dsh-stage1-restored'; createdAt = (Get-Date).ToString('o');
      repoPath = $script:repoRoot; profile = $profileName; workspaceRoot = $WorkspaceRoot; dshHome = $DshHome;
      basePlugins = $baseIds; provider = 'dsh-opencode-go'; next = 'Log in to OpenCode Go in DSH, then ask Valera to finish restore (dsh_safety action=restore-stage2).'
    }
    [IO.File]::WriteAllText((Join-Path $stateDir 'stage1-restored.json'), ($marker | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding($false)))
    Write-Host 'DSH-RESTORE_BASE OK'
  } else {
    Write-Host 'DSH-RESTORE_BASE PARTIAL'
  }
  Write-Host ('  Проверено SHA-256 файлов: ' + $verified)
  Write-Host ('  Базовых плагинов восстановлено: ' + $restoredPlugins + ' -> ' + $WorkspaceRoot)
  Write-Host ('  Минимальный профиль: ' + $profileDir + ' (только opencode-go + ' + ($baseIds -join ', ') + ')')
  Write-Host ('  Сохранено прежних файлов: ' + $script:backedFiles + '; каталогов: ' + $script:backedDirs + ' -> ' + $preRoot)
  Write-Host '  Дальше: 1) запустите DSH и войдите в OpenCode Go (провайдер dsh-opencode-go);'
  Write-Host '          2) в DSH попросите Валеру завершить восстановление — этап 2 подготовит память/секреты и полный профиль,'
  Write-Host '             затем закройте DSH: фоновый помощник применит всё (с pre-restore копией) и перезапустит DSH.'
  Write-Host '  Память и секреты в этап 1 не входят: их восстановит этап 2 из зашифрованного RezervDSH-Memory.'
  foreach ($w in $script:installWarnings) { Write-Host ('  WARN: ' + $w) -ForegroundColor Yellow }
  foreach ($e in $script:installErrors) { Write-Host ('  ERROR: ' + $e) -ForegroundColor Red }
  if ($script:installErrors.Count -gt 0) { exit 1 }
} catch {
  Write-Host ('RESTORE_BASE_FAIL ' + $_.Exception.Message) -ForegroundColor Red
  exit 1
}
