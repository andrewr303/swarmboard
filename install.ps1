<#
.SYNOPSIS
Swarmboard Windows installer, updater & uninstaller (PowerShell 5.1 compatible, no external modules).

.DESCRIPTION
Installs or updates Swarmboard from a local tarball, a Swarmboard source checkout, or GitHub Releases.
Requires ONLY Node.js >= 22.18 (built-in node:sqlite) and built-in Windows tar.exe.
Updates preserve existing board data, create an online SQLite backup before swapping binaries,
and stop any running daemon prior to swapping files on Windows.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -NoInstructions
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
#>
[CmdletBinding()]
param(
  [string]$Version = '',
  [string]$Dir = '',
  [string]$BinDir = '',
  [string]$Tarball = '',
  [switch]$NoSetup,
  [switch]$NoBackup,
  [switch]$Instructions,
  [switch]$NoInstructions,
  [switch]$Mcp,
  [switch]$DryRun,
  [switch]$Uninstall,
  [switch]$PurgeData,
  [switch]$SkipBuild,
  [string]$HomeDir = ''
)

$ErrorActionPreference = 'Stop'

# Ensure TLS 1.2 is enabled for GitHub downloads on PowerShell 5.1
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
}

function Join-Paths {
  param([Parameter(Mandatory = $true)][string[]]$Parts)
  return [System.IO.Path]::Combine([string[]]$Parts)
}

$Repo = if ($env:SWARMBOARD_REPO) { $env:SWARMBOARD_REPO } else { 'andrewr303/swarmboard' }
$VersionExplicit = (-not [string]::IsNullOrWhiteSpace($Version)) -or (-not [string]::IsNullOrWhiteSpace($env:SWARMBOARD_VERSION))
if ([string]::IsNullOrWhiteSpace($Version)) {
  $Version = if ($env:SWARMBOARD_VERSION) { $env:SWARMBOARD_VERSION } else { 'latest' }
}

$HomeOverridden = -not [string]::IsNullOrWhiteSpace($HomeDir)
if (-not $HomeOverridden) {
  if ($env:USERPROFILE) {
    $HomeDir = $env:USERPROFILE
  } elseif ($env:HOME) {
    $HomeDir = $env:HOME
  } else {
    $HomeDir = [Environment]::GetFolderPath('UserProfile')
  }
}
if ([string]::IsNullOrWhiteSpace($HomeDir)) {
  Write-Error '[swarmboard] error: could not determine user home directory; pass -HomeDir <path>'
  exit 1
}
$HomeDir = [System.IO.Path]::GetFullPath($HomeDir)

if ([string]::IsNullOrWhiteSpace($Dir)) {
  if ($env:SWARMBOARD_INSTALL_DIR) {
    $Dir = $env:SWARMBOARD_INSTALL_DIR
  } else {
    $Dir = Join-Paths @($HomeDir, '.local', 'share', 'swarmboard', 'app')
  }
}
$Dir = [System.IO.Path]::GetFullPath($Dir)

if ([string]::IsNullOrWhiteSpace($BinDir)) {
  if ($env:SWARMBOARD_BIN_DIR) {
    $BinDir = $env:SWARMBOARD_BIN_DIR
  } else {
    $BinDir = Join-Paths @($HomeDir, '.local', 'bin')
  }
}
$BinDir = [System.IO.Path]::GetFullPath($BinDir)

$AppDataRoot = if ((-not $HomeOverridden) -and $env:APPDATA) {
  $env:APPDATA
} else {
  Join-Paths @($HomeDir, 'AppData', 'Roaming')
}

$LocalAppDataRoot = if ((-not $HomeOverridden) -and $env:LOCALAPPDATA) {
  $env:LOCALAPPDATA
} else {
  Join-Paths @($HomeDir, 'AppData', 'Local')
}

function Write-Log {
  param([string]$Message)
  Write-Host "[swarmboard] $Message"
}

function Write-Warn {
  param([string]$Message)
  Write-Host "[swarmboard] warning: $Message" -ForegroundColor Yellow
}

function Fail {
  param([string]$Message)
  Write-Host "[swarmboard] error: $Message" -ForegroundColor Red
  exit 1
}

function Invoke-Native {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [string[]]$Arguments = @(),
    [switch]$Quiet,
    [switch]$AllowFailure
  )
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    if ($Quiet) {
      & $FilePath @Arguments 2>&1 | Out-Null
    } else {
      & $FilePath @Arguments | Out-Host
    }
    $code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevPref
  }
  if (-not $AllowFailure -and $code -ne 0) {
    throw "Command failed (exit $code): $FilePath $($Arguments -join ' ')"
  }
  return $code
}

