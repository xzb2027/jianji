#requires -Version 5.1
<#
简记 v2027.1.1 一键校验 / 测试 / 编译 / 打包脚本
用法：
  powershell -ExecutionPolicy Bypass -File .\build.ps1
  powershell -ExecutionPolicy Bypass -File .\build.ps1 -CheckOnly
  powershell -ExecutionPolicy Bypass -File .\build.ps1 -SkipTests -NoInstaller
#>
[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [switch]$SkipTests,
    [switch]$Frontend,
    [switch]$NoInstaller
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $Root

function Fail([string]$Message) {
    Write-Host "[失败] $Message" -ForegroundColor Red
    exit 1
}

function Info([string]$Message) {
    Write-Host "[简记] $Message" -ForegroundColor Cyan
}

function Step([string]$Message) {
    Write-Host ""
    Write-Host "== $Message ==" -ForegroundColor White
}

function Read-RootText([string]$RelativePath) {
    $full = Join-Path $Root $RelativePath
    if (-not (Test-Path -LiteralPath $full)) { Fail "缺少文件：$RelativePath" }
    return Get-Content -LiteralPath $full -Raw -Encoding UTF8
}

function Require-Tool([string]$Name, [string]$Hint) {
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $cmd) { Fail "找不到 $Name。$Hint" }
    return $cmd.Source
}

# ---------------- 1. 版本号与文件完整性检查 ----------------
Step '校验版本与必需文件'

$versionText = Read-RootText 'VERSION.txt'
$versionMatch = [regex]::Match($versionText, '(\d{4}\.\d+\.\d+)')
if (-not $versionMatch.Success) { Fail 'VERSION.txt 中找不到版本号（例如 2027.1.1）' }
$Version = $versionMatch.Groups[1].Value
Info "目标版本：$Version"

$versionChecks = @(
    @{ Path = 'src-tauri\tauri.conf.json'; Pattern = '"version"\s*:\s*"([^"]+)"' },
    @{ Path = 'src-tauri\Cargo.toml';     Pattern = '(?m)^\s*version\s*=\s*"([^"]+)"' },
    @{ Path = 'frontend\package.json';    Pattern = '"version"\s*:\s*"([^"]+)"' },
    @{ Path = 'frontend\entry-katex.js';  Pattern = "VERSION\s*=\s*'([^']+)'" },
    @{ Path = 'installer.nsi';            Pattern = '!define\s+APP_VERSION\s+"([^"]+)"' },
    @{ Path = 'src\app.js';               Pattern = '简记 v(\d{4}\.\d+\.\d+)' }
)

foreach ($check in $versionChecks) {
    $text = Read-RootText $check.Path
    $match = [regex]::Match($text, $check.Pattern)
    if (-not $match.Success) { Fail "无法从 $($check.Path) 读取版本号" }
    if ($match.Groups[1].Value -ne $Version) {
        Fail "版本号不一致：$($check.Path) = $($match.Groups[1].Value)，VERSION.txt = $Version"
    }
}
Info '版本号一致性检查通过（7 处）'

$requiredFiles = @(
    'README.md',
    '编译指南.md',
    'installer.nsi',
    'installer-assets\header.bmp',
    'installer-assets\welcome.bmp',
    'frontend\build.mjs',
    'frontend\entry.js',
    'frontend\entry-footnote.js',
    'frontend\entry-deflist.js',
    'frontend\entry-abbr.js',
    'frontend\entry-sub.js',
    'frontend\entry-sup.js',
    'frontend\entry-toc.js',
    'frontend\entry-katex.js',
    'frontend\package.json',
    'src\index.html',
    'src\app.js',
    'src\bundle.js',
    'src\styles.css',
    'src\render-view.css',
    'src\theme-boot.js',
    'src\tasklist.js',
    'src\render-worker.js',
    'src\vendor\md-footnote.min.js',
    'src\vendor\md-deflist.min.js',
    'src\vendor\md-abbr.min.js',
    'src\vendor\md-sub.min.js',
    'src\vendor\md-sup.min.js',
    'src\vendor\md-toc.min.js',
    'src\vendor\md-katex.min.js',
    'src\vendor\katex\katex.min.css',
    'src-tauri\Cargo.toml',
    'src-tauri\Cargo.lock',
    'src-tauri\tauri.conf.json',
    'src-tauri\src\main.rs',
    'src-tauri\icons\icon.ico',
    'src-tauri\.cargo\config.toml'
)
foreach ($file in $requiredFiles) {
    if (-not (Test-Path -LiteralPath (Join-Path $Root $file))) { Fail "缺少必需文件：$file" }
}
Info "必需文件检查通过（$($requiredFiles.Count) 项）"

