param(
  [string]$Version = '',
  [string]$OutDir = '',
  [switch]$SkipRustBuild
)

$ErrorActionPreference = 'Stop'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

if (-not $Version) {
  $pkg = Get-Content (Join-Path $RepoRoot 'package.json') -Raw | ConvertFrom-Json
  $Version = [string]$pkg.version
}
if (-not $OutDir) {
  $OutDir = Join-Path $env:TEMP "nion-release-v$Version"
}

$StageParent = Join-Path $OutDir 'stage'
$StageDir = Join-Path $StageParent 'Nion'
$DistDir = Join-Path $OutDir 'dist'

Write-Host "==> Preparing Nion v$Version release in $OutDir"

if (Test-Path $StageParent) { Remove-Item -Recurse -Force $StageParent }
New-Item -ItemType Directory -Force -Path $StageDir, $DistDir | Out-Null

# 1. Resolve fresh release baijing.exe
$ReleaseExe = Join-Path $RepoRoot 'shell-rust\target\release\baijing.exe'
if (-not $SkipRustBuild) {
  Push-Location (Join-Path $RepoRoot 'shell-rust')
  try {
    cargo build --release
    if ($LASTEXITCODE -ne 0) { throw 'cargo build --release failed' }
  } finally {
    Pop-Location
  }
}
if (-not (Test-Path $ReleaseExe)) {
  $ReleaseExe = Join-Path $RepoRoot 'baijing.exe'
}
if (-not (Test-Path $ReleaseExe)) { throw 'Missing release baijing.exe' }

# Verify PE subsystem == 2 (Windows GUI, zero black console window)
$bytes = [System.IO.File]::ReadAllBytes($ReleaseExe)
$peOffset = [BitConverter]::ToInt32($bytes, 0x3C)
$subsystem = [BitConverter]::ToUInt16($bytes, $peOffset + 24 + 68)
if ($subsystem -ne 2) { throw "Expected PE_SUBSYSTEM=2 (GUI), got $subsystem" }
Write-Host "    Verified PE_SUBSYSTEM=$subsystem (no black console)"

Copy-Item $ReleaseExe (Join-Path $StageDir 'baijing.exe') -Force

# 2. Bundle bun.exe & lazy-started Codeg engine
foreach ($bin in @('bun.exe', 'package.json', 'bun.lock', 'bunfig.toml', 'tsconfig.json', 'README.md', 'AGENTS.md')) {
  $src = Join-Path $RepoRoot $bin
  if (Test-Path $src) { Copy-Item $src (Join-Path $StageDir $bin) -Force }
}

$EngineDst = Join-Path $StageDir 'engine'
New-Item -ItemType Directory -Force -Path $EngineDst | Out-Null
foreach ($ef in @('codeg-server.exe', 'LICENSE', 'README.md')) {
  $src = Join-Path $RepoRoot "engine\$ef"
  if (Test-Path $src) { Copy-Item $src (Join-Path $EngineDst $ef) -Force }
}

