#requires -version 5.1
<#
    safeDoc 데스크톱 배포 폴더 조립기

    safeDoc.exe 와 내장 AI 엔진(llama.cpp), 모델(GGUF), 라이선스 고지를 폴더 하나로 모은다.
    받는 사람은 이 폴더에서 safeDoc.exe 만 더블클릭하면 된다.
    -Installer 를 주면 폴더 대신 설치 파일(release\safeDoc-v<버전>-setup.exe) 하나를 만든다.
    설치 파일에는 모델을 넣지 않으므로, 이때는 아래 모델 두 개가 없어도 된다.

    엔진과 모델은 저장소에 없다. 아래 세 파일을 미리 받아 둔다(해시를 대조한 뒤에만 쓴다).
        desktop\vendor\zip\llama-b13791-bin-win-cpu-x64.zip
        desktop\vendor\models\gemma-4-E2B-it-ollama-6dd7ac24.gguf
            (Ollama gemma4:e2b의 모델 파일. `ollama pull gemma4:e2b` 뒤
             %USERPROFILE%\.ollama\models\blobs\sha256-6dd7ac24... 를 이 이름으로 복사한다)
        desktop\vendor\models\mtp-gemma-4-E2B-it.gguf    (초안 모델: 생성 속도를 약 2배로 높인다)

    사용:
        npm run package:desktop                  빌드 후 조립
        npm run package:desktop -- -SkipBuild    기존 빌드 사용
        npm run package:installer                설치 파일 만들기 (NSIS 3 필요)
#>
[CmdletBinding()]
param(
    [switch] $SkipBuild,
    [switch] $Installer,
    [string] $OutDir = 'release'
)

$ErrorActionPreference = 'Stop'

$root = Split-Path $PSScriptRoot -Parent
Set-Location -LiteralPath $root

function Write-Step($text) { Write-Host ''; Write-Host "  $text" -ForegroundColor Cyan }
function Write-Ok($text)   { Write-Host "  [OK]   $text" -ForegroundColor Green }

# 배포처가 게시한 SHA-256. 모델 목록은 설치 파일과 함께 쓴다(desktop\models.json).
$engineZip = @{ Path = 'desktop\vendor\zip\llama-b13791-bin-win-cpu-x64.zip'
                Hash = '6a8ebb9ff26303a1d1516026c5b41f7d6db43658968a5edc743eacb748d2baf4'
                Url  = 'https://github.com/ggml-org/llama.cpp/releases/download/b13791/llama-b13791-bin-win-cpu-x64.zip' }
$modelSpec = 'desktop\models.json'
$models = @((Get-Content -LiteralPath $modelSpec -Raw -Encoding UTF8 | ConvertFrom-Json) |
    ForEach-Object { @{ Name = $_.name; Path = "desktop\vendor\models\$($_.name)"; Hash = $_.sha256; Url = $_.url } })
$vendor = @($engineZip) + $(if ($Installer) { @() } else { $models })

# llama-server 실행에 필요한 파일만 담는다 (외부 연결 도구 llama-connect.exe 등은 넣지 않는다)
$engineFiles = 'llama-server.exe', 'llama-server-impl.dll', 'llama-common.dll', 'llama.dll', 'mtmd.dll',
               'ggml.dll', 'ggml-base.dll', 'ggml-cpu-*.dll', 'libomp.dll'
$runtimeFiles = 'msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll'

# ---------- 1. 엔진·모델 확인 ----------
Write-Step '엔진과 모델 확인'
foreach ($v in $vendor) {
    if (-not (Test-Path -LiteralPath $v.Path -PathType Leaf)) { throw "$($v.Path) 이 없습니다. 받을 곳: $($v.Url)" }
    if ((Get-FileHash -LiteralPath $v.Path -Algorithm SHA256).Hash -ne $v.Hash) { throw "$($v.Path) 의 해시가 게시된 값과 다릅니다. 다시 받으십시오." }
    Write-Ok $v.Path
}
# 깨끗한 PC에는 Visual C++ 런타임이 없을 수 있어 엔진 옆에 함께 둔다
$crt = Get-ChildItem -Path "$env:ProgramFiles\Microsoft Visual Studio\*\*\VC\Redist\MSVC\*\x64\Microsoft.VC*.CRT" -Directory -ErrorAction SilentlyContinue |
    Sort-Object FullName | Select-Object -Last 1
if (-not $crt) { throw 'Visual C++ 재배포 파일을 찾지 못했습니다. Visual Studio의 C++ 빌드 도구를 설치하십시오.' }

# ---------- 2. 빌드 ----------
if (-not $SkipBuild) {
    Write-Step '화면 빌드'
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw "화면 빌드 실패 (exit $LASTEXITCODE)" }
    Write-Step '데스크톱 빌드'
    # 실행 파일의 오류 위치 정보에 이 PC의 사용자 이름과 경로가 남지 않게 한다 (빈칸이 든 경로도 되도록 0x1F로 나눈다)
    $cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
    $env:CARGO_ENCODED_RUSTFLAGS = @("--remap-path-prefix=$cargoHome=cargo", "--remap-path-prefix=$root=safeDoc") -join [char]0x1F
    # cargo-tauri 없이도 빌드되도록 배포용 기능을 직접 켠다
    & cargo build --release --manifest-path desktop\Cargo.toml --features tauri/custom-protocol
    $env:CARGO_ENCODED_RUSTFLAGS = $null
    if ($LASTEXITCODE -ne 0) { throw "데스크톱 빌드 실패 (exit $LASTEXITCODE)" }
}
$exe = 'desktop\target\release\safedoc.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "$exe 이 없습니다. -SkipBuild 없이 다시 실행하십시오." }