if ($CheckOnly) {
    Info '仅检查模式，不执行构建。'
    exit 0
}

# ---------------- 2. 检查构建工具 ----------------
Step '检查构建工具'

$cargo = Require-Tool 'cargo' '请安装 Rust，并执行 rustup target add x86_64-pc-windows-gnu。'
Info "cargo: $cargo"

$makensis = $null
if (-not $NoInstaller) {
    $makensis = Require-Tool 'makensis' '请安装 NSIS 3 并把 makensis.exe 加入 PATH，或加 -NoInstaller 只编译绿色版。'
    Info "makensis: $makensis"
}

if (-not (Get-Command 'x86_64-w64-mingw32-gcc' -ErrorAction SilentlyContinue)) {
    Info '警告：PATH 中没有 x86_64-w64-mingw32-gcc；若 cargo build 报链接器错误，请安装 MinGW-w64。'
}

# ---------------- 3. 可选重建前端 ----------------
if ($Frontend) {
    Step '重建前端 bundle'
    $npm = Require-Tool 'npm' '重建前端需要 Node.js 20+ 与 npm。'
    Push-Location -LiteralPath (Join-Path $Root 'frontend')
    try {
        if (-not (Test-Path -LiteralPath 'node_modules')) {
            if (Test-Path -LiteralPath 'package-lock.json') {
                & $npm ci
            } else {
                & $npm install
            }
            if ($LASTEXITCODE -ne 0) { Fail 'npm 依赖安装失败' }
        }
        & $npm run build
        if ($LASTEXITCODE -ne 0) { Fail '前端打包失败' }
    } finally {
        Pop-Location
    }
}

# ---------------- 4. Rust 测试与编译 ----------------
Step '编译 Rust 后端'
# Windows GNU 工具链（proc-macro 链接与 windres 嵌入图标）无法处理中文路径：
# 源码在中文目录时，自动把 src-tauri 与 src 同步到同盘英文暂存目录再编译，dist 仍输出到原目录。
$buildSrcRoot = $Root
$targetDir = Join-Path $Root 'src-tauri\target'
if ($env:CARGO_TARGET_DIR) { $targetDir = $env:CARGO_TARGET_DIR }
if ($Root -match '[^\x00-\x7F]') {
    $asciiRoot = Join-Path ([System.IO.Path]::GetPathRoot($Root)) 'JianjiBuild'
    $buildSrcRoot = Join-Path $asciiRoot 'source'
    New-Item -ItemType Directory -Path $buildSrcRoot -Force | Out-Null
    if (-not $env:CARGO_TARGET_DIR) {
        $targetDir = Join-Path $asciiRoot 'cargo-target'
        $env:CARGO_TARGET_DIR = $targetDir
    }
    Info "源码路径含中文，改用英文暂存目录编译：$buildSrcRoot"
    foreach ($item in @(@{ Name = 'src-tauri'; Extra = @('/XD', 'target') }, @{ Name = 'src'; Extra = @() })) {
        $from = Join-Path $Root $item.Name
        $to = Join-Path $buildSrcRoot $item.Name
        & robocopy $from $to '/MIR' '/NFL' '/NDL' '/NJH' '/NJS' '/NP' @($item.Extra) | Out-Null
        if ($LASTEXITCODE -ge 8) { Fail "同步 $($item.Name) 到英文暂存目录失败（robocopy $LASTEXITCODE）" }
    }
}
Push-Location -LiteralPath (Join-Path $buildSrcRoot 'src-tauri')
try {
    if (-not $SkipTests) {
        Info 'cargo test'
        & $cargo test
        if ($LASTEXITCODE -ne 0) { Fail 'cargo test 未通过' }
    } else {
        Info '已跳过 cargo test（-SkipTests）'
    }

    Info 'cargo build --release --target x86_64-pc-windows-gnu'
    & $cargo build --release --target x86_64-pc-windows-gnu
    if ($LASTEXITCODE -ne 0) { Fail 'cargo build 未通过' }
} finally {
    Pop-Location
}

