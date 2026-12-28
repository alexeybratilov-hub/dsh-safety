[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$InputPath
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$entropy = [Text.Encoding]::UTF8.GetBytes('DSH-Safety|memory-vault-key|v1')
$protected = [System.IO.File]::ReadAllBytes($InputPath)
$plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
  $protected,
  $entropy,
  [System.Security.Cryptography.DataProtectionScope]::CurrentUser
)
[Console]::Out.Write([Convert]::ToBase64String($plain))