# ---------- 3. 폴더 구성 ----------
Write-Step '폴더 구성'
$version = (Get-Content -LiteralPath 'package.json' -Raw | ConvertFrom-Json).version
$stage = Join-Path $root $(if ($Installer) { 'desktop\target\installer\app' } else { Join-Path $OutDir "safeDoc-v$version-desktop" })
if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
foreach ($d in @('engine', 'licenses') + $(if ($Installer) { @() } else { 'models' })) { New-Item -ItemType Directory -Path (Join-Path $stage $d) -Force | Out-Null }

Copy-Item -LiteralPath $exe -Destination (Join-Path $stage 'safeDoc.exe')
Copy-Item -LiteralPath 'desktop\사용법.txt' -Destination $stage
Copy-Item -Path 'desktop\licenses\*' -Destination (Join-Path $stage 'licenses')
if (-not $Installer) { foreach ($m in $models) { Copy-Item -LiteralPath $m.Path -Destination (Join-Path $stage 'models') } }

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead((Join-Path $root $engineZip.Path))
try {
    foreach ($pattern in $engineFiles) {
        $entries = @($zip.Entries | Where-Object { $_.Name -like $pattern })
        if ($entries.Count -eq 0) { throw "엔진 압축 파일에 $pattern 이 없습니다." }
        foreach ($e in $entries) { [IO.Compression.ZipFileExtensions]::ExtractToFile($e, (Join-Path $stage "engine\$($e.Name)")) }
    }
    $license = $zip.Entries | Where-Object { $_.Name -eq 'LICENSE-LLVM-OpenMP' }
    [IO.Compression.ZipFileExtensions]::ExtractToFile($license, (Join-Path $stage 'licenses\LLVM-OpenMP.txt'))
} finally { $zip.Dispose() }
foreach ($f in $runtimeFiles) { Copy-Item -LiteralPath (Join-Path $crt.FullName $f) -Destination (Join-Path $stage 'engine') }

if ($Installer) {
    Write-Step '설치 파일 만들기'
    $makensis = @(Get-Command makensis.exe -ErrorAction SilentlyContinue | ForEach-Object Source) +
        @(Get-ChildItem -Path "$env:LOCALAPPDATA\tauri\NSIS*\makensis.exe", "${env:ProgramFiles(x86)}\NSIS\makensis.exe" -ErrorAction SilentlyContinue | ForEach-Object FullName) |
        Select-Object -First 1
    if (-not $makensis) { throw 'NSIS 3(makensis.exe)을 찾지 못했습니다. https://nsis.sourceforge.io 에서 설치하십시오.' }

    # 제거할 때는 설치한 파일만 이름을 대고 지운다. 그 목록을 여기서 만든다.
    $lists = Split-Path $stage -Parent
    $relative = @(Get-ChildItem -LiteralPath $stage -File -Recurse | ForEach-Object { $_.FullName.Substring($stage.Length + 1) })
    $lines = @('!macro RemoveProgramFiles') + @($relative | ForEach-Object { "  Delete `"`$INSTDIR\$_`"" }) +
        @('  RMDir "$INSTDIR\engine"', '  RMDir "$INSTDIR\licenses"', '!macroend', '!macro RemoveModelFiles') +
        @($models | ForEach-Object { "  Delete `"`$INSTDIR\models\$($_.Name)`""; "  Delete `"`$INSTDIR\models\$($_.Name).part`"" }) +
        @('  RMDir "$INSTDIR\models"', '!macroend')
    $lines | Out-File -LiteralPath (Join-Path $lists 'files.nsh') -Encoding utf8

    New-Item -ItemType Directory -Path (Join-Path $root $OutDir) -Force | Out-Null
    $setup = Join-Path $root (Join-Path $OutDir "safeDoc-v$version-setup.exe")
    & $makensis /V2 /WX /INPUTCHARSET UTF8 "/DVERSION=$version" "/DSTAGE=$stage" "/DLISTS=$lists" "/DOUTFILE=$setup" `
        "/DHELPER=$root\desktop\target\release\model-setup.exe" "/DMODEL_SPEC=$root\$modelSpec" desktop\installer.nsi
    if ($LASTEXITCODE -ne 0) { throw "설치 파일 만들기 실패 (exit $LASTEXITCODE)" }
    Write-Ok ("{0}  ({1:N1} MB)" -f $setup, ((Get-Item -LiteralPath $setup).Length / 1MB))
    Write-Ok "SHA-256 $((Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash.ToLower())"
    return
}

$size = (Get-ChildItem -LiteralPath $stage -File -Recurse | Measure-Object Length -Sum).Sum
Write-Ok ("{0}  ({1:N2} GB)" -f $stage, ($size / 1GB))
Write-Host ''
Write-Host '  새 PC에서: 폴더를 통째로 복사하거나 압축을 푼 뒤 safeDoc.exe 더블클릭'
Write-Host ''
