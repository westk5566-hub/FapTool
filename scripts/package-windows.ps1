<#
.SYNOPSIS
  Builds Portable-Only Dual-Track Windows x64 packages for FapTool (No Setup Installer):
    1) Track 1 Core Hot-Update ZIP  (faptool-core-v<ver>.zip)             — app/ only (~2 MB)
    2) Track 2 Full Portable ZIP    (FapTool-v<ver>-win-x64-portable.zip) — full runtime + FapTool.exe + cloudflared.exe + portable.flag
    3) update-manifest.json         — Dual-Track update metadata with SHA-256 hashes & runtime_version
    4) SHA256SUMS.txt

.NOTES
  Runs on Windows x64 (local PowerShell or GitHub Actions `windows-latest` on your Private repo).
  User personal data is ALWAYS stored in `./data` and preserved across both Track 1 and Track 2 updates.
#>
param(
  [string]$NodeVersion = "22.14.0",
  [string]$CloudflaredVersion = "2026.12.2",
  [string]$ReleaseNotes = ""
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
$BuildDir = Join-Path $Root "release-build"
$StageDir = Join-Path $BuildDir "stage"
$ReleaseDir = Join-Path $Root "release"
$CacheDir = Join-Path $BuildDir "downloads"

# 1. Build clean server.cjs + web_ui + version.json bundle (with built-in privacy audit)
Push-Location $Root
try {
  npm run bundle
} finally {
  Pop-Location
}

$VersionMeta = Get-Content (Join-Path $BuildDir "app\version.json") -Raw | ConvertFrom-Json
$Version = [string]$VersionMeta.version
$RuntimeVersion = [string]$VersionMeta.runtime_version

Write-Host "=== FapTool Portable-Only Dual-Track Builder (v$Version / runtime r$RuntimeVersion) ===" -ForegroundColor Cyan

if (Test-Path $ReleaseDir) { Remove-Item -Recurse -Force $ReleaseDir }
New-Item -ItemType Directory -Force -Path $StageDir, $ReleaseDir, $CacheDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $StageDir "node"), (Join-Path $StageDir "bin") | Out-Null

# Copy clean app bundle
Copy-Item -Recurse -Force (Join-Path $BuildDir "app") (Join-Path $StageDir "app")

# 2. Build Track 1 Core Hot-Update ZIP (contains ONLY app/)
$CoreStage = Join-Path $BuildDir "core-stage"
if (Test-Path $CoreStage) { Remove-Item -Recurse -Force $CoreStage }
New-Item -ItemType Directory -Force -Path $CoreStage | Out-Null
Copy-Item -Recurse -Force (Join-Path $BuildDir "app") (Join-Path $CoreStage "app")

$CoreAssetName = "faptool-core-v$Version.zip"
$CoreZip = Join-Path $ReleaseDir $CoreAssetName
Write-Host "Creating Track 1 Core Hot-Update ZIP -> $CoreZip"
Compress-Archive -Path (Join-Path $CoreStage "app") -DestinationPath $CoreZip -CompressionLevel Optimal

# 3. Download pinned Node.js x64 portable runtime (only node.exe is needed!)
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$NodeZip = Join-Path $CacheDir "node-v$NodeVersion-win-x64.zip"
$NodeUrl = "https://nodejs.org/dist/v$NodeVersion/node-v$NodeVersion-win-x64.zip"
if (-not (Test-Path $NodeZip)) {
  Write-Host "Downloading Node.js v$NodeVersion (win-x64)..."
  Invoke-WebRequest -Uri $NodeUrl -OutFile $NodeZip -UseBasicParsing
}
$NodeExtract = Join-Path $CacheDir "node-extract"
if (Test-Path $NodeExtract) { Remove-Item -Recurse -Force $NodeExtract }
Expand-Archive -Path $NodeZip -DestinationPath $NodeExtract -Force
$NodeDest = Join-Path $StageDir "node\node.exe"
Copy-Item -Force (Join-Path $NodeExtract "node-v$NodeVersion-win-x64\node.exe") $NodeDest
if ((Get-Item $NodeDest).Length -lt 1000000) {
  throw "Downloaded node.exe appears corrupted or incomplete"
}

# 4. Download pinned cloudflared-windows-amd64.exe for zero-CLI One-Click External HTTPS Tunnel
$CfDest = Join-Path $StageDir "bin\cloudflared.exe"
$CfUrl = "https://github.com/cloudflare/cloudflared/releases/download/$CloudflaredVersion/cloudflared-windows-amd64.exe"
Write-Host "Downloading cloudflared v$CloudflaredVersion (win-x64)..."
Invoke-WebRequest -Uri $CfUrl -OutFile $CfDest -UseBasicParsing
if ((Get-Item $CfDest).Length -lt 1000000) {
  throw "Downloaded cloudflared.exe appears corrupted or incomplete"
}

