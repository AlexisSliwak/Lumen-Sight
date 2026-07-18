param(
    [switch]$WithGuide
)

$ErrorActionPreference = "Stop"
$missing = @()
foreach ($command in @("cmake", "git")) {
    if (-not (Get-Command $command -ErrorAction SilentlyContinue)) {
        $missing += $command
    }
}
if (-not (Get-Command "cl" -ErrorAction SilentlyContinue) -and
    -not (Get-Command "g++" -ErrorAction SilentlyContinue) -and
    -not (Get-Command "clang++" -ErrorAction SilentlyContinue)) {
    $missing += "a C++20 compiler (MSVC, GCC, or Clang)"
}
if ($WithGuide -and -not (Get-Command "node" -ErrorAction SilentlyContinue)) {
    $missing += "Node.js 22"
}
if ($missing.Count -gt 0) {
    Write-Error ("Missing: " + ($missing -join ", "))
}

Write-Host "Light Engine prerequisites are available." -ForegroundColor Green
Write-Host "Run ./scripts/verify.ps1 to build and test the complete local project."
