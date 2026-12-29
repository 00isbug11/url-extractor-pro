# Builds the Chrome Web Store upload zip for URL Extractor Pro.
# Only runtime files are packaged: no docs (*.md) and no tests/ directory.
#
# Usage:  powershell -ExecutionPolicy Bypass -File .\build.ps1
# Output: dist\url-extractor-pro-<version>.zip

$ErrorActionPreference = 'Stop'

$src = $PSScriptRoot
$manifestPath = Join-Path $src 'manifest.json'

if (-not (Test-Path -LiteralPath $manifestPath)) {
    throw "manifest.json not found in $src"
}

$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $manifest.version
if (-not $version) { throw 'manifest.json has no version field' }

# Runtime files that must ship in the package.
# core.js is loaded by popup.html and is required at runtime.
$runtimeFiles = @(
    'manifest.json',
    'background.js',
    'core.js',
    'popup.html',
    'popup.js',
    'popup.css',
    'icon16.png',
    'icon32.png',
    'icon48.png',
    'icon128.png'
)

$missing = @()
$files = foreach ($name in $runtimeFiles) {
    $full = Join-Path $src $name
    if (-not (Test-Path -LiteralPath $full)) { $missing += $name; continue }
    $full
}
if ($missing.Count) {
    throw ("Missing required file(s): " + ($missing -join ', '))
}

# 输出到仓库内的 dist/，这样 CI 的 upload-artifact 在仓库根目录就能匹配到。
# dist/ 已列入 .gitignore，不会污染提交。
$dist = Join-Path $src 'dist'
if (-not (Test-Path -LiteralPath $dist)) {
    New-Item -ItemType Directory -Path $dist -Force | Out-Null
}

$dst = Join-Path $dist "url-extractor-pro-$version.zip"
if (Test-Path -LiteralPath $dst) { Remove-Item -LiteralPath $dst -Force }

Compress-Archive -LiteralPath $files -DestinationPath $dst -CompressionLevel Optimal

# Sanity check: docs and tests must not be inside the archive.
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead($dst)
try {
    $entries = $zip.Entries | ForEach-Object { $_.FullName }
} finally {
    $zip.Dispose()
}

$leaked = $entries | Where-Object { $_ -match '(^|/)tests/|\.md$' }
if ($leaked) {
    throw ("Package contains files that should be excluded: " + ($leaked -join ', '))
}

Write-Host ("Packed {0} files -> {1}" -f $entries.Count, $dst)
$entries | Sort-Object | ForEach-Object { Write-Host "  $_" }