function Invoke-NodeWithHome {
  param(
    [Parameter(Mandatory = $true)][string[]]$Arguments,
    [Parameter(Mandatory = $true)][string]$TargetHome,
    [switch]$ClearBoardEnv,
    [switch]$Quiet,
    [switch]$AllowFailure
  )
  $keys = @('HOME', 'USERPROFILE')
  if ($HomeOverridden) {
    $keys += @('APPDATA', 'LOCALAPPDATA')
  }
  if ($ClearBoardEnv) {
    $keys += @('SWARMBOARD_DB', 'SWARMBOARD_DIR', 'SWARMBOARD_URL', 'BOARD_URL')
  }
  $saved = @{}
  foreach ($k in $keys) {
    $saved[$k] = [Environment]::GetEnvironmentVariable($k, 'Process')
  }
  try {
    [Environment]::SetEnvironmentVariable('HOME', $TargetHome, 'Process')
    [Environment]::SetEnvironmentVariable('USERPROFILE', $TargetHome, 'Process')
    if ($HomeOverridden) {
      [Environment]::SetEnvironmentVariable('APPDATA', $AppDataRoot, 'Process')
      [Environment]::SetEnvironmentVariable('LOCALAPPDATA', $LocalAppDataRoot, 'Process')
    }
    if ($ClearBoardEnv) {
      [Environment]::SetEnvironmentVariable('SWARMBOARD_DB', '', 'Process')
      [Environment]::SetEnvironmentVariable('SWARMBOARD_DIR', '', 'Process')
      [Environment]::SetEnvironmentVariable('SWARMBOARD_URL', '', 'Process')
      [Environment]::SetEnvironmentVariable('BOARD_URL', '', 'Process')
    }
    return (Invoke-Native -FilePath 'node' -Arguments $Arguments -Quiet:$Quiet -AllowFailure:$AllowFailure)
  } finally {
    foreach ($k in $keys) {
      [Environment]::SetEnvironmentVariable($k, $saved[$k], 'Process')
    }
  }
}

function Assert-NodeVersion {
  $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $nodeCmd) {
    Fail "Node.js >= 22.18 is required, but 'node' was not found on PATH. Install Node.js 22.18+ from https://nodejs.org and try again."
  }
  $prevPref = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $nodeVer = (& node -p "process.versions.node" 2>$null)
    $verCode = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevPref
  }
  if ($verCode -ne 0 -or [string]::IsNullOrWhiteSpace($nodeVer)) {
    Fail 'Failed to query Node.js version. Ensure Node.js >= 22.18 is installed from https://nodejs.org.'
  }
  $nodeVer = $nodeVer.Trim()
  $parts = $nodeVer.Split('.')
  $maj = [int]$parts[0]
  $min = if ($parts.Length -gt 1) { [int]$parts[1] } else { 0 }
  if ($maj -lt 22 -or ($maj -eq 22 -and $min -lt 18)) {
    Fail "Node.js >= 22.18 is required (found v$nodeVer). Upgrade from https://nodejs.org and try again."
  }
  $sqliteCode = Invoke-Native -FilePath 'node' -Arguments @('-e', "import('node:sqlite').then(() => process.exit(0), () => process.exit(1))") -Quiet -AllowFailure
  if ($sqliteCode -ne 0) {
    Fail "Node.js built-in node:sqlite module is unavailable in v$nodeVer."
  }
}

function Get-PackageVersion {
  param([string]$AppDirectory)
  $pkgPath = Join-Path $AppDirectory 'package.json'
  if (-not (Test-Path -LiteralPath $pkgPath)) { return $null }
  try {
    $pkgObj = Get-Content -LiteralPath $pkgPath -Raw | ConvertFrom-Json
    if ($pkgObj -and $pkgObj.version) {
      return [string]$pkgObj.version
    }
  } catch {
    return $null
  }
  return $null
}

function Find-ExistingBoardDb {
  # Follows src/host/setup.ts (global board under ~/.local/state/swarmboard/global/board.db)
  # and src/client/resolve.ts (%LOCALAPPDATA%\swarmboard\default\board.db).
  $candidates = @(
    @{
      Db = Join-Paths @($HomeDir, '.local', 'state', 'swarmboard', 'global', 'board.db')
      StateDir = Join-Paths @($HomeDir, '.local', 'state', 'swarmboard')
    },
    @{
      Db = Join-Paths @($LocalAppDataRoot, 'swarmboard', 'global', 'board.db')
      StateDir = Join-Paths @($LocalAppDataRoot, 'swarmboard')
    },
    @{
      Db = Join-Paths @($LocalAppDataRoot, 'swarmboard', 'default', 'board.db')
      StateDir = Join-Paths @($LocalAppDataRoot, 'swarmboard')
    }
  )
  foreach ($c in $candidates) {
    if (Test-Path -LiteralPath $c.Db -PathType Leaf) {
      return $c
    }
  }
  return $null
}

