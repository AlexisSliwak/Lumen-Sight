param([switch]$WithGuide)

Write-Warning "bootstrap.ps1 is now a compatibility entry point. Activation manages prerequisites, vcpkg, and the build."
& (Join-Path $PSScriptRoot "activate.ps1") -Doctor
exit $LASTEXITCODE