# 3. Copy sanitized core/ and grow/ (strip tests, backups, secrets, personal ECHO.md)
function Copy-SanitizedTree {
  param([string]$SrcRoot, [string]$DstRoot)
  $files = Get-ChildItem -Path $SrcRoot -Recurse -File
  foreach ($f in $files) {
    $rel = $f.FullName.Substring($SrcRoot.Length).TrimStart('\')
    if ($rel -match '\.(test|spec)\.[cm]?tsx?$' -or $rel -match '\.bak$' -or $rel -match '(^|\\)node_modules(\\|$)') {
      continue
    }
    $target = Join-Path $DstRoot $rel
    $parent = Split-Path $target -Parent
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    Copy-Item $f.FullName $target -Force
  }
}

Write-Host '==> Copying sanitized core/ and grow/ ...'
Copy-SanitizedTree (Join-Path $RepoRoot 'core') (Join-Path $StageDir 'core')
Copy-SanitizedTree (Join-Path $RepoRoot 'grow') (Join-Path $StageDir 'grow')

# Replace ECHO.md with clean empty public template (zero personal memory leakage!)
$CleanEcho = @"
# ECHO — Nion 长期记忆

<!-- 由 Nion 增量记忆引擎维护，请保留条目末尾的 id 注释以便精准更新与撤销 -->

## 核心规矩

## 踩坑纠错

## 个人偏好

## 项目与事实
"@
$EchoDir = Join-Path $StageDir 'grow\memory'
New-Item -ItemType Directory -Force -Path $EchoDir | Out-Null
[System.IO.File]::WriteAllText((Join-Path $EchoDir 'ECHO.md'), $CleanEcho, (New-Object System.Text.UTF8Encoding($false)))

# 4. Copy node_modules cleanly via robocopy (fast + reliable on Windows)
Write-Host '==> Copying node_modules/ ...'
$NmDst = Join-Path $StageDir 'node_modules'
$rcOut = robocopy (Join-Path $RepoRoot 'node_modules') $NmDst /E /NFL /NDL /NJH /NJS /NP /R:2 /W:1
if ($LASTEXITCODE -ge 8) { throw "robocopy node_modules failed with exit code $LASTEXITCODE" }

# 5. Pre-build clean production UI bundle into data/build-live/ (excluding .map files, zero user DB/config!)
Write-Host '==> Pre-building production UI bundle (data/build-live) ...'
$LiveBuildSrc = Join-Path $RepoRoot 'data\build-live'
$LiveBuildDst = Join-Path $StageDir 'data\build-live'
if (Test-Path (Join-Path $LiveBuildSrc 'assets\main.js')) {
  New-Item -ItemType Directory -Force -Path $LiveBuildDst | Out-Null
  $bFiles = Get-ChildItem -Path $LiveBuildSrc -Recurse -File
  foreach ($bf in $bFiles) {
    if ($bf.Name -like '*.map') { continue }
    $rel = $bf.FullName.Substring($LiveBuildSrc.Length).TrimStart('\')
    $target = Join-Path $LiveBuildDst $rel
    $parent = Split-Path $target -Parent
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    Copy-Item $bf.FullName $target -Force
  }
}

# Hard privacy assertion: zero secrets / personal databases allowed in staging!
foreach ($forbidden in @('data\config.json', 'data\store.db', 'data\snapshots.db', 'data\collections.db', 'data\blobs')) {
  if (Test-Path (Join-Path $StageDir $forbidden)) {
    throw "PRIVACY GUARD VIOLATION: found forbidden file $forbidden in release stage!"
  }
}
$echoContent = Get-Content (Join-Path $StageDir 'grow\memory\ECHO.md') -Raw
if ($echoContent -match 'id:e_') {
  throw 'PRIVACY GUARD VIOLATION: personal ECHO.md entry detected in release stage!'
}
Write-Host '    Privacy guard passed (zero config/DB/personal ECHO entries).'

# 6. Build Portable ZIP
$ZipPath = Join-Path $DistDir "Nion-v$Version-win-x64-Portable.zip"
if (Test-Path $ZipPath) { Remove-Item -Force $ZipPath }
Write-Host "==> Building Portable ZIP: $ZipPath"
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory(
  $StageDir,
  $ZipPath,
  [System.IO.Compression.CompressionLevel]::Optimal,
  $true
)

# 7. Build Windows NSIS Setup Installer (.exe)
$Makensis = @(
  "$env:LOCALAPPDATA\tauri\NSIS\makensis.exe",
  'C:\Program Files (x86)\NSIS\makensis.exe',
  'C:\Program Files\NSIS\makensis.exe'
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $Makensis) { throw 'makensis.exe not found!' }

$SetupPath = Join-Path $DistDir "Nion-v$Version-win-x64-Setup.exe"
if (Test-Path $SetupPath) { Remove-Item -Force $SetupPath }

# Write UTF-8 with BOM copy of .nsi so NSIS 3.x Unicode parses Chinese labels cleanly
$NsiSrc = Join-Path $RepoRoot 'scripts\nion-installer.nsi'
$NsiBom = Join-Path $OutDir 'nion-installer-utf8bom.nsi'
$nsiText = [System.IO.File]::ReadAllText($NsiSrc, [System.Text.Encoding]::UTF8)
[System.IO.File]::WriteAllText($NsiBom, $nsiText, (New-Object System.Text.UTF8Encoding($true)))

$IconFile = Join-Path $RepoRoot 'shell-rust\icons\icon.ico'
Write-Host "==> Building NSIS Windows Installer: $SetupPath"
& $Makensis /V2 "/DAPP_VERSION=$Version" "/DSTAGE_DIR=$StageDir" "/DOUT_FILE=$SetupPath" "/DICON_FILE=$IconFile" $NsiBom
if ($LASTEXITCODE -ne 0) { throw "makensis failed with exit code $LASTEXITCODE" }

# 8. Generate SHA256SUMS.txt
$SumsPath = Join-Path $DistDir 'SHA256SUMS.txt'
$sumLines = @()
foreach ($artifact in @($SetupPath, $ZipPath)) {
  $h = (Get-FileHash -Algorithm SHA256 -Path $artifact).Hash.ToLowerInvariant()
  $name = Split-Path $artifact -Leaf
  $sizeMb = [math]::Round((Get-Item $artifact).Length / 1MB, 2)
  $sumLines += "$h  $name"
  Write-Host "    READY: $name ($sizeMb MB) SHA256=$h"
}
[System.IO.File]::WriteAllText($SumsPath, ($sumLines -join "`n") + "`n", (New-Object System.Text.UTF8Encoding($false)))
Write-Host "==> Release v$Version artifacts complete in $DistDir"