$releaseDir = Join-Path $targetDir 'x86_64-pc-windows-gnu\release'
$builtExe = Join-Path $releaseDir 'mdnote2.exe'
if (-not (Test-Path -LiteralPath $builtExe)) { Fail "未找到编译产物：$builtExe" }

# ---------------- 5. 组装绿色版 ----------------
Step '组装绿色版'
$distDir = Join-Path $Root 'dist'
$greenDir = Join-Path $distDir '绿色版'
New-Item -ItemType Directory -Path $greenDir -Force | Out-Null
Get-ChildItem -LiteralPath $greenDir -File -ErrorAction SilentlyContinue | Remove-Item -Force

try {
    Copy-Item -LiteralPath $builtExe -Destination (Join-Path $greenDir '简记.exe') -Force
    $loader = Join-Path $releaseDir 'WebView2Loader.dll'
    if (Test-Path -LiteralPath $loader) {
        Copy-Item -LiteralPath $loader -Destination (Join-Path $greenDir 'WebView2Loader.dll') -Force
    } else {
        Info '提示：release 目录没有 WebView2Loader.dll，绿色版只包含 exe。'
    }
} catch {
    Fail "写入绿色版失败（是否绿色版正在运行？）：$($_.Exception.Message)"
}
Info "绿色版：$greenDir"

# ---------------- 6. 生成安装包 ----------------
$installerPath = $null
if (-not $NoInstaller) {
    Step '生成 NSIS 安装包'
    # installer.nsi 从 src-tauri\target\x86_64-pc-windows-gnu\release 取 exe 与 DLL；
    # 中文路径暂存编译时产物在英文目标目录，这里先把绿色版同步到安装脚本约定的位置。
    $installerSrcDir = Join-Path $Root 'src-tauri\target\x86_64-pc-windows-gnu\release'
    New-Item -ItemType Directory -Path $installerSrcDir -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $greenDir '简记.exe') -Destination (Join-Path $installerSrcDir 'mdnote2.exe') -Force
    if (Test-Path -LiteralPath (Join-Path $greenDir 'WebView2Loader.dll')) {
        Copy-Item -LiteralPath (Join-Path $greenDir 'WebView2Loader.dll') -Destination (Join-Path $installerSrcDir 'WebView2Loader.dll') -Force
    }
    # installer.nsi 为 UTF-8，NSIS 3 需要显式指定输入编码，否则在中文系统会报 Bad text encoding
    & $makensis /INPUTCHARSET UTF8 /V2 (Join-Path $Root 'installer.nsi')
    if ($LASTEXITCODE -ne 0) { Fail 'makensis 编译安装包失败' }

    $builtInstaller = Join-Path $Root "简记_v${Version}_安装包.exe"
    if (-not (Test-Path -LiteralPath $builtInstaller)) { Fail "安装包未生成：$builtInstaller" }

    $installerPath = Join-Path $distDir "简记_v${Version}_安装包.exe"
    try {
        Move-Item -LiteralPath $builtInstaller -Destination $installerPath -Force
    } catch {
        Fail "移动安装包到 dist 失败：$($_.Exception.Message)"
    }
    Info "安装包：$installerPath"
}

# ---------------- 7. 完成 ----------------
Step '完成'
Info "版本：$Version"
Info '源码包交付时请排除 dist、src-tauri\target、src-tauri\gen 与 frontend\node_modules。'