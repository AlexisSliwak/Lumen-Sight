Write-Warning (
    "run-demo.ps1 launches Lumen from source for developers. " +
    "Installed users can open LumenSight Editor.")
& (Join-Path $PSScriptRoot "activate.ps1")
exit $LASTEXITCODE
