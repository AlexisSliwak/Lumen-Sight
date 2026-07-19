Write-Warning (
    "run-demo.ps1 launches Lumen from source for developers. " +
    "Installed users should run lumen directly.")
& (Join-Path $PSScriptRoot "activate.ps1")
exit $LASTEXITCODE
