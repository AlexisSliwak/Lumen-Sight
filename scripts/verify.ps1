param(
    [ValidateSet("Debug", "Release")]
    [string]$Configuration = "Debug",
    [switch]$AcceptDownloads
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$Build = Join-Path $Root "build\managed\$($Configuration.ToLowerInvariant())"
$Edge = Join-Path $Root "edge"
$CloudWorker = Join-Path $Root "cloud-worker"
$Mobile = Join-Path $Root "mobile"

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
        "The installed desktop application does not contain or invoke this workflow.")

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

    Invoke-Checked { & pnpm --dir $Root run typecheck } "Desktop typecheck failed"
    Invoke-Checked { & pnpm --dir $Root test } "Desktop tests failed"
    Invoke-Checked { & pnpm --dir $Edge run typecheck } "Edge typecheck failed"
    Invoke-Checked { & pnpm --dir $Edge test } "Edge tests failed"
    Invoke-Checked {
        & pnpm --dir $CloudWorker run typecheck
    } "Cloud inference worker typecheck failed"
    Invoke-Checked {
        & pnpm --dir $CloudWorker test
    } "Cloud inference worker tests failed"
    Invoke-Checked {
        & pnpm --dir (Join-Path $Root "guide-site") test
    } "Operator guide tests failed"

    $Docker = Get-Command docker -ErrorAction SilentlyContinue
    if ($null -ne $Docker) {
        Invoke-Checked {
            & $Docker.Source compose `
                -f (Join-Path $Root "server\docker-compose.yml") `
                config --quiet
        } "Control-plane Docker Compose configuration is invalid"
        Invoke-Checked {
            & $Docker.Source compose `
                -f (Join-Path $Root "edge\compose.yaml") `
                config --quiet --no-interpolate
        } "Edge Docker Compose configuration is invalid"
        Invoke-Checked {
            & $Docker.Source compose `
                -f (Join-Path $Root "e2e\rollout\compose.yml") `
                config --quiet
        } "Rollout E2E Docker Compose configuration is invalid"
    } else {
        Write-Warning "Docker CLI is unavailable; Compose validation was skipped."
    }

    $Flutter = Get-Command flutter -ErrorAction SilentlyContinue
    if ($null -eq $Flutter -and $env:FLUTTER_ROOT) {
        $FlutterCandidate = Join-Path $env:FLUTTER_ROOT "bin\flutter.bat"
        if (Test-Path -LiteralPath $FlutterCandidate) {
            $Flutter = Get-Item -LiteralPath $FlutterCandidate
        }
    }
    if ($null -eq $Flutter -and (Test-Path -LiteralPath "C:\tools\flutter\bin\flutter.bat")) {
        $Flutter = Get-Item -LiteralPath "C:\tools\flutter\bin\flutter.bat"
    }
    if ($null -eq $Flutter) {
        throw "Flutter is required for the LumenSight release verification gate."
    }
    $FlutterPath = if ($Flutter.PSObject.Properties.Name -contains "Source") {
        $Flutter.Source
    } else {
        $Flutter.FullName
    }
    Invoke-Checked {
        Push-Location $Mobile
        try {
            & $FlutterPath clean
        } finally {
            Pop-Location
        }
    } "Flutter generated-state cleanup failed"
    Invoke-Checked {
        Push-Location $Mobile
        try {
            & $FlutterPath pub get
        } finally {
            Pop-Location
        }
    } "Flutter dependency restore failed"
    Invoke-Checked {
        Push-Location $Mobile
        try {
            & $FlutterPath analyze
        } finally {
            Pop-Location
        }
    } "Flutter analysis failed"
    Invoke-Checked {
        Push-Location $Mobile
        try {
            & $FlutterPath test
        } finally {
            Pop-Location
        }
    } "Flutter tests failed"
    Invoke-Checked {
        Push-Location $Mobile
        try {
            & $FlutterPath build apk --debug
        } finally {
            Pop-Location
        }
    } "Android debug build failed"
    $GradleWrapper = if (
        [System.Runtime.InteropServices.RuntimeInformation]::IsOSPlatform(
            [System.Runtime.InteropServices.OSPlatform]::Windows
        )
    ) {
        Join-Path $Mobile "android\gradlew.bat"
    } else {
        Join-Path $Mobile "android/gradlew"
    }
    if (-not (Test-Path -LiteralPath $GradleWrapper)) {
        throw "Flutter did not provision the Android Gradle wrapper."
    }
    $PreviousJavaHome = $env:JAVA_HOME
    $FlutterJavaHome = $null
    foreach ($Line in (& $FlutterPath doctor -v 2>&1)) {
        if ("$Line" -match "Java binary at:\s*(.+)$") {
            $JavaBinary = $Matches[1].Trim()
            $FlutterJavaHome = Split-Path -Parent (
                Split-Path -Parent $JavaBinary)
            break
        }
    }
    try {
        if ($FlutterJavaHome -and (Test-Path -LiteralPath $FlutterJavaHome)) {
            $env:JAVA_HOME = $FlutterJavaHome
        }
        Invoke-Checked {
            & $GradleWrapper -p (Join-Path $Mobile "android") `
                testDebugUnitTest
        } "Android JVM adapter tests failed"
    } finally {
        if ($null -eq $PreviousJavaHome) {
            Remove-Item Env:JAVA_HOME -ErrorAction SilentlyContinue
        } else {
            $env:JAVA_HOME = $PreviousJavaHome
        }
    }
    if (
        [System.Runtime.InteropServices.RuntimeInformation]::IsOSPlatform(
            [System.Runtime.InteropServices.OSPlatform]::OSX
        )
    ) {
        Invoke-Checked {
            Push-Location $Mobile
            try {
                & $FlutterPath build ios --debug --no-codesign
            } finally {
                Pop-Location
            }
        } "iOS debug build failed"
    } else {
        Write-Host "iOS build is exercised by the macOS CI release gate."
    }
    exit 0
} catch {
    Write-Error $_.Exception.Message
    exit 1
}
