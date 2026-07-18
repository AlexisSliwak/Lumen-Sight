param(
    [ValidateSet("Debug", "Release")]
    [string]$Configuration = "Debug"
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$Build = Join-Path $Root "build"

$generatorArgs = @()
if ((Get-Command g++ -ErrorAction SilentlyContinue) -and
    (Get-Command mingw32-make -ErrorAction SilentlyContinue)) {
    $generatorArgs = @("-G", "MinGW Makefiles")
}

& cmake -S $Root -B $Build @generatorArgs "-DCMAKE_BUILD_TYPE=$Configuration"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& cmake --build $Build -j 4
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

if ((Get-Command g++ -ErrorAction SilentlyContinue) -and
    (Get-Command objdump -ErrorAction SilentlyContinue)) {
    $RuntimePattern = "libstdc\+\+-6\.dll|libgcc_s_.*\.dll|libwinpthread-1\.dll"
    Get-ChildItem -Path $Build -Filter "lumen*.exe" | ForEach-Object {
        $Dependencies = (& objdump -p $_.FullName | Select-String "DLL Name").Line
        if ($Dependencies -match $RuntimePattern) {
            throw "$($_.Name) still uses dynamic MinGW runtime DLLs; reconfigure with LUMEN_STATIC_MINGW_RUNTIME=ON."
        }
    }
}

& ctest --test-dir $Build --output-on-failure
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$Guide = Join-Path $Root "guide-site"
if (Get-Command npm -ErrorAction SilentlyContinue) {
    Push-Location $Guide
    try {
        & npm test
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally {
        Pop-Location
    }
} else {
    Write-Warning "npm was not found; static guide tests were skipped."
}

Write-Host "Light Engine verification passed." -ForegroundColor Green
exit 0
