[CmdletBinding()]
param(
    [ValidateSet("Debug", "Release")]
    [string]$Configuration = "Debug",
    [switch]$AcceptDownloads,
    [switch]$BuildOnly,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$CliArguments
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$ManagedRoot = Join-Path $Root "build\managed"
$Build = Join-Path $ManagedRoot $Configuration.ToLowerInvariant()
$Dependencies = Join-Path $Root "build\deps"
$Vcpkg = Join-Path $Dependencies "vcpkg"
$VcpkgRevision = "0878b5224d4a4968940ee296a2e7fae2d3b62983"

function Write-LumenHeader {
    param([string]$State, [string]$Detail)
    Write-Host ""
    Write-Host "LumenSight" -ForegroundColor DarkYellow -NoNewline
    Write-Host "  SOURCE DEVELOPMENT"
    Write-Host ("{0,-12} {1}" -f $State.ToUpperInvariant(), $Detail) -ForegroundColor DarkGray
    Write-Host ""
}

function Refresh-ProcessPath {
    if (-not $IsWindows -and $PSVersionTable.PSVersion.Major -ge 6) { return }
    $machine = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $user = [Environment]::GetEnvironmentVariable("Path", "User")
    $current = [Environment]::GetEnvironmentVariable("Path", "Process")
    $entries = @($current, $machine, $user) -join ";"
    $env:Path = (($entries -split ";") |
        Where-Object { $_ } |
        Select-Object -Unique) -join ";"
}

function Confirm-NetworkAction {
    param([string]$Message)
    if ($AcceptDownloads -or $env:LUMEN_ACCEPT_DOWNLOADS -eq "1") { return $true }
    Write-Host $Message
    $answer = Read-Host "Continue? [Y/n]"
    return [string]::IsNullOrWhiteSpace($answer) -or $answer -match "^[Yy]"
}

function Install-WindowsFoundation {
    param([string[]]$Missing)
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if (-not $winget) {
        throw "Missing $($Missing -join ', '). Install Microsoft App Installer, then run activate.ps1 again."
    }
    if (-not (Confirm-NetworkAction (
        "Lumen can install the missing foundational tools with WinGet: " +
        ($Missing -join ", ") + ". Exact package sources will remain visible."))) {
        throw "Foundational tool setup was cancelled."
    }
    $common = @(
        "--exact", "--source", "winget",
        "--accept-source-agreements", "--accept-package-agreements")
    foreach ($tool in $Missing) {
        if ($tool -eq "Git") {
            & $winget.Source install --id Git.Git @common
        } elseif ($tool -eq "CMake") {
            & $winget.Source install --id Kitware.CMake @common
        } elseif ($tool -eq "C++ compiler") {
            & $winget.Source install --id Microsoft.VisualStudio.2022.BuildTools @common `
                --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
        }
        if ($LASTEXITCODE -ne 0) {
            throw "WinGet could not install $tool (exit code $LASTEXITCODE)."
        }
    }
    Refresh-ProcessPath
}

function Test-CppCompiler {
    if ((Get-Command cl -ErrorAction SilentlyContinue) -or
        (Get-Command g++ -ErrorAction SilentlyContinue) -or
        (Get-Command clang++ -ErrorAction SilentlyContinue)) {
        return $true
    }
    if ($IsWindows -or $PSVersionTable.PSVersion.Major -lt 6) {
        $vswhere = Join-Path ${env:ProgramFiles(x86)} `
            "Microsoft Visual Studio\Installer\vswhere.exe"
        if (Test-Path $vswhere) {
            $installation = & $vswhere -latest -products * `
                -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
                -property installationPath
            if ($installation) { return $true }
        }
    }
    return $false
}

function Ensure-Foundation {
    $missing = @()
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) { $missing += "Git" }
    if (-not (Get-Command cmake -ErrorAction SilentlyContinue)) { $missing += "CMake" }
    if (-not (Test-CppCompiler)) { $missing += "C++ compiler" }
    if ($missing.Count -eq 0) { return }
    if ($IsWindows -or $PSVersionTable.PSVersion.Major -lt 6) {
        Install-WindowsFoundation $missing
    } else {
        throw "Missing $($missing -join ', '). Run scripts/activate.sh for guided macOS/Linux setup."
    }
    foreach ($command in @("git", "cmake")) {
        if (-not (Get-Command $command -ErrorAction SilentlyContinue)) {
            throw "$command is still unavailable after setup. Reopen the terminal and run activation again."
        }
    }
}

function Get-GeneratorArguments {
    if (($IsWindows -or $PSVersionTable.PSVersion.Major -lt 6) -and
        (Get-Command g++ -ErrorAction SilentlyContinue) -and
        (Get-Command mingw32-make -ErrorAction SilentlyContinue)) {
        return @("-G", "MinGW Makefiles")
    }
    if (-not ($IsWindows -or $PSVersionTable.PSVersion.Major -lt 6) -and
        (Get-Command ninja -ErrorAction SilentlyContinue)) {
        return @("-G", "Ninja")
    }
    return @()
}

function Get-VcpkgTriplet {
    if ($IsWindows -or $PSVersionTable.PSVersion.Major -lt 6) {
        if ((Get-Command g++ -ErrorAction SilentlyContinue) -and
            (Get-Command mingw32-make -ErrorAction SilentlyContinue)) {
            return "x64-mingw-lumen-dynamic"
        }
        return "x64-windows"
    }
    return $null
}

function Invoke-Checked {
    param([scriptblock]$Command, [string]$Failure)
    & $Command
    if ($LASTEXITCODE -ne 0) { throw "$Failure (exit code $LASTEXITCODE)." }
}

function Test-ConfigureNeeded {
    param([string]$BuildDirectory)
    $stamp = Join-Path $BuildDirectory ".lumen-configured"
    if (-not (Test-Path $stamp)) { return $true }
    $configuredAt = (Get-Item -LiteralPath $stamp).LastWriteTimeUtc
    foreach ($input in @(
        "CMakeLists.txt",
        "CMakePresets.json",
        "vcpkg.json",
        "cmake\triplets\x64-mingw-lumen-dynamic.cmake",
        "scripts\activate.ps1")) {
        $path = Join-Path $Root $input
        if ((Test-Path $path) -and
            (Get-Item -LiteralPath $path).LastWriteTimeUtc -gt $configuredAt) {
            return $true
        }
    }
    return $false
}

function Ensure-Vcpkg {
    $marker = Join-Path $Dependencies ".lumen-vcpkg-managed"
    if (-not (Test-Path (Join-Path $Vcpkg ".git"))) {
        if ((Test-Path $Vcpkg) -and -not (Test-Path $marker)) {
            throw "$Vcpkg already exists but is not owned by Lumen. Move it aside or choose another build directory."
        }
        if (-not (Confirm-NetworkAction (
            "Lumen will download its pinned, repository-local vcpkg toolchain. " +
            "It will not change a global vcpkg installation."))) {
            throw "Project dependency setup was cancelled."
        }
        New-Item -ItemType Directory -Force $Dependencies | Out-Null
        Invoke-Checked {
            & git clone --filter=blob:none --depth 1 --no-checkout `
                https://github.com/microsoft/vcpkg.git $Vcpkg
        } "The vcpkg checkout could not be downloaded"
        Invoke-Checked {
            & git -C $Vcpkg fetch --depth 1 origin $VcpkgRevision
        } "The pinned vcpkg revision could not be fetched"
        Invoke-Checked {
            & git -C $Vcpkg checkout --detach $VcpkgRevision
        } "The pinned vcpkg revision could not be selected"
        Set-Content -LiteralPath $marker -Value "Managed by LumenSight activation."
    } elseif (-not (Test-Path $marker)) {
        $existingDirty = & git -C $Vcpkg status --porcelain
        $existingRevision = (& git -C $Vcpkg rev-parse HEAD).Trim()
        if ($LASTEXITCODE -ne 0 -or
            $existingDirty -or
            $existingRevision -ne $VcpkgRevision) {
            throw "$Vcpkg is not marked as Lumen-managed and does not match the clean pinned toolchain. Refusing to modify it."
        }
        Set-Content -LiteralPath $marker -Value "Managed by LumenSight activation."
    }

    $dirty = & git -C $Vcpkg status --porcelain
    if ($LASTEXITCODE -ne 0) { throw "The managed vcpkg checkout is unreadable." }
    if ($dirty) {
        throw "The managed vcpkg checkout contains unexpected local changes. Lumen will not discard them."
    }
    $revision = (& git -C $Vcpkg rev-parse HEAD).Trim()
    if ($revision -ne $VcpkgRevision) {
        if (-not (Confirm-NetworkAction "The pinned vcpkg revision must be synchronized.")) {
            throw "vcpkg synchronization was cancelled."
        }
        Invoke-Checked {
            & git -C $Vcpkg fetch --depth 1 origin $VcpkgRevision
        } "The pinned vcpkg revision could not be fetched"
        Invoke-Checked {
            & git -C $Vcpkg checkout --detach $VcpkgRevision
        } "The pinned vcpkg revision could not be selected"
    }

    $bootstrapScript = if ($IsWindows -or $PSVersionTable.PSVersion.Major -lt 6) {
        Join-Path $Vcpkg "bootstrap-vcpkg.bat"
    } else {
        Join-Path $Vcpkg "bootstrap-vcpkg.sh"
    }
    $vcpkgName = if ($IsWindows -or $PSVersionTable.PSVersion.Major -lt 6) {
        "vcpkg.exe"
    } else {
        "vcpkg"
    }
    $vcpkgExecutable = Join-Path $Vcpkg $vcpkgName
    if (-not (Test-Path $vcpkgExecutable)) {
        Invoke-Checked { & $bootstrapScript -disableMetrics } "vcpkg could not be bootstrapped"
    }
}

function Sync-ManagedBuild {
    $generator = Get-GeneratorArguments
    $triplet = Get-VcpkgTriplet
    $toolchain = Join-Path $Vcpkg "scripts\buildsystems\vcpkg.cmake"
    $binaryCache = Join-Path $Root "build\cache\vcpkg"
    New-Item -ItemType Directory -Force $binaryCache | Out-Null
    $env:VCPKG_ROOT = $Vcpkg
    $env:VCPKG_DISABLE_METRICS = "1"
    $localCacheSource =
        "files,$($binaryCache -replace '\\','/'),readwrite"
    if ([string]::IsNullOrWhiteSpace($env:VCPKG_BINARY_SOURCES)) {
        # Keep vcpkg's machine-wide default cache useful across clean checkouts,
        # and retain a repository-local cache for portable workspaces.
        $env:VCPKG_BINARY_SOURCES =
            "clear;default,readwrite;$localCacheSource"
    } elseif ($env:VCPKG_BINARY_SOURCES -notlike "*$localCacheSource*") {
        # Preserve developer and CI feeds instead of silently replacing them.
        $env:VCPKG_BINARY_SOURCES =
            "$($env:VCPKG_BINARY_SOURCES);$localCacheSource"
    }

    Write-LumenHeader "Checking" "Resolving the managed $Configuration build"
    if (Test-ConfigureNeeded $Build) {
        $arguments = @(
            "-U", "*_DIR",
            "-U", "Vulkan_*",
            "-U", "LUMEN_GLSLANG_VALIDATOR",
            "-S", $Root, "-B", $Build
        ) + $generator + @(
            "-DCMAKE_BUILD_TYPE=$Configuration",
            "-DCMAKE_TOOLCHAIN_FILE=$toolchain",
            "-DVCPKG_OVERLAY_TRIPLETS=$(Join-Path $Root 'cmake\triplets')",
            "-DLUMEN_BUILD_GRAPHICAL_EDITOR=ON",
            "-DLUMEN_REQUIRE_GRAPHICAL_EDITOR=ON",
            "-DLUMEN_REQUIRE_VULKAN_EDITOR=ON",
            "-DBUILD_TESTING=ON")
        if ($triplet) { $arguments += "-DVCPKG_TARGET_TRIPLET=$triplet" }
        Invoke-Checked { & cmake @arguments } "The managed project could not be configured"
        Set-Content -LiteralPath (Join-Path $Build ".lumen-configured") `
            -Value "Managed configuration completed successfully."
    } else {
        Write-Host "Configuration and dependency manifest are current." -ForegroundColor DarkGray
    }

    Write-LumenHeader "Building" "CMake will compile only work that is missing or stale"
    Invoke-Checked {
        & cmake --build $Build --config $Configuration `
            --target lumen_ready --parallel
    } "The managed project build failed"
}

function Test-NodeVersion {
    $node = Get-Command node -ErrorAction SilentlyContinue
    if (-not $node) { return $false }
    $version = (& $node.Source --version).TrimStart("v")
    if ($LASTEXITCODE -ne 0) { return $false }
    return ([int]($version.Split(".")[0])) -ge 24
}

function Sync-CliBuild {
    if (-not (Test-NodeVersion)) {
        throw "Node.js 24 LTS or newer is required to develop the Lumen CLI."
    }
    if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
        throw "npm is required to develop the Lumen CLI."
    }

    $nodeModules = Join-Path $Root "node_modules"
    $lockFile = Join-Path $Root "package-lock.json"
    $installMarker = Join-Path $nodeModules ".package-lock.json"
    if (-not (Test-Path $nodeModules) -or
        ((Test-Path $lockFile) -and
         (-not (Test-Path $installMarker) -or
          (Get-Item -LiteralPath $lockFile).LastWriteTimeUtc -gt
              (Get-Item -LiteralPath $installMarker).LastWriteTimeUtc))) {
        Write-LumenHeader "Installing" "Restoring source-only CLI dependencies"
        Invoke-Checked { & npm ci --prefix $Root } "CLI dependency restore failed"
    }

    Write-LumenHeader "Building" "Compiling the Commander and Ink development CLI"
    Invoke-Checked { & npm run build --prefix $Root } "CLI build failed"

    $guideRoot = Join-Path $Root "guide-site"
    $guideModules = Join-Path $guideRoot "node_modules"
    $guideLock = Join-Path $guideRoot "package-lock.json"
    $guideMarker = Join-Path $guideModules ".package-lock.json"
    if (-not (Test-Path $guideModules) -or
        (-not (Test-Path $guideMarker)) -or
        (Get-Item -LiteralPath $guideLock).LastWriteTimeUtc -gt
            (Get-Item -LiteralPath $guideMarker).LastWriteTimeUtc) {
        Write-LumenHeader "Installing" "Restoring source-only guide dependencies"
        Invoke-Checked {
            & npm ci --prefix $guideRoot
        } "Guide dependency restore failed"
    }
    Write-LumenHeader "Building" "Preparing the packaged guide for the development CLI"
    Invoke-Checked {
        & npm run build --prefix $guideRoot
    } "Guide build failed"
}

try {
    Write-Warning (
        "activate.ps1 is a developer source-build helper. " +
        "Installed Lumen packages never run CMake, vcpkg, or npm.")
    Ensure-Foundation
    Ensure-Vcpkg
    Sync-ManagedBuild
    Sync-CliBuild

    $nativeRoot = Join-Path $Build $Configuration
    if (-not (Test-Path -LiteralPath $nativeRoot)) { $nativeRoot = $Build }
    $env:LUMEN_DEVELOPMENT = "1"
    $env:LUMEN_RUNTIME_ROOT = $Build
    $env:LUMEN_NATIVE_ROOT = $nativeRoot
    $env:LUMEN_GUIDE_ROOT = Join-Path $Root "guide-site\dist"

    if ($BuildOnly) {
        Write-LumenHeader "Ready" "Native tools and the development CLI are built"
        exit 0
    }

    & npm run dev --prefix $Root -- @CliArguments
    exit $LASTEXITCODE
} catch {
    Write-LumenHeader "Needs attention" $_.Exception.Message
    Write-Host "Nothing outside the managed build directories was removed or overwritten." -ForegroundColor DarkGray
    exit 2
}