function New-BackupDestinationPath {
  param([string]$StateDirectory)
  $backupDir = Join-Path $StateDirectory 'backups'
  $ts = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssZ')
  $candidate = Join-Path $backupDir "board-$ts.db"
  if (Test-Path -LiteralPath $candidate) {
    $seq = 1
    while (Test-Path -LiteralPath (Join-Path $backupDir "board-$ts-$seq.db")) {
      $seq += 1
    }
    $candidate = Join-Path $backupDir "board-$ts-$seq.db"
  }
  return $candidate
}

function Get-Sha256Hex {
  param([Parameter(Mandatory = $true)][string]$FilePath)
  if (Get-Command Get-FileHash -ErrorAction SilentlyContinue) {
    return (Get-FileHash -Algorithm SHA256 -Path $FilePath).Hash.ToLowerInvariant()
  }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $stream = [System.IO.File]::OpenRead($FilePath)
    try {
      $bytes = $sha.ComputeHash($stream)
    } finally {
      $stream.Dispose()
    }
    return ([System.BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant())
  } finally {
    $sha.Dispose()
  }
}

function Resolve-LatestTag {
  param([string]$Repository)
  $latestUrl = "https://github.com/$Repository/releases/latest"
  try {
    $req = [System.Net.HttpWebRequest]::Create($latestUrl)
    $req.UserAgent = 'swarmboard-installer'
    $req.AllowAutoRedirect = $true
    $resp = $req.GetResponse()
    try {
      $finalUri = $resp.ResponseUri.AbsoluteUri
      if ($finalUri -match '/releases/tag/([^/?#]+)$') {
        return $Matches[1]
      }
    } finally {
      $resp.Close()
    }
  } catch {
    # Fall back to GitHub API below
  }
  $headers = @{ 'User-Agent' = 'swarmboard-installer' }
  $apiRes = Invoke-RestMethod -UseBasicParsing -Headers $headers -Uri "https://api.github.com/repos/$Repository/releases/latest"
  if ($apiRes -and $apiRes.tag_name) {
    return [string]$apiRes.tag_name
  }
  Fail "Could not resolve latest release tag from https://github.com/$Repository/releases"
}

