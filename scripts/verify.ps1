param(
    [ValidateSet("Debug", "Release")]
    [string]$Configuration = "Debug",
    [switch]$AcceptDownloads
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$Build = Join-Path $Root "build\managed\$($Configuration.ToLowerInvariant())"

function Invoke-Checked {
    param([scriptblock]$Command, [string]$Failure)
    & $Command
    if ($LASTEXITCODE -ne 0) {
        throw "$Failure (exit code $LASTEXITCODE)."
    }
}

try {
    Write-Warning (
        "verify.ps1 is a developer verification entry point. " +
        "The installed Lumen CLI does not contain or invoke this workflow.")

    Invoke-Checked {
        & (Join-Path $PSScriptRoot "activate.ps1") `
            -Configuration $Configuration `
            -BuildOnly `
            -AcceptDownloads:$AcceptDownloads
    } "Source activation failed"

    Invoke-Checked {
        & cmake --build $Build --config $Configuration `
            --target lumen_checks --parallel
    } "Native verification targets failed to build"
    Invoke-Checked {
        & ctest --test-dir $Build -C $Configuration --output-on-failure
    } "Native or scenario tests failed"

    Invoke-Checked { & npm run typecheck --prefix $Root } "CLI typecheck failed"
    Invoke-Checked { & npm test --prefix $Root } "CLI tests failed"
    Invoke-Checked { & npm run build --prefix $Root } "CLI build failed"
    Invoke-Checked {
        & npm test --prefix (Join-Path $Root "guide-site")
    } "Operator guide tests failed"
    exit 0
} catch {
    Write-Error $_.Exception.Message
    exit 1
}
