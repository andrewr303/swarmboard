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

function Resolve-UserPath {
  # Resolve relative paths against the PowerShell location, not the process working directory: `cd`/Set-Location
  # inside a session does not update [Environment]::CurrentDirectory, which GetFullPath would otherwise use.
  # Trailing separators are dropped (except on a drive root) so "$Dir.new.<pid>" stays a sibling of $Dir.
  param([Parameter(Mandatory = $true)][string]$PathValue)
  $base = (Get-Location -PSProvider FileSystem).ProviderPath
  $full = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($base, $PathValue))
  $trimmed = $full.TrimEnd('\', '/')
  if ($trimmed.Length -gt 0 -and $trimmed -ne [System.IO.Path]::GetPathRoot($full).TrimEnd('\', '/')) {
    return $trimmed
  }
  return $full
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
$HomeDir = Resolve-UserPath $HomeDir

if ([string]::IsNullOrWhiteSpace($Dir)) {
  if ($env:SWARMBOARD_INSTALL_DIR) {
    $Dir = $env:SWARMBOARD_INSTALL_DIR
  } else {
    $Dir = Join-Paths @($HomeDir, '.local', 'share', 'swarmboard', 'app')
  }
}
$Dir = Resolve-UserPath $Dir

if ([string]::IsNullOrWhiteSpace($BinDir)) {
  if ($env:SWARMBOARD_BIN_DIR) {
    $BinDir = $env:SWARMBOARD_BIN_DIR
  } else {
    $BinDir = Join-Paths @($HomeDir, '.local', 'bin')
  }
}
$BinDir = Resolve-UserPath $BinDir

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

function Get-ErrorText {
  # .NET method failures arrive wrapped ('Exception calling "Move" with "2" argument(s): ...'); report the cause.
  param($ErrorRecord)
  $ex = $ErrorRecord.Exception
  if ($ex -is [System.Management.Automation.MethodInvocationException] -and $ex.InnerException) {
    $ex = $ex.InnerException
  }
  return $ex.Message.TrimEnd('.', ' ')
}

function Move-DirectoryAtomic {
  # [System.IO.Directory]::Move is one rename on the same volume: it moves the whole tree or throws and leaves the
  # source untouched. (Move-Item falls back to copying item by item when the rename is refused, which can leave
  # both directories half-populated.) Retry briefly so a transient lock from an antivirus scan does not fail it.
  param(
    [Parameter(Mandatory = $true)][string]$Source,
    [Parameter(Mandatory = $true)][string]$Destination,
    [int]$Attempts = 5
  )
  for ($attempt = 1; $attempt -le $Attempts; $attempt++) {
    try {
      [System.IO.Directory]::Move($Source, $Destination)
      return
    } catch {
      if ($attempt -ge $Attempts) { throw }
      Start-Sleep -Milliseconds 400
    }
  }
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

function Invoke-WithoutProgress {
  # The progress bar makes Invoke-WebRequest/Invoke-RestMethod several times slower on Windows PowerShell 5.1.
  # Silence it only for the web call: this assignment is local to the function scope, so the caller's
  # preference is back in effect as soon as the call returns.
  param([Parameter(Mandatory = $true)][scriptblock]$Action)
  $ProgressPreference = 'SilentlyContinue'
  return (& $Action)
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
  $apiRes = Invoke-WithoutProgress { Invoke-RestMethod -UseBasicParsing -Headers $headers -Uri "https://api.github.com/repos/$Repository/releases/latest" }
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

# The shim builders below mirror the bytes of buildWinCmdShim / buildWinShShim in src/host/win-bins.ts, which
# `swarmboard setup` (run right after this script) uses; keep the two in step so setup finds them unchanged.

function Test-AsciiText {
  param([string]$Text)
  return [regex]::IsMatch($Text, '^[\x00-\x7F]*$')
}

function Get-WinRelativePath {
  # path.win32.relative(From, To) for two absolute, normalized paths: '' when equal, To itself when the roots differ.
  param([string]$From, [string]$To)
  $fromParts = @($From.TrimEnd('\') -split '\\')
  $toParts = @($To.TrimEnd('\') -split '\\')
  $rootCount = if ($From.StartsWith('\\')) { 4 } else { 1 }
  if ($fromParts.Count -lt $rootCount -or $toParts.Count -lt $rootCount) { return $To }
  for ($r = 0; $r -lt $rootCount; $r++) {
    if (-not [string]::Equals($fromParts[$r], $toParts[$r], [System.StringComparison]::OrdinalIgnoreCase)) { return $To }
  }
  $common = 0
  while ($common -lt $fromParts.Count -and $common -lt $toParts.Count -and
    [string]::Equals($fromParts[$common], $toParts[$common], [System.StringComparison]::OrdinalIgnoreCase)) {
    $common++
  }
  $segments = @()
  for ($u = $common; $u -lt $fromParts.Count; $u++) { $segments += '..' }
  for ($k = $common; $k -lt $toParts.Count; $k++) { $segments += $toParts[$k] }
  return ($segments -join '\')
}

function Get-WinCmdShimText {
  # Hardened CRLF <name>.cmd (write as UTF-8 without BOM). `(goto) 2>nul &` ends the batch before node runs, so
  # `swarmboard uninstall` deleting this very file does not end in "The batch file cannot be found."; `%` in paths
  # is doubled. cmd decodes batch lines in the console code page, so a non-ASCII target is reached through
  # `%~dp0<ASCII relative path>` when possible, else by switching to code page 65001 for the line holding the
  # UTF-8 path and restoring the caller's code page before node starts.
  param([string]$Target, [string]$TargetBinDir)
  $pct = $Target.Replace('%', '%%')
  if (Test-AsciiText $Target) {
    return "@echo off`r`n(goto) 2>nul & node `"$pct`" %*`r`n"
  }
  $lines = @('@echo off', 'setlocal')
  $rel = Get-WinRelativePath -From $TargetBinDir -To $Target
  if ($rel -and (-not [System.IO.Path]::IsPathRooted($rel)) -and (Test-AsciiText $rel)) {
    $relTarget = '%~dp0' + $rel.Replace('%', '%%')
    $lines += "if exist `"$relTarget`" (goto) 2>nul & node `"$relTarget`" %*"
  }
  $lines += 'for /f "tokens=2 delims=:." %%c in (''chcp'') do set "SB_CP=%%c"'
  $lines += 'chcp 65001 >nul'
  $lines += "(goto) 2>nul & chcp %SB_CP% >nul & node `"$pct`" %*"
  return (($lines -join "`r`n") + "`r`n")
}

function Get-WinShShimText {
  # Extensionless POSIX sh shim for Git Bash and hook commands (LF, UTF-8 without BOM). The path is forward-slashed
  # and single-quoted, so `$`, backticks, `%`, `!` and spaces in Windows folder names stay literal.
  param([string]$Target)
  $quoted = $Target.Replace('\', '/').Replace("'", "'\''")
  return "#!/bin/sh`n# swarmboard-managed-shim`nexec node '$quoted' `"`$@`"`n"
}

function Test-OwnShShim {
  # An extensionless file is ours when it carries the managed marker or has the unmarked shape of the same shim.
  param([string]$FilePath)
  if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) { return $false }
  try {
    $text = [System.IO.File]::ReadAllText($FilePath, (New-Object System.Text.UTF8Encoding($false)))
  } catch {
    return $false
  }
  if ($text.Length -gt 4096) { $text = $text.Substring(0, 4096) }
  return ($text.Contains('# swarmboard-managed-shim') -or [regex]::IsMatch($text, '^#!/bin/sh\n(?:#[^\n]*\n)*exec node ''[^\n]*\.mjs'' "\$@"\n?$'))
}

function Write-ShimText {
  # Writes UTF-8 without BOM, leaving an identical file untouched.
  param([string]$FilePath, [string]$Text)
  $bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes($Text)
  if (Test-Path -LiteralPath $FilePath -PathType Leaf) {
    $current = [System.IO.File]::ReadAllBytes($FilePath)
    if ([Convert]::ToBase64String($current) -eq [Convert]::ToBase64String($bytes)) { return }
  }
  [System.IO.File]::WriteAllBytes($FilePath, $bytes)
}

function Write-WinCmdShims {
  # Text launchers for each bin; `swarmboard setup` (run next unless -NoSetup) may add the native <name>.exe.
  # - <name>.cmd (hardened, CRLF) is always written.
  # - The extensionless sh shim is written only when there is no <name>.exe: MSYS treats `swarmboard` and
  #   `swarmboard.exe` as one name, so they must never sit side by side (one of ours next to an .exe is removed).
  # - An existing native <name>.exe / <name>.shim is never touched: the app path it runs does not change on update.
  param([string]$AppDirectory, [string]$TargetBinDir)
  if (-not (Test-Path -LiteralPath $TargetBinDir)) {
    New-Item -ItemType Directory -Path $TargetBinDir -Force | Out-Null
  }
  foreach ($binName in @('swarmboard', 'swarmboard-mcp', 'swarmboard-daemon')) {
    $targetMjs = Join-Paths @($AppDirectory, 'dist', 'bin', "$binName.mjs")
    Write-ShimText -FilePath (Join-Path $TargetBinDir "$binName.cmd") -Text (Get-WinCmdShimText -Target $targetMjs -TargetBinDir $TargetBinDir)
    $shPath = Join-Path $TargetBinDir $binName
    if (Test-Path -LiteralPath (Join-Path $TargetBinDir "$binName.exe") -PathType Leaf) {
      if (Test-OwnShShim -FilePath $shPath) {
        Remove-Item -LiteralPath $shPath -Force
      }
    } elseif ((Test-Path -LiteralPath $shPath) -and (-not (Test-OwnShShim -FilePath $shPath))) {
      Write-Warn "$shPath is not a swarmboard shim; left in place (Git Bash runs it for '$binName')"
    } else {
      Write-ShimText -FilePath $shPath -Text (Get-WinShShimText -Target $targetMjs)
    }
  }
}

function Test-SwarmboardShimText {
  # True when a .cmd shim runs one of our .mjs entry points, so uninstall never deletes a same-named file that
  # belongs to something else.
  param([string]$FilePath)
  try {
    $text = [System.IO.File]::ReadAllText($FilePath)
  } catch {
    return $false
  }
  return ($text -match 'swarmboard(-mcp|-daemon)?\.mjs')
}

function Remove-WinShims {
  # Removes every shim variant a Swarmboard installer can leave in BinDir: <name>.cmd, the extensionless sh shim,
  # the native <name>.exe launcher with its <name>.shim sidecar, and <name>.exe.old-* files left behind when a
  # launcher was running during an update. A file that cannot be deleted (for example a launcher that is still
  # running) is reported and skipped; it never fails the uninstall.
  param([string]$TargetBinDir, [switch]$WhatIfMode)
  if (-not (Test-Path -LiteralPath $TargetBinDir -PathType Container)) { return }
  foreach ($binName in @('swarmboard', 'swarmboard-mcp', 'swarmboard-daemon')) {
    $files = @()
    $cmdShim = Join-Path $TargetBinDir "$binName.cmd"
    if ((Test-Path -LiteralPath $cmdShim -PathType Leaf) -and (Test-SwarmboardShimText -FilePath $cmdShim)) {
      $files += $cmdShim
    }
    $shShim = Join-Path $TargetBinDir $binName
    if (Test-OwnShShim -FilePath $shShim) {
      $files += $shShim
    }
    foreach ($nativeFile in @((Join-Path $TargetBinDir "$binName.exe"), (Join-Path $TargetBinDir "$binName.shim"))) {
      if (Test-Path -LiteralPath $nativeFile -PathType Leaf) {
        $files += $nativeFile
      }
    }
    $stalePattern = '^' + [regex]::Escape($binName) + '\.exe\.old-\d+(-\d+)?$'
    $staleLaunchers = @(Get-ChildItem -LiteralPath $TargetBinDir -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match $stalePattern })
    foreach ($stale in $staleLaunchers) {
      $files += $stale.FullName
    }
    foreach ($file in $files) {
      if ($WhatIfMode) {
        Write-Log "[dry-run] would remove $file"
        continue
      }
      try {
        Remove-Item -LiteralPath $file -Force -ErrorAction Stop
      } catch {
        $removeErr = $_.Exception.Message
        $movedAside = $null
        if ($file.EndsWith('.exe', [System.StringComparison]::OrdinalIgnoreCase)) {
          # A running launcher cannot be deleted but can be renamed, which frees the command name right away.
          $aside = "$file.old-$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())"
          try {
            [System.IO.File]::Move($file, $aside)
            $movedAside = $aside
          } catch {
            $movedAside = $null
          }
        }
        if ($movedAside) {
          Write-Warn "$file is still running; renamed it to $movedAside (delete that file once the process exits)"
        } else {
          Write-Warn "could not remove ${file}: $removeErr (close any running swarmboard process and delete it by hand)"
        }
      }
    }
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
    if (-not $DryRun) {
      # An older CLI only knows its own .cmd shims; sweep any other shim variant this installer may have written.
      Remove-WinShims -TargetBinDir $BinDir
    }
    exit 0
  }

  Write-Log 'Swarmboard CLI not found; cleaning up local shims and app directory directly'
  Remove-WinShims -TargetBinDir $BinDir -WhatIfMode:$DryRun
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
    $Tarball = Resolve-UserPath $Tarball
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
      Invoke-WithoutProgress {
        Invoke-WebRequest -UseBasicParsing -Headers $headers -Uri "$baseUrl/$archiveName" -OutFile $ArchiveFile
        Invoke-WebRequest -UseBasicParsing -Headers $headers -Uri "$baseUrl/SHA256SUMS.txt" -OutFile $sumsFile
      } | Out-Null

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

  # Extract archive with built-in Windows tar.exe. tar.exe decodes its arguments in the ANSI code page, so a path
  # with characters outside it (a profile folder such as `José ж` holding %TEMP%, or a -Tarball path like that)
  # cannot be passed on its command line. Copy the archive to an ASCII name inside $TmpRoot and run tar from there
  # with relative ASCII arguments only; the working directory reaches tar through the wide-character API.
  $ExtractDir = Join-Path $TmpRoot 'extract'
  New-Item -ItemType Directory -Path $ExtractDir -Force | Out-Null
  $LocalArchive = Join-Path $TmpRoot 'archive.tar.gz'
  Copy-Item -LiteralPath $ArchiveFile -Destination $LocalArchive -Force
  Push-Location -LiteralPath $TmpRoot
  try {
    Invoke-Native -FilePath $TarExe -Arguments @('-xzf', 'archive.tar.gz', '-C', 'extract') | Out-Null
  } finally {
    Pop-Location
  }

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
    Write-Log "[dry-run] would write .cmd and sh shims into $BinDir"
    if ($HomeOverridden) {
      # Matches the real run below, which never edits User PATH for an isolated -HomeDir install.
      Write-Log '[dry-run] would leave User PATH unchanged (-HomeDir given)'
    } else {
      Add-ToUserPath -Directory $BinDir -WhatIfMode | Out-Null
    }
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

  # Stop daemon BEFORE swapping on Windows so file locks do not block the directory rename
  if ($IsUpdate -and $ExistingDbInfo) {
    Write-Log 'Stopping any running Swarmboard daemon before swapping binaries...'
    $stopCode = Invoke-ExistingCli -MjsPath $ExistingCliMjs -CmdPath $ExistingCliCmd -Arguments @('daemon', 'stop', '--db', $ExistingDbInfo.Db) -Quiet -AllowFailure
    if ($stopCode -eq 0) {
      Start-Sleep -Milliseconds 300
    }
  }

  # Staged directory swap with rollback on failure. Both steps are whole-directory renames on one volume
  # (Move-DirectoryAtomic), so each either completes or leaves its source untouched: a folder that is in use
  # (a shell whose current directory is inside it, Explorer, an editor, a scanner) makes the swap fail cleanly
  # with the old install still in place, instead of half-moving it.
  $InstallParent = [System.IO.Path]::GetDirectoryName($Dir)
  if (-not (Test-Path -LiteralPath $InstallParent)) {
    New-Item -ItemType Directory -Path $InstallParent -Force | Out-Null
  }
  $StageTarget = "$Dir.new.$PID"
  $OldBackup = "$Dir.old.$PID"
  if (Test-Path -LiteralPath $StageTarget) { Remove-Item -LiteralPath $StageTarget -Recurse -Force }
  if (Test-Path -LiteralPath $OldBackup) { Remove-Item -LiteralPath $OldBackup -Recurse -Force }

  # Stage beside $Dir. Renaming the extracted tree is instant when %TEMP% is on the same volume; otherwise copy it.
  try {
    try {
      [System.IO.Directory]::Move($ExtractedRoot, $StageTarget)
    } catch {
      Copy-Item -LiteralPath $ExtractedRoot -Destination $StageTarget -Recurse -Force
    }
  } catch {
    $stageErr = Get-ErrorText $_
    if (Test-Path -LiteralPath $StageTarget) {
      try { Remove-Item -LiteralPath $StageTarget -Recurse -Force -ErrorAction Stop } catch {}
    }
    Fail "Failed to stage the new app next to ${Dir}: $stageErr. The existing install was not changed."
  }

  $movedOld = $false
  try {
    if (Test-Path -LiteralPath $Dir) {
      Move-DirectoryAtomic -Source $Dir -Destination $OldBackup
      $movedOld = $true
    }
    Move-DirectoryAtomic -Source $StageTarget -Destination $Dir
  } catch {
    $swapErr = Get-ErrorText $_
    $rollbackErr = $null
    if ($movedOld) {
      if (Test-Path -LiteralPath $Dir) {
        $rollbackErr = "$Dir already exists"
      } else {
        try {
          Move-DirectoryAtomic -Source $OldBackup -Destination $Dir
        } catch {
          $rollbackErr = Get-ErrorText $_
        }
      }
    }
    if (Test-Path -LiteralPath $StageTarget) {
      try { Remove-Item -LiteralPath $StageTarget -Recurse -Force -ErrorAction Stop } catch {}
    }
    if ($rollbackErr) {
      Fail "Failed to move the new app into ${Dir}: $swapErr. Restoring the previous install also failed ($rollbackErr); it is intact at $OldBackup. Rename that folder back to $Dir to recover."
    }
    if (-not (Test-Path -LiteralPath $Dir)) {
      Fail "Could not move the new app into ${Dir}: $swapErr. Close anything using $InstallParent and run the installer again."
    }
    Fail "Could not replace ${Dir}: $swapErr. The existing install was left in place and still works. Close anything using that folder (a terminal whose current directory is inside it, Explorer windows, editors, running swarmboard processes) and run the installer again."
  }

  if (Test-Path -LiteralPath $OldBackup) {
    try {
      Remove-Item -LiteralPath $OldBackup -Recurse -Force -ErrorAction Stop
    } catch {
      Write-Warn "could not delete the previous install at ${OldBackup}: $(Get-ErrorText $_) (it is no longer used; delete it by hand)"
    }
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
