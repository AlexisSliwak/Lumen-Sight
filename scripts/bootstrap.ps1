param([switch]$WithGuide)

Write-Warning (
    "bootstrap.ps1 is a developer-only compatibility entry point. " +
    "Production installations are delivered by MSI, PKG, DEB, or RPM.")
& (Join-Path $PSScriptRoot "activate.ps1") -CliArguments "doctor"
exit $LASTEXITCODE
