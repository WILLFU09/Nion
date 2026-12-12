$ErrorActionPreference = "Stop"
$shellDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$repoRoot = Split-Path -Parent $shellDir

$bunCandidates = @(
    (Join-Path $repoRoot "bun.exe"),
    (Join-Path $env:USERPROFILE ".bun\bin\bun.exe"),
    (Get-Command bun.exe -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source -ErrorAction SilentlyContinue)
) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) }
$bunSrc = $bunCandidates | Select-Object -First 1
if (-not $bunSrc) { throw "bun.exe not found in the repository, user Bun directory, or PATH." }

Push-Location $shellDir
try {
    Write-Host "[BAIJING] Building release binary..."
    cargo build --release
    if ($LASTEXITCODE -ne 0) { throw "cargo build --release failed with exit code $LASTEXITCODE" }

    $releaseDir = Join-Path $shellDir "target\release"
    $exePath = Join-Path $releaseDir "baijing.exe"
    if (-not (Test-Path $exePath)) { throw "Missing release binary at $exePath" }

    $bunDst = Join-Path $releaseDir "bun.exe"
    Copy-Item -LiteralPath $bunSrc -Destination $bunDst -Force
    Write-Host "[BAIJING] Bundled bun.exe -> $bunDst"

    Write-Host "[BAIJING] Release ready: $exePath"
} finally {
    Pop-Location
}
