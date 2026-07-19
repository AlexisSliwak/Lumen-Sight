Write-Warning "run-demo.ps1 now opens the unified LumenSight project CLI."
& (Join-Path $PSScriptRoot "activate.ps1")
exit $LASTEXITCODE
