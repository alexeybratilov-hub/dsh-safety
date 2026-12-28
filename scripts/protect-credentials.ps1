[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$InputPath,
  [Parameter(Mandatory = $true)][string]$OutputPath
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$entropy = [Text.Encoding]::UTF8.GetBytes('DSH-Safety|credentials|v1')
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
Write-Output 'CREDENTIALS_PROTECTED'
