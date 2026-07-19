param(
    [ValidateSet("Debug", "Release")]
    [string]$Configuration = "Debug",
    [switch]$AcceptDownloads
)

& (Join-Path $PSScriptRoot "activate.ps1") `
    -Configuration $Configuration `
    -Verify `
    -AcceptDownloads:$AcceptDownloads
exit $LASTEXITCODE
