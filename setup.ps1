<#
.SYNOPSIS
    Code Mode Foundation — Self-Setup & Lifecycle Entrypoint (Windows PowerShell 5.1+)
.EXAMPLE
    .\setup.ps1
    .\setup.ps1 -Command doctor
    .\setup.ps1 -Mode hybrid -WorkerName my-codemode-worker -BridgeUrl https://bridge.yourdomain.dev
    .\setup.ps1 -Command register-hosts
    .\setup.ps1 -CapWikiMode auto
    .\setup.ps1 -Resume
#>
[CmdletBinding()]
param(
    [ValidateSet("setup", "verify", "doctor", "update", "repair", "uninstall", "cloudflare", "isolate", "register-hosts")]
    [string]$Command = "setup",

    [ValidateSet("local", "cloud", "hybrid")]
    [string]$Mode = "local",

    [ValidateSet("", "auto", "python", "native", "external")]
    [string]$CapWikiMode = "",

    [ValidateSet("audit", "apply", "restore")]
    [string]$IsolateAction = "audit",

    [string]$Profile = "",
    [string]$Enable = "",
    [string]$WorkerName = "",
    [string]$BridgeUrl = "",
    [string]$AccountId = "",
    [string]$ConfirmDelete = "",
    [string]$KeepDirect = "",
    [string]$KeepSkills = "",
    [string]$GeminiDir = "",
    [string]$CodexDir = "",
    [string]$SkillSourceDirs = "",
    [string]$ColdSkillsDir = "",

    [switch]$AutoInstallNode,
    [switch]$RegisterHosts,
    [switch]$RollbackHosts,
    [switch]$IsolateContext,
    [switch]$Resume,
    [switch]$DryRun,
    [switch]$NonInteractive,
    [switch]$Json
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path

function Test-Node24 {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $nodeCmd) { return $false }
    try {
        $ver = (& node -v).Trim().TrimStart("v")
        $major = [int]($ver.Split(".")[0])
        return ($major -ge 24)
    } catch {
        return $false
    }
}

if (-not (Test-Node24)) {
    Write-Host "[codemode-setup] Node.js >= 24.0.0 is required but was not found." -ForegroundColor Yellow
    if ($DryRun) {
        Write-Host "[codemode-setup] dry-run: would install Node.js 24+ via winget (OpenJS.NodeJS.LTS) and verify node -v >= 24."
        exit 0
    }
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    $shouldInstall = $false
    if ($winget -and $AutoInstallNode) {
        $shouldInstall = $true
    } elseif ($winget -and -not $NonInteractive) {
        $reply = Read-Host "Install Node.js LTS via winget now? [y/N]"
        if ($reply -match "^[Yy]$") { $shouldInstall = $true }
    }
    if ($shouldInstall) {
        & winget install --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
        $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
    }
    if (-not (Test-Node24)) {
        Write-Error "Node.js >= 24.0.0 is required. Install via 'winget install OpenJS.NodeJS.LTS' or https://nodejs.org/ and re-run .\setup.ps1"
        exit 1
    }
}

$nodeArgs = @(
    (Join-Path $RepoRoot "scripts\setup.mjs"),
    $Command,
    "--mode", $Mode
)

if ($Profile) { $nodeArgs += @("--profile", $Profile) }
if ($Enable) { $nodeArgs += @("--enable", $Enable) }
if ($WorkerName) { $nodeArgs += @("--worker-name", $WorkerName) }
if ($BridgeUrl) { $nodeArgs += @("--bridge-url", $BridgeUrl) }
if ($AccountId) { $nodeArgs += @("--account-id", $AccountId) }
if ($ConfirmDelete) { $nodeArgs += @("--confirm-delete", $ConfirmDelete) }
if ($Command -eq "isolate") { $nodeArgs += @("--action", $IsolateAction) }
if ($RegisterHosts) { $nodeArgs += "--register-hosts" }
if ($RollbackHosts) { $nodeArgs += "--rollback" }
if ($IsolateContext) { $nodeArgs += "--isolate-context" }
if ($KeepDirect) { $nodeArgs += @("--keep-direct", $KeepDirect) }
if ($KeepSkills) { $nodeArgs += @("--keep-skills", $KeepSkills) }
if ($GeminiDir) { $nodeArgs += @("--gemini-dir", $GeminiDir) }
if ($CodexDir) { $nodeArgs += @("--codex-dir", $CodexDir) }
if ($SkillSourceDirs) { $nodeArgs += @("--skill-source-dirs", $SkillSourceDirs) }
if ($ColdSkillsDir) { $nodeArgs += @("--cold-skills-dir", $ColdSkillsDir) }
if ($Resume) { $nodeArgs += "--resume" }
if ($DryRun) { $nodeArgs += "--dry-run" }
if ($NonInteractive) { $nodeArgs += "--non-interactive" }
if ($Json) { $nodeArgs += "--json" }

if ($CapWikiMode) { $env:CODEMODE_CAPWIKI_MODE = $CapWikiMode }

& node @nodeArgs
exit $LASTEXITCODE
