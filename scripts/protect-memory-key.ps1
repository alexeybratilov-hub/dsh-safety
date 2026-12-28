[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$InputPath,
  [Parameter(Mandatory = $true)][string]$OutputPath
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$entropy = [Text.Encoding]::UTF8.GetBytes('DSH-Safety|memory-vault-key|v1')
$plain = [System.IO.File]::ReadAllBytes($InputPath)
$protected = [System.Security.Cryptography.ProtectedData]::Protect(
  $plain,
  $entropy,
  [System.Security.Cryptography.DataProtectionScope]::CurrentUser
)
$parent = Split-Path -Parent $OutputPath
if (-not (Test-Path -LiteralPath $parent)) {
  New-Item -ItemType Directory -Path $parent -Force | Out-Null
}
[System.IO.File]::WriteAllBytes($OutputPath, $protected)
Write-Output 'MEMORY_KEY_PROTECTED'