function Add-ToUserPath {
  param([string]$Directory, [switch]$WhatIfMode)
  $normTarget = $Directory.TrimEnd('\', '/')
  $currentUserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  if ($null -eq $currentUserPath) { $currentUserPath = '' }
  $entries = @()
  if ($currentUserPath -ne '') {
    $entries = @($currentUserPath -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  }
  foreach ($entry in $entries) {
    if ($entry.Trim().TrimEnd('\', '/').Equals($normTarget, [System.StringComparison]::OrdinalIgnoreCase)) {
      return $false
    }
  }
  if ($WhatIfMode) {
    Write-Log "[dry-run] would add $Directory to User PATH"
    return $true
  }
  $newUserPath = if ($entries.Count -gt 0) { ($entries -join ';') + ';' + $Directory } else { $Directory }
  [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')

  $procEntries = @()
  if ($env:PATH) { $procEntries = @($env:PATH -split ';') }
  $inProc = $false
  foreach ($pe in $procEntries) {
    if ($pe.Trim().TrimEnd('\', '/').Equals($normTarget, [System.StringComparison]::OrdinalIgnoreCase)) {
      $inProc = $true
      break
    }
  }
  if (-not $inProc) {
    $env:PATH = if ($env:PATH) { "$Directory;$env:PATH" } else { $Directory }
  }
  return $true
}

function Write-WinCmdShims {
  param([string]$AppDirectory, [string]$TargetBinDir)
  if (-not (Test-Path -LiteralPath $TargetBinDir)) {
    New-Item -ItemType Directory -Path $TargetBinDir -Force | Out-Null
  }
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  foreach ($binName in @('swarmboard', 'swarmboard-mcp', 'swarmboard-daemon')) {
    $targetMjs = Join-Paths @($AppDirectory, 'dist', 'bin', "$binName.mjs")
    $shimPath = Join-Path $TargetBinDir "$binName.cmd"
    $shimContent = "@echo off`r`nnode `"$targetMjs`" %*`r`n"
    [System.IO.File]::WriteAllText($shimPath, $shimContent, $utf8NoBom)
  }
}

function Invoke-ExistingCli {
  param(
    [string]$MjsPath,
    [string]$CmdPath,
    [string[]]$Arguments,
    [switch]$Quiet,
    [switch]$AllowFailure
  )
  if (-not [string]::IsNullOrWhiteSpace($MjsPath) -and (Test-Path -LiteralPath $MjsPath)) {
    return (Invoke-NodeWithHome -Arguments (@($MjsPath) + $Arguments) -TargetHome $HomeDir -ClearBoardEnv -Quiet:$Quiet -AllowFailure:$AllowFailure)
  }
  if (-not [string]::IsNullOrWhiteSpace($CmdPath) -and (Test-Path -LiteralPath $CmdPath)) {
    $saved = @{}
    $keys = @('HOME', 'USERPROFILE', 'SWARMBOARD_DB', 'SWARMBOARD_DIR', 'SWARMBOARD_URL', 'BOARD_URL')
    if ($HomeOverridden) {
      $keys += @('APPDATA', 'LOCALAPPDATA')
    }
    foreach ($k in $keys) { $saved[$k] = [Environment]::GetEnvironmentVariable($k, 'Process') }
    try {
      [Environment]::SetEnvironmentVariable('HOME', $HomeDir, 'Process')
      [Environment]::SetEnvironmentVariable('USERPROFILE', $HomeDir, 'Process')
      if ($HomeOverridden) {
        [Environment]::SetEnvironmentVariable('APPDATA', $AppDataRoot, 'Process')
        [Environment]::SetEnvironmentVariable('LOCALAPPDATA', $LocalAppDataRoot, 'Process')
      }
      [Environment]::SetEnvironmentVariable('SWARMBOARD_DB', '', 'Process')
      [Environment]::SetEnvironmentVariable('SWARMBOARD_DIR', '', 'Process')
      [Environment]::SetEnvironmentVariable('SWARMBOARD_URL', '', 'Process')
      [Environment]::SetEnvironmentVariable('BOARD_URL', '', 'Process')
      return (Invoke-Native -FilePath $CmdPath -Arguments $Arguments -Quiet:$Quiet -AllowFailure:$AllowFailure)
    } finally {
      foreach ($k in $keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k], 'Process') }
    }
  }
  return 1
}

function Find-ExistingInstructionNote {
  # Returns the first global instruction file that already carries the Swarmboard coordination note
  # (the managed <!-- swarmboard:universal --> block, or a copy pasted by hand under its heading).
  $relPaths = @(
    @('AGENTS.md'), @('CLAUDE.md'), @('.claude', 'CLAUDE.md'), @('.codex', 'AGENTS.md'),
    @('.gemini', 'GEMINI.md'), @('.config', 'opencode', 'AGENTS.md'), @('.copilot', 'copilot-instructions.md'),
    @('.pi', 'agent', 'AGENTS.md'), @('.andrewcode', 'AGENTS.md'), @('.commandcode', 'AGENTS.md')
  )
  foreach ($rel in $relPaths) {
    $candidate = Join-Paths (@($HomeDir) + $rel)
    if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) { continue }
    try {
      $text = Get-Content -LiteralPath $candidate -Raw -ErrorAction Stop
    } catch {
      continue
    }
    if ($text -and (($text -match '<!-- swarmboard:universal:start -->') -or ($text -match '(?m)^#{1,6}[ \t]+Swarmboard coordination[ \t]*$'))) {
      return $candidate
    }
  }
  return $null
}

function Invoke-Pnpm {
  param([string[]]$Arguments)
  if (Get-Command pnpm -ErrorAction SilentlyContinue) {
    Invoke-Native -FilePath 'pnpm' -Arguments $Arguments | Out-Null
    return
  }
  if (Get-Command corepack -ErrorAction SilentlyContinue) {
    Invoke-Native -FilePath 'corepack' -Arguments (@('pnpm') + $Arguments) | Out-Null
    return
  }
  Fail "pnpm is required to build Swarmboard from a source checkout. Install pnpm (https://pnpm.io/installation or 'corepack enable'), or pass -Tarball <path>."
}

Assert-NodeVersion

# Handle -Uninstall mode
if ($Uninstall) {
  $cliMjs = Join-Paths @($Dir, 'dist', 'bin', 'swarmboard.mjs')
  if (Test-Path -LiteralPath $cliMjs) {
    $uArgs = @($cliMjs, 'uninstall', '--home', $HomeDir, '--bin-dir', $BinDir, '--app-dir', $Dir)
    if ($DryRun) { $uArgs += '--dry-run' }
    if ($PurgeData) { $uArgs += '--purge-data' }
    Invoke-NodeWithHome -Arguments $uArgs -TargetHome $HomeDir | Out-Null
    exit 0
  }

  Write-Log 'Swarmboard CLI not found; cleaning up local shims and app directory directly'
  foreach ($binName in @('swarmboard', 'swarmboard-mcp', 'swarmboard-daemon')) {
    $shimPath = Join-Path $BinDir "$binName.cmd"
    if (Test-Path -LiteralPath $shimPath) {
      if ($DryRun) {
        Write-Log "[dry-run] would remove $shimPath"
      } else {
        Remove-Item -LiteralPath $shimPath -Force
      }
    }
  }
  if ((Test-Path -LiteralPath $Dir) -and (-not (Test-Path -LiteralPath (Join-Path $Dir '.git')))) {
    if ($DryRun) {
      Write-Log "[dry-run] would remove $Dir"
    } else {
      Remove-Item -LiteralPath $Dir -Recurse -Force
    }
  }
  if ($PurgeData) {
    $dataDirs = @(
      (Join-Paths @($HomeDir, '.local', 'state', 'swarmboard')),
      (Join-Path $AppDataRoot 'swarmboard'),
      (Join-Path $LocalAppDataRoot 'swarmboard'),
      (Join-Path $HomeDir '.swarmboard')
    )
    foreach ($d in $dataDirs) {
      if (Test-Path -LiteralPath $d) {
        if ($DryRun) {
          Write-Log "[dry-run] would remove $d"
        } else {
          Remove-Item -LiteralPath $d -Recurse -Force
        }
      }
    }
  }
  Write-Log 'Uninstall complete.'
  exit 0
}

# Verify built-in tar.exe is available. Prefer the OS-bundled bsdtar: a GNU tar earlier on PATH
# (for example Git for Windows' usr\bin\tar.exe) treats "C:\..." as a remote host:path and fails.
$TarExe = $null
$systemRoot = if ($env:SystemRoot) { $env:SystemRoot } elseif ($env:windir) { $env:windir } else { 'C:\Windows' }
$systemTar = Join-Paths @($systemRoot, 'System32', 'tar.exe')
if (Test-Path -LiteralPath $systemTar -PathType Leaf) {
  $TarExe = $systemTar
} else {
  $tarCmd = Get-Command tar.exe -ErrorAction SilentlyContinue
  if (-not $tarCmd) {
    $tarCmd = Get-Command tar -ErrorAction SilentlyContinue
  }
  if ($tarCmd) { $TarExe = $tarCmd.Source }
}
if (-not $TarExe) {
  Fail 'tar.exe is required to extract Swarmboard archives (included in Windows 10 1803+ and Windows 11).'
}

# Detect existing install and version
$ExistingCliMjs = Join-Paths @($Dir, 'dist', 'bin', 'swarmboard.mjs')
$ExistingCliCmd = Join-Path $BinDir 'swarmboard.cmd'
$IsUpdate = (Test-Path -LiteralPath $ExistingCliMjs) -or (Test-Path -LiteralPath $ExistingCliCmd)
$CurrentVersion = Get-PackageVersion -AppDirectory $Dir
$ExistingDbInfo = Find-ExistingBoardDb

if ($IsUpdate) {
  if ($CurrentVersion) {
    Write-Log "Existing Swarmboard installation detected (v$CurrentVersion) - updating..."
  } else {
    Write-Log 'Existing Swarmboard installation detected - updating...'
  }
} else {
  Write-Log 'No existing Swarmboard installation detected - starting fresh install...'
}

# Decide whether to configure global AGENTS.md / CLAUDE.md instructions
$ConfigureInstructions = $true
if ($NoInstructions -and (-not $Instructions)) {
  $ConfigureInstructions = $false
} elseif ($Instructions) {
  $ConfigureInstructions = $true
} elseif (-not $NoSetup) {
  $isInteractive = $false
  try {
    $isInteractive = [Environment]::UserInteractive -and (-not [Console]::IsInputRedirected)
  } catch {
    $isInteractive = $false
  }
  $existingNote = Find-ExistingInstructionNote
  if ($existingNote) {
    # Setup replaces its managed block in place and never adds a second copy, so there is nothing to ask.
    Write-Log "Swarmboard coordination note already present in $existingNote; refreshing it in place (no duplicate added)."
  } elseif ($isInteractive) {
    $answer = Read-Host 'Add the Swarmboard coordination note to the top of your global AGENTS.md / CLAUDE.md files so every coding agent uses the board? [Y/n]'
    if ($answer -match '^(?i)n(?:o)?$') {
      $ConfigureInstructions = $false
    }
  }
}

$TmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("swarmboard-install-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $TmpRoot -Force | Out-Null

$BackupCreatedPath = $null

try {
  $ArchiveFile = $null

  # Source selection: explicit -Tarball, inside source checkout, or GitHub Releases
  if (-not [string]::IsNullOrWhiteSpace($Tarball)) {
    $Tarball = [System.IO.Path]::GetFullPath($Tarball)
    if (-not (Test-Path -LiteralPath $Tarball -PathType Leaf)) {
      Fail "Tarball not found: $Tarball"
    }
    $ArchiveFile = $Tarball
    Write-Log "Using local standalone archive: $ArchiveFile"
  } else {
    $isSourceCheckout = $false
    $checkoutRoot = $PSScriptRoot
    $checkoutPkgPath = if ($checkoutRoot) { Join-Path $checkoutRoot 'package.json' } else { '' }
    $checkoutSrcDir = if ($checkoutRoot) { Join-Path $checkoutRoot 'src' } else { '' }
    $checkoutBuildScript = if ($checkoutRoot) { Join-Paths @($checkoutRoot, 'scripts', 'build-release.mjs') } else { '' }
    $checkoutVersion = $null

    if (((-not $VersionExplicit) -or ($Version -eq 'latest')) -and $checkoutPkgPath -and (Test-Path -LiteralPath $checkoutPkgPath) -and (Test-Path -LiteralPath $checkoutSrcDir) -and (Test-Path -LiteralPath $checkoutBuildScript)) {
      try {
        $checkoutPkg = Get-Content -LiteralPath $checkoutPkgPath -Raw | ConvertFrom-Json
        if ($checkoutPkg -and $checkoutPkg.name -eq 'swarmboard') {
          $isSourceCheckout = $true
          $checkoutVersion = [string]$checkoutPkg.version
        }
      } catch {
        $isSourceCheckout = $false
      }
    }

    if ($isSourceCheckout) {
      Write-Log "Detected Swarmboard source checkout at $checkoutRoot"
      Push-Location $checkoutRoot
      try {
        if ((-not $SkipBuild) -and (-not $DryRun)) {
          if (Get-Command git -ErrorAction SilentlyContinue) {
            $inTree = Invoke-Native -FilePath 'git' -Arguments @('rev-parse', '--is-inside-work-tree') -Quiet -AllowFailure
            if ($inTree -eq 0) {
              $prevPref = $ErrorActionPreference
              $ErrorActionPreference = 'Continue'
              try {
                $statusLines = & git status --porcelain 2>$null
              } finally {
                $ErrorActionPreference = $prevPref
              }
              if (-not $statusLines) {
                $hasUpstream = Invoke-Native -FilePath 'git' -Arguments @('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}') -Quiet -AllowFailure
                if ($hasUpstream -eq 0) {
                  Write-Log 'Pulling latest commits (git pull --ff-only)...'
                  $pullCode = Invoke-Native -FilePath 'git' -Arguments @('pull', '--ff-only') -AllowFailure
                  if ($pullCode -ne 0) {
                    Write-Warn 'git pull --ff-only failed; continuing with local checkout.'
                  }
                } else {
                  Write-Log 'Current git branch has no upstream configured; building local checkout.'
                }
              } else {
                Write-Warn 'Git working tree has uncommitted changes; skipping git pull and building local checkout.'
              }
            }
          }

          $checkoutVersion = Get-PackageVersion -AppDirectory $checkoutRoot
          Write-Log 'Installing dependencies (pnpm install --frozen-lockfile)...'
          Invoke-Pnpm -Arguments @('install', '--frozen-lockfile')
          Write-Log 'Building release archive (pnpm run pack:release)...'
          Invoke-Pnpm -Arguments @('run', 'pack:release')
          $ArchiveFile = Join-Paths @($checkoutRoot, 'release', "swarmboard-v$checkoutVersion.tar.gz")
        } else {
          $builtBin = Join-Paths @($checkoutRoot, 'dist', 'bin', 'swarmboard.mjs')
          if (-not (Test-Path -LiteralPath $builtBin)) {
            Fail "dist\ is missing; run 'pnpm build' first, or run without -SkipBuild/-DryRun."
          }
          $tmpReleaseOut = Join-Path $TmpRoot 'release'
          Write-Log 'Packaging existing dist\ (-SkipBuild)...'
          Invoke-Native -FilePath 'node' -Arguments @($checkoutBuildScript, '--skip-build', '--skip-npm-pack', '--out', $tmpReleaseOut) | Out-Null
          $ArchiveFile = Join-Path $tmpReleaseOut "swarmboard-v$checkoutVersion.tar.gz"
        }
      } finally {
        Pop-Location
      }
      if (-not (Test-Path -LiteralPath $ArchiveFile -PathType Leaf)) {
        Fail "Expected release archive not found at $ArchiveFile"
      }
    } else {
      $tag = if ($Version -eq 'latest') {
        Resolve-LatestTag -Repository $Repo
      } elseif ($Version.StartsWith('v')) {
        $Version
      } else {
        "v$Version"
      }

      $archiveName = "swarmboard-$tag.tar.gz"
      $baseUrl = "https://github.com/$Repo/releases/download/$tag"
      $ArchiveFile = Join-Path $TmpRoot $archiveName
      $sumsFile = Join-Path $TmpRoot 'SHA256SUMS.txt'
      $headers = @{ 'User-Agent' = 'swarmboard-installer' }

      Write-Log "Downloading Swarmboard $tag from $Repo..."
      Invoke-WebRequest -UseBasicParsing -Headers $headers -Uri "$baseUrl/$archiveName" -OutFile $ArchiveFile
      Invoke-WebRequest -UseBasicParsing -Headers $headers -Uri "$baseUrl/SHA256SUMS.txt" -OutFile $sumsFile

      $expectedSha = $null
      foreach ($line in (Get-Content -LiteralPath $sumsFile)) {
        if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') {
          if ($Matches[2] -eq $archiveName) {
            $expectedSha = $Matches[1].ToLowerInvariant()
            break
          }
        }
      }
      if (-not $expectedSha) {
        Fail "Checksum entry for $archiveName not found in SHA256SUMS.txt"
      }
      $actualSha = Get-Sha256Hex -FilePath $ArchiveFile
      if ($actualSha -ne $expectedSha) {
        Fail "SHA-256 mismatch for $archiveName (expected $expectedSha, got $actualSha)"
      }
      Write-Log "Verified SHA-256 checksum ($actualSha)"
    }
  }

  # Extract archive with built-in Windows tar.exe
  $ExtractDir = Join-Path $TmpRoot 'extract'
  New-Item -ItemType Directory -Path $ExtractDir -Force | Out-Null
  Invoke-Native -FilePath $TarExe -Arguments @('-xzf', $ArchiveFile, '-C', $ExtractDir) | Out-Null

  $ExtractedRoot = $null
  foreach ($candidate in (Get-ChildItem -LiteralPath $ExtractDir -Directory)) {
    $candPkg = Join-Path $candidate.FullName 'package.json'
    $candBin = Join-Paths @($candidate.FullName, 'dist', 'bin', 'swarmboard.mjs')
    if ((Test-Path -LiteralPath $candPkg) -and (Test-Path -LiteralPath $candBin)) {
      $ExtractedRoot = $candidate.FullName
      break
    }
  }
  if (-not $ExtractedRoot) {
    Fail 'Extracted archive does not contain a valid Swarmboard standalone layout'
  }

  # Handle -DryRun preview
  if ($DryRun) {
    if ($IsUpdate -and $ExistingDbInfo) {
      if ($NoBackup) {
        Write-Log '[dry-run] would skip pre-update backup (-NoBackup)'
      } else {
        $previewBackup = New-BackupDestinationPath -StateDirectory $ExistingDbInfo.StateDir
        Write-Log "[dry-run] would back up $($ExistingDbInfo.Db) to $previewBackup"
      }
      Write-Log '[dry-run] would stop running Swarmboard daemon before swapping binaries'
    }
    Write-Log "[dry-run] would install standalone app into $Dir"
    Write-Log "[dry-run] would write .cmd shims into $BinDir"
    Add-ToUserPath -Directory $BinDir -WhatIfMode | Out-Null
    if (-not $NoSetup) {
      $drySetupArgs = @((Join-Paths @($ExtractedRoot, 'dist', 'bin', 'swarmboard.mjs')), 'setup', '--dry-run', '--home', $HomeDir, '--bin-dir', $BinDir)
      if (-not $ConfigureInstructions) { $drySetupArgs += '--no-instructions' }
      if ($Mcp) { $drySetupArgs += '--mcp' }
      Invoke-NodeWithHome -Arguments $drySetupArgs -TargetHome $HomeDir | Out-Null
    }
    exit 0
  }

  # Pre-update backup BEFORE stopping daemon or modifying files (never delete/prune old backups)
  if ($IsUpdate -and $ExistingDbInfo) {
    if ($NoBackup) {
      Write-Log 'Skipping pre-update backup (-NoBackup)'
    } else {
      $backupPath = New-BackupDestinationPath -StateDirectory $ExistingDbInfo.StateDir
      $backupDir = [System.IO.Path]::GetDirectoryName($backupPath)
      Write-Log 'Backing up existing board database before update...'
      try {
        if (-not (Test-Path -LiteralPath $backupDir)) {
          New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
        }
      } catch {
        Fail "Failed to create backup directory ${backupDir}: $($_.Exception.Message). Aborting update and leaving existing install untouched (re-run with -NoBackup to skip)."
      }
      $bakCode = Invoke-ExistingCli -MjsPath $ExistingCliMjs -CmdPath $ExistingCliCmd -Arguments @('backup', $backupPath, '--db', $ExistingDbInfo.Db) -AllowFailure
      $bakValid = ($bakCode -eq 0) -and (Test-Path -LiteralPath $backupPath -PathType Leaf) -and ((Get-Item -LiteralPath $backupPath).Length -gt 0)
      if (-not $bakValid) {
        Fail "Pre-update backup of $($ExistingDbInfo.Db) failed; aborting update and leaving existing install untouched (re-run with -NoBackup to skip backup)."
      }
      $BackupCreatedPath = $backupPath
      Write-Log "Backed up board database to $BackupCreatedPath"
    }
  }

  # Stop daemon BEFORE swapping on Windows so file locks do not block Move-Item
  if ($IsUpdate -and $ExistingDbInfo) {
    Write-Log 'Stopping any running Swarmboard daemon before swapping binaries...'
    $stopCode = Invoke-ExistingCli -MjsPath $ExistingCliMjs -CmdPath $ExistingCliCmd -Arguments @('daemon', 'stop', '--db', $ExistingDbInfo.Db) -Quiet -AllowFailure
    if ($stopCode -eq 0) {
      Start-Sleep -Milliseconds 300
    }
  }

  # Staged directory swap with rollback on failure
  $InstallParent = [System.IO.Path]::GetDirectoryName($Dir)
  if (-not (Test-Path -LiteralPath $InstallParent)) {
    New-Item -ItemType Directory -Path $InstallParent -Force | Out-Null
  }
  $StageTarget = "$Dir.new.$PID"
  $OldBackup = "$Dir.old.$PID"
  if (Test-Path -LiteralPath $StageTarget) { Remove-Item -LiteralPath $StageTarget -Recurse -Force }
  if (Test-Path -LiteralPath $OldBackup) { Remove-Item -LiteralPath $OldBackup -Recurse -Force }

  Copy-Item -LiteralPath $ExtractedRoot -Destination $StageTarget -Recurse -Force

  $movedOld = $false
  try {
    if (Test-Path -LiteralPath $Dir) {
      Move-Item -LiteralPath $Dir -Destination $OldBackup -Force
      $movedOld = $true
    }
    Move-Item -LiteralPath $StageTarget -Destination $Dir -Force
  } catch {
    $swapErr = $_.Exception.Message
    if ($movedOld -and (Test-Path -LiteralPath $OldBackup) -and (-not (Test-Path -LiteralPath $Dir))) {
      try {
        Move-Item -LiteralPath $OldBackup -Destination $Dir -Force
      } catch {
        # Best effort rollback
      }
    }
    if (Test-Path -LiteralPath $StageTarget) {
      try { Remove-Item -LiteralPath $StageTarget -Recurse -Force } catch {}
    }
    Fail "Failed to move staged app into ${Dir}: $swapErr"
  }

  if (Test-Path -LiteralPath $OldBackup) {
    try { Remove-Item -LiteralPath $OldBackup -Recurse -Force } catch {}
  }

  # Write .cmd shims and ensure BinDir is on User PATH (never Machine PATH; skip User PATH for isolated -HomeDir)
  Write-WinCmdShims -AppDirectory $Dir -TargetBinDir $BinDir
  if (-not $HomeOverridden) {
    $pathAdded = Add-ToUserPath -Directory $BinDir
    if ($pathAdded) {
      Write-Log "Added $BinDir to your User PATH (restart open terminals to pick it up everywhere)."
    }
  }

  $InstalledVer = Get-PackageVersion -AppDirectory $Dir
  if ($IsUpdate) {
    if ($InstalledVer) {
      Write-Log "Updated Swarmboard app to v$InstalledVer in $Dir"
    } else {
      Write-Log "Updated Swarmboard app in $Dir"
    }
  } else {
    if ($InstalledVer) {
      Write-Log "Installed Swarmboard v$InstalledVer app to $Dir"
    } else {
      Write-Log "Installed Swarmboard app to $Dir"
    }
  }

  # Run built-in swarmboard setup
  if (-not $NoSetup) {
    $setupArgs = @((Join-Paths @($Dir, 'dist', 'bin', 'swarmboard.mjs')), 'setup', '--home', $HomeDir, '--bin-dir', $BinDir)
    if (-not $ConfigureInstructions) {
      $setupArgs += '--no-instructions'
    }
    if ($Mcp) {
      $setupArgs += '--mcp'
    }
    Invoke-NodeWithHome -Arguments $setupArgs -TargetHome $HomeDir | Out-Null
  } else {
    Write-Log "Skipped setup (-NoSetup). Run '$BinDir\swarmboard.cmd setup' later to configure harnesses and the global board."
  }

  if ($BackupCreatedPath) {
    Write-Log "Pre-update backup saved at: $BackupCreatedPath"
  }

  Write-Log 'Next steps:'
  Write-Log '  swarmboard doctor   # verify board health'
  Write-Log '  swarmboard open     # launch Command Center UI (http://127.0.0.1:4180)'
} finally {
  if (Test-Path -LiteralPath $TmpRoot) {
    try { Remove-Item -LiteralPath $TmpRoot -Recurse -Force } catch {}
  }
}