# 5. Generate FapTool.ico from web_ui/icons/pwa-512x512.png using .NET System.Drawing
$IconPng = Join-Path $Root "web_ui\icons\pwa-512x512.png"
$IcoPath = Join-Path $BuildDir "FapTool.ico"
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap($IconPng)
$resized = New-Object System.Drawing.Bitmap($bmp, (New-Object System.Drawing.Size(256, 256)))
$msPng = New-Object System.IO.MemoryStream
$resized.Save($msPng, [System.Drawing.Imaging.ImageFormat]::Png)
$pngBytes = $msPng.ToArray()
$msPng.Dispose(); $resized.Dispose(); $bmp.Dispose()

$fsIco = [System.IO.File]::Open($IcoPath, [System.IO.FileMode]::Create)
$bw = New-Object System.IO.BinaryWriter($fsIco)
$bw.Write([UInt16]0); $bw.Write([UInt16]1); $bw.Write([UInt16]1)
$bw.Write([Byte]0); $bw.Write([Byte]0); $bw.Write([Byte]0); $bw.Write([Byte]0)
$bw.Write([UInt16]1); $bw.Write([UInt16]32)
$bw.Write([UInt32]$pngBytes.Length); $bw.Write([UInt32]22)
$bw.Write($pngBytes)
$bw.Close(); $fsIco.Close()

# 6. Compile native C# WinForms System Tray Launcher (FapTool.exe) via built-in .NET csc.exe
$CscCandidates = @(
  "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
  "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\csc.exe"
)
$CscExe = $CscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $CscExe) {
  throw "Could not find .NET Framework csc.exe to compile FapToolLauncher.cs"
}

$LauncherCs = Join-Path $Root "windows\FapToolLauncher.cs"
$LauncherExe = Join-Path $StageDir "FapTool.exe"
Write-Host "Compiling native System Tray launcher -> FapTool.exe..."
& $CscExe /nologo /target:winexe /optimize+ /win32icon:"$IcoPath" `
  /r:System.Windows.Forms.dll /r:System.Drawing.dll `
  /out:"$LauncherExe" "$LauncherCs"
if ($LASTEXITCODE -ne 0) {
  throw "csc.exe compilation failed with exit code $LASTEXITCODE"
}

# Copy documentation (do NOT pack portable.flag inside the ZIP so Track 2 updates pass protected-file checks;
# FapTool.exe sets FAPTOOL_PORTABLE=1 and auto-creates portable.flag on first launch while preserving existing ./data)
if (Test-Path (Join-Path $Root "FEATURES_AND_GUIDE.md")) {
  Copy-Item -Force (Join-Path $Root "FEATURES_AND_GUIDE.md") (Join-Path $StageDir "使用說明.md")
}

# 7. Build Track 2 Full Portable ZIP
$FullAssetName = "FapTool-v$Version-win-x64-portable.zip"
$FullZip = Join-Path $ReleaseDir $FullAssetName
Write-Host "Creating Track 2 Full Portable ZIP -> $FullZip"
Compress-Archive -Path (Join-Path $StageDir "*") -DestinationPath $FullZip -CompressionLevel Optimal

# 8. Generate update-manifest.json with exact SHA-256 checksums & sizes for Dual-Track updater
$CoreHash = (Get-FileHash -Path $CoreZip -Algorithm SHA256).Hash.ToLower()
$CoreSize = (Get-Item $CoreZip).Length
$FullHash = (Get-FileHash -Path $FullZip -Algorithm SHA256).Hash.ToLower()
$FullSize = (Get-Item $FullZip).Length

$ManifestObj = [ordered]@{
  version         = $Version
  runtime_version = $RuntimeVersion
  published_at    = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
  notes           = $ReleaseNotes
  core            = [ordered]@{
    asset_name = $CoreAssetName
    sha256     = $CoreHash
    size       = $CoreSize
  }
  full            = [ordered]@{
    asset_name = $FullAssetName
    sha256     = $FullHash
    size       = $FullSize
  }
}
$ManifestPath = Join-Path $ReleaseDir "update-manifest.json"
$ManifestJson = $ManifestObj | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText($ManifestPath, $ManifestJson, (New-Object System.Text.UTF8Encoding($false)))

# 9. Generate SHA256SUMS.txt
$Artifacts = Get-ChildItem -Path $ReleaseDir -File | Where-Object { $_.Extension -in ".zip", ".json" }
$HashLines = foreach ($f in $Artifacts) {
  $h = (Get-FileHash -Path $f.FullName -Algorithm SHA256).Hash.ToLower()
  "$h  $($f.Name)"
}
Set-Content -Path (Join-Path $ReleaseDir "SHA256SUMS.txt") -Value $HashLines -Encoding UTF8

Write-Host "=== Portable Dual-Track Build Complete! Release artifacts in: $ReleaseDir ===" -ForegroundColor Green
Get-ChildItem -Path $ReleaseDir | Format-Table Name, Length -AutoSize
