$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$Build = Join-Path $Root "build"

if (-not (Test-Path (Join-Path $Build "lumen_sim.exe"))) {
    & (Join-Path $PSScriptRoot "verify.ps1")
}

& (Join-Path $Build "lumen_sim.exe") `
    (Join-Path $Root "scenarios/05_continuous_space.sim") --ascii
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$NativeEditor = Join-Path $Build "lumen_editor_native.exe"
$PortableEditor = Join-Path $Build "lumen_editor.exe"
if (Test-Path $NativeEditor) {
    Start-Process -FilePath $NativeEditor
} else {
    & $PortableEditor
}
