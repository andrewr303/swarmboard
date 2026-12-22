// Tests for install.sh update/backup/flags flow, swarmboard-install-update.command,
// Windows installer/updater scripts (swarmboard-install-update.cmd + install.ps1),
// and release packaging of installer scripts. All execution runs in isolated temp directories.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildWinCmdShim, buildWinShShim, WIN_SH_SHIM_MARKER } from '../../src/host/win-bins.ts'
import { IS_WIN } from '../platform.ts'

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')
const INSTALL_SH = path.join(REPO_ROOT, 'install.sh')
const COMMAND_SH = path.join(REPO_ROOT, 'swarmboard-install-update.command')
const INSTALL_COMMAND = path.join(REPO_ROOT, 'install.command')
const INSTALL_PS1 = path.join(REPO_ROOT, 'install.ps1')
const COMMAND_CMD = path.join(REPO_ROOT, 'swarmboard-install-update.cmd')
const BUILD_RELEASE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build-release.mjs')
const VERIFY_UPGRADE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'verify-upgrade.mjs')
// A folder name outside every single-byte ANSI code page (Latin, Cyrillic and CJK together): Windows tar.exe reads
// its argv in that code page, so such a path must never reach its command line.
const NON_ACP_NAME = 'Jos\u00e9 \u0436 \u674e'
const PKG_VERSION = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }).version

const tmpDirs: string[] = []
afterAll(() => {
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

function mkTmp(prefix: string): string {
  // .native: the runner's TEMP is an 8.3 short path (RUNNER~1) that PowerShell and the launcher report in long form.
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  tmpDirs.push(dir)
  return dir
}

function cleanEnv(home: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ...extra }
  delete env['SWARMBOARD_DB']
  delete env['SWARMBOARD_DIR']
  delete env['SWARMBOARD_URL']
  delete env['SWARMBOARD_AGENT']
  delete env['BOARD_PROFILE']
  delete env['FUSION_AGENT_ID']
  delete env['SWARMBOARD_TOKEN']
  delete env['BOARD_TOKEN']
  delete env['SWARMBOARD_INSTALL_DIR']
  delete env['SWARMBOARD_BIN_DIR']
  delete env['XDG_CONFIG_HOME']
  delete env['XDG_STATE_HOME']
  delete env['XDG_CACHE_HOME']
  delete env['XDG_RUNTIME_DIR']
  for (const [k, v] of Object.entries(extra)) {
    env[k] = v
  }
  return env
}

describe('installer scripts syntax and platform contracts', () => {
  it('install.sh, install.command and swarmboard-install-update.command pass POSIX sh -n syntax checks', () => {
    for (const scriptPath of [INSTALL_SH, INSTALL_COMMAND, COMMAND_SH]) {
      const res = spawnSync('sh', ['-n', scriptPath], { encoding: 'utf8' })
      expect(res.status, `sh -n ${path.basename(scriptPath)} stderr: ${res.stderr}`).toBe(0)
      expect(res.stderr).toBe('')
    }

    expect(fs.readFileSync(INSTALL_COMMAND, 'utf8').startsWith('#!/bin/sh\n')).toBe(true)
    const cmdSource = fs.readFileSync(COMMAND_SH, 'utf8')
    expect(cmdSource.startsWith('#!/bin/sh\n')).toBe(true)
    if (process.platform !== 'win32') {
      expect(fs.statSync(COMMAND_SH).mode & 0o111).toBeGreaterThan(0)
      expect(fs.statSync(INSTALL_SH).mode & 0o111).toBeGreaterThan(0)
    }
    expect(cmdSource).toContain(
      'Add the Swarmboard coordination note to the top of your global AGENTS.md / CLAUDE.md files so every coding agent uses the board? [Y/n] ',
    )
    expect(cmdSource).toContain('git pull --ff-only')
  })

  it('swarmboard-install-update.cmd uses CRLF endings, delegates to install.ps1, downloads fallback, and pauses', () => {
    const raw = fs.readFileSync(COMMAND_CMD, 'utf8')
    const crlfMatches = raw.match(/\r\n/g) ?? []
    const loneLfMatches = raw.replace(/\r\n/g, '').match(/\n/g) ?? []
    expect(crlfMatches.length).toBeGreaterThan(10)
    expect(loneLfMatches).toEqual([])
    expect(raw).toContain('powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*')
    expect(raw).toContain('https://raw.githubusercontent.com/andrewr303/swarmboard/main/install.ps1')
    expect(raw).toContain('swarmboard-install.ps1')
    expect(raw).toContain('%TEMP%\\swarmboard-install.ps1')
    // Pauses by default (double-click keeps the window open); SWARMBOARD_NO_PAUSE opts out for automation,
    // where `pause` would block forever on an open stdin pipe. The opt-out is documented in the header.
    expect(raw).toMatch(/\r\nif not defined SWARMBOARD_NO_PAUSE pause\r\n/i)
    expect(raw.split('setlocal')[0]).toContain('SWARMBOARD_NO_PAUSE=1')
    // Download without the PowerShell 5.1 progress bar, which slows Invoke-WebRequest several times over.
    expect(raw).toContain("$ProgressPreference = 'SilentlyContinue'; Invoke-WebRequest")
  })

  it('install.ps1 declares required flags, PS 5.1 compatibility, backup/swap/User-PATH safety, and no Machine PATH edits', () => {
    const ps1 = fs.readFileSync(INSTALL_PS1, 'utf8')

    // Required parameters
    for (const paramName of [
      '$Version',
      '$Dir',
      '$BinDir',
      '$Tarball',
      '$NoSetup',
      '$NoBackup',
      '$Instructions',
      '$NoInstructions',
      '$DryRun',
      '$Uninstall',
      '$PurgeData',
    ]) {
      expect(ps1, `missing parameter ${paramName}`).toContain(paramName)
    }

    // Core safety & Windows contract checks
    expect(ps1).toContain('22.18')
    expect(ps1).toContain('node:sqlite')
    expect(ps1).toContain('LOCALAPPDATA')
    expect(ps1).toContain('APPDATA')
    expect(ps1).toContain('SHA256SUMS.txt')
    expect(ps1).toContain('Get-FileHash -Algorithm SHA256')
    expect(ps1).toContain('tar.exe')
    expect(ps1).toContain('git pull --ff-only')
    expect(ps1).toContain('swarmboard.cmd')
    expect(ps1).toContain('swarmboard-mcp')
    expect(ps1).toContain('swarmboard-daemon')
    expect(ps1).toContain("GetEnvironmentVariable('Path', 'User')")
    expect(ps1).toContain("SetEnvironmentVariable('Path', $newUserPath, 'User')")
    expect(ps1).not.toMatch(/SetEnvironmentVariable\([^)]*['"]Machine['"]/)
    expect(ps1).toContain('IsInputRedirected')
    expect(ps1).toContain(
      'Add the Swarmboard coordination note to the top of your global AGENTS.md / CLAUDE.md files so every coding agent uses the board? [Y/n]',
    )
    // Stop daemon BEFORE staged swap on Windows
    const daemonStopIdx = ps1.indexOf("'daemon', 'stop'")
    const stagedSwapIdx = ps1.indexOf('Move-DirectoryAtomic -Source $StageTarget -Destination $Dir')
    expect(daemonStopIdx).toBeGreaterThan(0)
    expect(stagedSwapIdx).toBeGreaterThan(daemonStopIdx)
    // The swap is two whole-directory renames with rollback, never Move-Item (which half-moves a folder in use).
    expect(ps1).toContain('[System.IO.Directory]::Move($Source, $Destination)')
    expect(ps1).toContain('Move-DirectoryAtomic -Source $Dir -Destination $OldBackup')
    expect(ps1).toContain('Move-DirectoryAtomic -Source $OldBackup -Destination $Dir')
    expect(ps1).not.toMatch(/Move-Item\s+-/)

    // tar.exe reads argv in the ANSI code page: it only ever gets relative ASCII names, run from inside $TmpRoot.
    expect(ps1).toContain("Invoke-Native -FilePath $TarExe -Arguments @('-xzf', 'archive.tar.gz', '-C', 'extract')")
    expect(ps1).toContain('Push-Location -LiteralPath $TmpRoot')
    // Downloads run without the progress bar; relative paths follow the PowerShell location.
    expect(ps1).toContain("$ProgressPreference = 'SilentlyContinue'")
    expect(ps1).toContain('Invoke-WithoutProgress {')
    expect(ps1).toContain('(Get-Location -PSProvider FileSystem).ProviderPath')
    for (const p of ['$HomeDir', '$Dir', '$BinDir', '$Tarball']) {
      expect(ps1).toContain(`${p} = Resolve-UserPath ${p}`)
    }
    expect(ps1).not.toContain('GetFullPath($')

    // Shim text mirrors buildWinCmdShim / buildWinShShim (src/host/win-bins.ts); the Windows flows compare bytes.
    expect(buildWinCmdShim('C:\\a\\swarmboard.mjs')).toBe('@echo off\r\n(goto) 2>nul & node "C:\\a\\swarmboard.mjs" %*\r\n')
    expect(ps1).toContain('return "@echo off`r`n(goto) 2>nul & node `"$pct`" %*`r`n"')
    expect(ps1).toContain(`'for /f "tokens=2 delims=:." %%c in (''chcp'') do set "SB_CP=%%c"'`)
    expect(ps1).toContain('"(goto) 2>nul & chcp %SB_CP% >nul & node `"$pct`" %*"')
    expect(buildWinShShim('C:\\a\\swarmboard.mjs')).toBe(`#!/bin/sh\n${WIN_SH_SHIM_MARKER}\nexec node 'C:/a/swarmboard.mjs' "$@"\n`)
    expect(ps1).toContain(`return "#!/bin/sh\`n${WIN_SH_SHIM_MARKER}\`nexec node '$quoted' \`"\`$@\`"\`n"`)

    // PowerShell 5.1 compatibility guards (no PS 7+ null-coalescing or -AsHashtable, TLS 1.2 + -UseBasicParsing)
    expect(ps1).not.toContain('-AsHashtable')
    expect(ps1).not.toContain('??')
    expect(ps1).toContain('[Net.SecurityProtocolType]::Tls12')
    expect(ps1).toContain('-UseBasicParsing')
    expect(ps1).toContain('UTF8Encoding($false)')
  })

  it('release scripts keep their POSIX tar calls and give Windows tar.exe only System32 + ASCII arguments', () => {
    const build = fs.readFileSync(BUILD_RELEASE_SCRIPT, 'utf8')
    // POSIX invocations are unchanged; the win32 branch runs tar inside the folder with ASCII names only.
    expect(build).toContain("execFileSync(TAR, ['-czf', standalonePath, '-C', stageParent, bundleFolderName], {")
    expect(build).toContain("return execFileSync(TAR, ['-tzf', archivePath], {")
    expect(build).toContain("execFileSync(TAR, ['-czf', standaloneFilename, bundleFolderName], {")
    expect(build).toContain("execFileSync(TAR, ['-tzf', path.basename(archivePath)], {")
    const verify = fs.readFileSync(VERIFY_UPGRADE_SCRIPT, 'utf8')
    // Under Git Bash a bare `tar.exe` is GNU tar, which reads `C:\...` as host:path; win32 prefers System32\tar.exe.
    expect(verify).toContain("const tarBin = IS_WIN ? resolveWindowsTar() : 'tar'")
    expect(verify).toContain("path.join(process.env['SystemRoot'] || 'C:\\\\Windows', 'System32', 'tar.exe')")
  })

  it('scripts/build-release.mjs packages installer scripts alongside archives and includes them in SHA256SUMS.txt', () => {
    const outDir = mkTmp('sb-rel-installers-')
    const raw = execFileSync(
      process.execPath,
      [BUILD_RELEASE_SCRIPT, '--skip-build', '--skip-npm-pack', '--out', outDir, '--json'],
      { encoding: 'utf8' },
    )
    const report = JSON.parse(raw) as {
      ok: boolean
      installers: { filename: string; path: string; sha256: string }[]
      checksumsPath: string
    }
    expect(report.ok).toBe(true)
    const names = report.installers.map((i) => i.filename).sort()
    expect(names).toEqual([
      'install.command',
      'install.ps1',
      'install.sh',
      'swarmboard-install-update.cmd',
      'swarmboard-install-update.command',
    ])
    const sums = fs.readFileSync(report.checksumsPath, 'utf8')
    for (const inst of report.installers) {
      expect(fs.existsSync(inst.path)).toBe(true)
      const actual = createHash('sha256').update(fs.readFileSync(inst.path)).digest('hex')
      expect(actual).toBe(inst.sha256)
      expect(sums).toContain(`${inst.sha256}  ${inst.filename}`)
    }
  })
})

// These run the POSIX installers under `sh`; Windows is covered by the install.ps1 flows below.
describe.skipIf(IS_WIN)('install.sh and swarmboard-install-update.command update flows (isolated temp HOME)', () => {
  let tarballPath = ''

  beforeAll(() => {
    const relOut = mkTmp('sb-upd-rel-')
    const raw = execFileSync(
      process.execPath,
      [BUILD_RELEASE_SCRIPT, '--skip-build', '--skip-npm-pack', '--out', relOut, '--json'],
      { encoding: 'utf8' },
    )
    const report = JSON.parse(raw) as { artifacts: { kind: string; path: string }[] }
    tarballPath = report.artifacts.find((a) => a.kind === 'standalone')!.path
    expect(fs.existsSync(tarballPath)).toBe(true)
  }, 30_000)

  it('fresh install -> post message -> update creates verified backup, preserves data, and never prunes old backups', () => {
    const home = mkTmp('sb-upd-home-')
    const appDir = path.join(mkTmp('sb-upd-app-'), 'app')
    const binDir = mkTmp('sb-upd-bin-')
    const env = cleanEnv(home)
    const backupsDir = path.join(home, '.local', 'state', 'swarmboard', 'backups')

    // 1. Fresh install: no existing DB, so backups dir is not created
    const fresh = spawnSync(
      'sh',
      [INSTALL_SH, '--tarball', tarballPath, '--home', home, '--dir', appDir, '--bin-dir', binDir],
      { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 30_000 },
    )
    expect(fresh.status, `fresh stderr: ${fresh.stderr}\nstdout: ${fresh.stdout}`).toBe(0)
    expect(fs.existsSync(backupsDir)).toBe(false)

    // 2. Post a message to the installed global board
    const cliBin = path.join(binDir, 'swarmboard')
    const postRes = execFileSync(
      cliBin,
      ['post', 'general', 'message-before-update-42', '--as', 'claude', '--json'],
      { cwd: os.tmpdir(), env, encoding: 'utf8' },
    )
    expect(Number((JSON.parse(postRes) as { id: string }).id)).toBeGreaterThan(0)

    // 3. First update install -> must back up board.db into <stateDir>/backups/board-<UTC>.db
    const upd1 = spawnSync(
      'sh',
      [INSTALL_SH, '--tarball', tarballPath, '--home', home, '--dir', appDir, '--bin-dir', binDir],
      { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 30_000 },
    )
    expect(upd1.status, `upd1 stderr: ${upd1.stderr}\nstdout: ${upd1.stdout}`).toBe(0)
    expect(upd1.stdout).toContain('Backed up board database to')
    expect(fs.existsSync(backupsDir)).toBe(true)

    const dbBackups1 = fs.readdirSync(backupsDir).filter((f) => f.endsWith('.db'))
    expect(dbBackups1).toHaveLength(1)
    expect(dbBackups1[0]).toMatch(/^board-\d{8}T\d{6}Z(?:-\d+)?\.db$/)

    // Verify backup snapshot integrity, .jsonl sidecar copy, and that it captured our posted message
    const bakDbPath = path.join(backupsDir, dbBackups1[0]!)
    expect(fs.existsSync(`${bakDbPath}.jsonl`)).toBe(true)
    const bakDb = new DatabaseSync(bakDbPath, { readOnly: true })
    try {
      const check = bakDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string }
      expect(check.integrity_check).toBe('ok')
      const row = bakDb
        .prepare("SELECT text FROM board_messages WHERE text LIKE '%message-before-update-42%'")
        .get() as { text?: string } | undefined
      expect(row?.text).toContain('message-before-update-42')
    } finally {
      bakDb.close()
    }

    // Original message is still readable via the updated CLI
    const readOut = execFileSync(cliBin, ['read', 'general', '--as', 'claude', '--json'], {
      cwd: os.tmpdir(),
      env,
      encoding: 'utf8',
    })
    expect(readOut).toContain('message-before-update-42')

    // 4. Second update install -> must keep previous backup AND add a new one (never delete/prune)
    const upd2 = spawnSync(
      'sh',
      [INSTALL_SH, '--tarball', tarballPath, '--home', home, '--dir', appDir, '--bin-dir', binDir],
      { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 30_000 },
    )
    expect(upd2.status, `upd2 stderr: ${upd2.stderr}`).toBe(0)
    const dbBackups2 = fs.readdirSync(backupsDir).filter((f) => f.endsWith('.db'))
    expect(dbBackups2).toHaveLength(2)
    expect(dbBackups2).toContain(dbBackups1[0])
  }, 60_000)

  it('--no-backup skips backup, --dry-run only previews, and --no-instructions / --instructions toggle instruction files', () => {
    const home = mkTmp('sb-nobak-home-')
    fs.writeFileSync(path.join(home, 'AGENTS.md'), '# Existing User Agents\n')
    const appDir = path.join(mkTmp('sb-nobak-app-'), 'app')
    const binDir = mkTmp('sb-nobak-bin-')
    const env = cleanEnv(home)
    const backupsDir = path.join(home, '.local', 'state', 'swarmboard', 'backups')

    // Fresh install with --no-instructions
    const fresh = spawnSync(
      'sh',
      [INSTALL_SH, '--tarball', tarballPath, '--home', home, '--dir', appDir, '--bin-dir', binDir, '--no-instructions'],
      { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 30_000 },
    )
    expect(fresh.status, fresh.stderr).toBe(0)
    expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')).toBe('# Existing User Agents\n')

    // --dry-run update reports planned backup without creating backups dir
    const dry = spawnSync(
      'sh',
      [INSTALL_SH, '--tarball', tarballPath, '--home', home, '--dir', appDir, '--bin-dir', binDir, '--dry-run', '--no-instructions'],
      { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 30_000 },
    )
    expect(dry.status, dry.stderr).toBe(0)
    expect(dry.stdout).toContain('[dry-run] would back up')
    expect(fs.existsSync(backupsDir)).toBe(false)

    // Update with --no-backup and --no-instructions -> skips backup and keeps AGENTS.md untouched
    const noBak = spawnSync(
      'sh',
      [INSTALL_SH, '--tarball', tarballPath, '--home', home, '--dir', appDir, '--bin-dir', binDir, '--no-backup', '--no-instructions'],
      { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 30_000 },
    )
    expect(noBak.status, noBak.stderr).toBe(0)
    expect(noBak.stdout).toContain('Skipping pre-update backup (--no-backup)')
    expect(fs.existsSync(backupsDir)).toBe(false)
    expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')).toBe('# Existing User Agents\n')

    // Update with --no-backup and --instructions -> adds Swarmboard block to AGENTS.md
    const withInstr = spawnSync(
      'sh',
      [INSTALL_SH, '--tarball', tarballPath, '--home', home, '--dir', appDir, '--bin-dir', binDir, '--no-backup', '--instructions'],
      { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 30_000 },
    )
    expect(withInstr.status, withInstr.stderr).toBe(0)
    expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')).toContain('<!-- swarmboard:universal:start -->')
  }, 60_000)

  it('aborts update and leaves existing install untouched when pre-update backup fails (unless --no-backup)', () => {
    const home = mkTmp('sb-failbak-home-')
    const appDir = path.join(mkTmp('sb-failbak-app-'), 'app')
    const binDir = mkTmp('sb-failbak-bin-')
    const env = cleanEnv(home)

    const fresh = spawnSync(
      'sh',
      [INSTALL_SH, '--tarball', tarballPath, '--home', home, '--dir', appDir, '--bin-dir', binDir],
      { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 30_000 },
    )
    expect(fresh.status, fresh.stderr).toBe(0)

    // Plant marker and simulate a failing existing CLI on `backup`
    const markerFile = path.join(appDir, 'EXISTING_INSTALL_MARKER')
    fs.writeFileSync(markerFile, 'do-not-overwrite\n')
    const existingCli = path.join(appDir, 'dist', 'bin', 'swarmboard.mjs')
    const failingStub = '#!/usr/bin/env node\nconsole.error("simulated backup failure");\nprocess.exit(2);\n'
    fs.writeFileSync(existingCli, failingStub, { mode: 0o755 })

    // Update without --no-backup MUST abort and leave the existing install completely untouched
    const aborted = spawnSync(
      'sh',
      [INSTALL_SH, '--tarball', tarballPath, '--home', home, '--dir', appDir, '--bin-dir', binDir],
      { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 30_000 },
    )
    expect(aborted.status).not.toBe(0)
    expect(aborted.stderr).toContain('pre-update backup')
    expect(aborted.stderr).toContain('--no-backup')
    expect(fs.existsSync(markerFile)).toBe(true)
    expect(fs.readFileSync(existingCli, 'utf8')).toBe(failingStub)

    // Re-running with --no-backup proceeds cleanly and replaces the install
    const bypassed = spawnSync(
      'sh',
      [INSTALL_SH, '--tarball', tarballPath, '--home', home, '--dir', appDir, '--bin-dir', binDir, '--no-backup'],
      { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 30_000 },
    )
    expect(bypassed.status, bypassed.stderr).toBe(0)
    expect(fs.existsSync(markerFile)).toBe(false)
    expect(execFileSync(path.join(binDir, 'swarmboard'), ['--version'], { cwd: os.tmpdir(), env, encoding: 'utf8' })).toContain(
      PKG_VERSION,
    )
  }, 60_000)

  it('respects XDG_STATE_HOME when backing up an existing global board DB', () => {
    const home = mkTmp('sb-xdg-home-')
    const xdgState = mkTmp('sb-xdg-state-')
    const appDir = path.join(mkTmp('sb-xdg-app-'), 'app')
    const binDir = mkTmp('sb-xdg-bin-')
    // Set HOME + XDG_STATE_HOME without passing --home so install.sh honors XDG_STATE_HOME
    const env = cleanEnv(home, { XDG_STATE_HOME: xdgState })

    const fresh = spawnSync(
      'sh',
      [INSTALL_SH, '--tarball', tarballPath, '--dir', appDir, '--bin-dir', binDir, '--no-setup'],
      { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 30_000 },
    )
    expect(fresh.status, fresh.stderr).toBe(0)

    const xdgDb = path.join(xdgState, 'swarmboard', 'global', 'board.db')
    const initRes = spawnSync(path.join(binDir, 'swarmboard'), ['init', '--db', xdgDb, '--json'], {
      cwd: os.tmpdir(),
      env,
      encoding: 'utf8',
    })
    expect(initRes.status, initRes.stderr).toBe(0)

    const upd = spawnSync(
      'sh',
      [INSTALL_SH, '--tarball', tarballPath, '--dir', appDir, '--bin-dir', binDir, '--no-setup'],
      { cwd: os.tmpdir(), env, encoding: 'utf8', timeout: 30_000 },
    )
    expect(upd.status, upd.stderr).toBe(0)
    const xdgBackupsDir = path.join(xdgState, 'swarmboard', 'backups')
    expect(fs.existsSync(xdgBackupsDir)).toBe(true)
    const files = fs.readdirSync(xdgBackupsDir).filter((f) => f.endsWith('.db'))
    expect(files).toHaveLength(1)
  }, 60_000)

  it('swarmboard-install-update.command runs non-interactively without hanging (--tarball and --skip-build)', () => {
    const home = mkTmp('sb-cmd-home-')
    fs.writeFileSync(path.join(home, 'AGENTS.md'), '# User rules\n')
    const appDir = path.join(mkTmp('sb-cmd-app-'), 'app')
    const binDir = mkTmp('sb-cmd-bin-')
    const env = cleanEnv(home)

    // 1. Fresh install via --tarball (non-TTY defaults to --instructions and never hangs)
    const fresh = spawnSync(
      'sh',
      [COMMAND_SH, '--tarball', tarballPath, '--home', home, '--dir', appDir, '--bin-dir', binDir, '--no-pause'],
      { cwd: os.tmpdir(), env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 30_000 },
    )
    expect(fresh.status, `cmd fresh stderr: ${fresh.stderr}\nstdout: ${fresh.stdout}`).toBe(0)
    expect(fresh.stdout).toContain('fresh install')
    expect(fresh.stdout).toContain(`v${PKG_VERSION}`)
    expect(fresh.stdout).toContain('swarmboard open')
    expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')).toContain('<!-- swarmboard:universal:start -->')

    // 2. Update via source checkout --skip-build -> detects existing version, creates backup, prints summary
    const upd = spawnSync(
      'sh',
      [COMMAND_SH, '--skip-build', '--home', home, '--dir', appDir, '--bin-dir', binDir, '--no-pause', '--no-instructions'],
      { cwd: os.tmpdir(), env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 30_000 },
    )
    expect(upd.status, `cmd upd stderr: ${upd.stderr}\nstdout: ${upd.stdout}`).toBe(0)
    expect(upd.stdout).toContain(`Existing Swarmboard installation detected (v${PKG_VERSION})`)
    expect(upd.stdout).toContain('Backup created:')
    expect(upd.stdout).toContain('swarmboard open')
    const backupsDir = path.join(home, '.local', 'state', 'swarmboard', 'backups')
    expect(fs.readdirSync(backupsDir).filter((f) => f.endsWith('.db'))).toHaveLength(1)
  }, 60_000)
})

describe.skipIf(!IS_WIN)('install.ps1 flows (isolated -HomeDir)', () => {
  let tarballPath = ''

  beforeAll(() => {
    // Stage (TEMP) and write (--out) the release under folders tar.exe cannot name in its ANSI argv, so this also
    // proves build-release.mjs keeps such paths off tar's command line. Every test below installs from that path.
    const relBase = mkTmp('sb-ps1-rel-')
    const relOut = path.join(relBase, `out ${NON_ACP_NAME}`)
    const stageTemp = path.join(relBase, `tmp ${NON_ACP_NAME}`)
    fs.mkdirSync(stageTemp, { recursive: true })
    const raw = execFileSync(
      process.execPath,
      [BUILD_RELEASE_SCRIPT, '--skip-build', '--skip-npm-pack', '--out', relOut, '--json'],
      { encoding: 'utf8', env: { ...process.env, TEMP: stageTemp, TMP: stageTemp } },
    )
    const report = JSON.parse(raw) as { artifacts: { kind: string; path: string }[] }
    tarballPath = report.artifacts.find((a) => a.kind === 'standalone')!.path
    expect(fs.existsSync(tarballPath)).toBe(true)
    expect(fs.readdirSync(stageTemp)).toEqual([])
  }, 60_000)

  const runPs1 = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', INSTALL_PS1, ...args],
      { cwd: os.tmpdir(), encoding: 'utf8', timeout: 120_000, windowsHide: true, env: { ...process.env, ...env } },
    )

  const cliVersion = (appDir: string) =>
    spawnSync(process.execPath, [path.join(appDir, 'dist', 'bin', 'swarmboard.mjs'), '--version'], {
      cwd: os.tmpdir(),
      encoding: 'utf8',
      windowsHide: true,
    }).stdout

  it('a swap blocked by a process inside the app dir fails cleanly and leaves the previous install runnable', async () => {
    const root = mkTmp('sb-ps1-lock-')
    const appDir = path.join(root, 'app')
    const base = ['-Tarball', tarballPath, '-HomeDir', path.join(root, 'home'), '-Dir', appDir, '-BinDir', path.join(root, 'bin'), '-NoSetup']
    const fresh = runPs1(base)
    expect(fresh.status, `fresh stdout: ${fresh.stdout}\nstderr: ${fresh.stderr}`).toBe(0)
    const fileCount = (dir: string) => fs.readdirSync(dir, { recursive: true }).length
    const installedFiles = fileCount(appDir)
    const leftovers = () => fs.readdirSync(root).filter((n) => /^app\.(new|old)\./.test(n))

    // A process whose working directory is inside the app (a terminal cd'd into it) blocks renaming the folder.
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: path.join(appDir, 'dist'),
      stdio: 'ignore',
      windowsHide: true,
    })
    try {
      await once(holder, 'spawn')
      const locked = runPs1(base)
      expect(locked.status, `locked stdout: ${locked.stdout}`).toBe(1)
      expect(locked.stdout).toContain(`Could not replace ${appDir}`)
      expect(locked.stdout).toContain('The existing install was left in place and still works')
      expect(fileCount(appDir)).toBe(installedFiles)
      expect(cliVersion(appDir)).toContain(PKG_VERSION)
      expect(leftovers()).toEqual([])
    } finally {
      holder.kill()
    }
    await once(holder, 'exit')

    const retried = runPs1(base)
    expect(retried.status, `retry stdout: ${retried.stdout}\nstderr: ${retried.stderr}`).toBe(0)
    expect(cliVersion(appDir)).toContain(PKG_VERSION)
    expect(leftovers()).toEqual([])
  }, 180_000)

  it('installs when %TEMP%, the tarball and the home folder are outside the ANSI code page', () => {
    const root = path.join(mkTmp('sb-ps1-acp-'), NON_ACP_NAME)
    const tempDir = path.join(root, 'Temp')
    fs.mkdirSync(tempDir, { recursive: true })
    const localTarball = path.join(root, 'rel.tar.gz')
    fs.copyFileSync(tarballPath, localTarball)
    const home = path.join(root, 'home')
    const appDir = path.join(home, 'app')
    const res = runPs1(['-Tarball', localTarball, '-HomeDir', home, '-Dir', appDir, '-BinDir', path.join(home, 'bin'), '-NoSetup'], {
      TEMP: tempDir,
      TMP: tempDir,
    })
    expect(res.status, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(0)
    expect(cliVersion(appDir)).toContain(PKG_VERSION)
    expect(fs.readdirSync(tempDir)).toEqual([])
  }, 120_000)

  it('writes .cmd and sh shims byte-identical to win-bins.ts, never beside a native .exe, and usable under code page 437', () => {
    const home = path.join(mkTmp('sb-ps1-shims-'), NON_ACP_NAME)
    const appDir = path.join(home, '.local', 'share', 'swarmboard', 'app')
    const binDir = path.join(home, '.local', 'bin')
    fs.mkdirSync(binDir, { recursive: true })
    // State from an earlier `swarmboard setup`: a native launcher + sidecar for `swarmboard`, with a stale sh shim of
    // ours beside it; plus a foreign extensionless `swarmboard-daemon` that is not ours.
    const exeBytes = Buffer.from('MZ stand-in for a compiled launcher')
    fs.writeFileSync(path.join(binDir, 'swarmboard.exe'), exeBytes)
    fs.writeFileSync(path.join(binDir, 'swarmboard.shim'), 'sidecar\n')
    fs.writeFileSync(path.join(binDir, 'swarmboard'), buildWinShShim('C:\\old\\dist\\bin\\swarmboard.mjs'))
    fs.writeFileSync(path.join(binDir, 'swarmboard-daemon'), '#!/bin/sh\necho another tool\n')

    const res = runPs1(['-Tarball', tarballPath, '-HomeDir', home, '-Dir', appDir, '-BinDir', binDir, '-NoSetup'])
    expect(res.status, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(0)
    const target = (name: string) => path.join(appDir, 'dist', 'bin', `${name}.mjs`)
    for (const name of ['swarmboard', 'swarmboard-mcp', 'swarmboard-daemon']) {
      expect(fs.readFileSync(path.join(binDir, `${name}.cmd`)).equals(Buffer.from(buildWinCmdShim(target(name), { binDir }), 'utf8')), name).toBe(true)
    }
    // Non-ASCII install path: the .cmd reaches the app through %~dp0 and an ASCII relative path.
    expect(fs.readFileSync(path.join(binDir, 'swarmboard.cmd'), 'utf8')).toContain('"%~dp0..\\share\\swarmboard\\app\\dist\\bin\\swarmboard.mjs"')
    expect(fs.readFileSync(path.join(binDir, 'swarmboard-mcp'), 'utf8')).toBe(buildWinShShim(target('swarmboard-mcp')))
    // The native launcher is untouched and our sh shim beside it is gone (MSYS sees `swarmboard` and `swarmboard.exe`
    // as one name); the foreign file is left alone with a warning.
    expect(fs.readFileSync(path.join(binDir, 'swarmboard.exe')).equals(exeBytes)).toBe(true)
    expect(fs.readFileSync(path.join(binDir, 'swarmboard.shim'), 'utf8')).toBe('sidecar\n')
    expect(fs.existsSync(path.join(binDir, 'swarmboard'))).toBe(false)
    expect(fs.readFileSync(path.join(binDir, 'swarmboard-daemon'), 'utf8')).toBe('#!/bin/sh\necho another tool\n')
    expect(res.stdout).toContain('swarmboard-daemon is not a swarmboard shim; left in place')

    // cmd decodes batch files in the console code page: the shim must still find the app under an OEM page (437).
    // The caller's code page is restored on the same line; skip when there is no console to switch.
    const comspec = process.env['ComSpec'] ?? 'cmd.exe'
    const cp = /(\d+)/.exec(spawnSync(comspec, ['/d', '/c', 'chcp'], { encoding: 'utf8', windowsHide: true }).stdout ?? '')?.[1]
    if (cp) {
      const run = spawnSync(comspec, ['/d', '/c', `chcp 437 >nul & swarmboard.cmd --version & chcp ${cp} >nul`], {
        cwd: binDir,
        encoding: 'utf8',
        windowsHide: true,
      })
      expect(run.stdout, run.stderr).toContain(`swarmboard ${PKG_VERSION}`)
    }
  }, 120_000)

  it('resolves relative -Tarball/-HomeDir/-Dir/-BinDir against the PowerShell location, not the process cwd', () => {
    const root = mkTmp('sb-ps1-relpath-')
    fs.copyFileSync(tarballPath, path.join(root, 'rel.tar.gz'))
    const q = (s: string) => `'${s.replace(/'/g, "''")}'`
    const script = `Set-Location -LiteralPath ${q(root)}; & ${q(INSTALL_PS1)} -Tarball .\\rel.tar.gz -HomeDir .\\home -Dir .\\app\\ -BinDir bin -NoSetup -DryRun`
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      cwd: os.tmpdir(),
      encoding: 'utf8',
      timeout: 120_000,
      windowsHide: true,
    })
    expect(res.status, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(0)
    expect(res.stdout).toContain(`Using local standalone archive: ${path.join(root, 'rel.tar.gz')}`)
    // The trailing separator in `.\app\` is dropped, so the staging folders stay siblings of the app dir.
    expect(/would install standalone app into (.+?)\r?\n/.exec(res.stdout)?.[1]).toBe(path.join(root, 'app'))
    expect(res.stdout).toContain(path.join(root, 'bin'))
    // A real -HomeDir run never edits User PATH, so the dry run must not claim it would.
    expect(res.stdout).toContain('would leave User PATH unchanged (-HomeDir given)')
    expect(res.stdout).not.toContain('to User PATH')
  }, 120_000)

  it('-Uninstall without a CLI removes every shim variant, keeps foreign files, and never fails on a running launcher', async () => {
    const root = mkTmp('sb-ps1-unin-')
    const appDir = path.join(root, 'app')
    const binDir = path.join(root, 'bin')
    fs.mkdirSync(appDir, { recursive: true })
    fs.mkdirSync(binDir, { recursive: true })
    const mjs = (name: string) => path.join(appDir, 'dist', 'bin', `${name}.mjs`)
    const write = (name: string, text: string) => fs.writeFileSync(path.join(binDir, name), text)
    write('swarmboard.cmd', `@echo off\r\nnode "${mjs('swarmboard')}" %*\r\n`)
    write('swarmboard-daemon.cmd', `@echo off\r\nnode "${mjs('swarmboard-daemon')}" %*\r\n`)
    write('swarmboard', `#!/bin/sh\nexec node '${mjs('swarmboard').replace(/\\/g, '/')}' "$@"\n`)
    write('swarmboard.shim', `${mjs('swarmboard')}\n`)
    write('swarmboard-mcp.shim', `${mjs('swarmboard-mcp')}\n`)
    write('swarmboard-mcp', '#!/bin/sh\necho another tool\n') // foreign: kept
    write('other.cmd', '@echo off\r\necho unrelated\r\n') // unrelated: kept
    const ping = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'PING.EXE')
    for (const name of ['swarmboard.exe', 'swarmboard-mcp.exe', 'swarmboard.exe.old-1700000000000']) {
      fs.copyFileSync(ping, path.join(binDir, name))
    }
    // A launcher that is still running cannot be deleted; it is renamed aside instead and the uninstall succeeds.
    const busy = spawn(path.join(binDir, 'swarmboard-mcp.exe'), ['-n', '60', '127.0.0.1'], { stdio: 'ignore', windowsHide: true })
    try {
      await once(busy, 'spawn')
      const base = ['-Uninstall', '-HomeDir', path.join(root, 'home'), '-Dir', appDir, '-BinDir', binDir]
      const dry = runPs1([...base, '-DryRun'])
      expect(dry.status, `dry stdout: ${dry.stdout}\nstderr: ${dry.stderr}`).toBe(0)
      expect(fs.readdirSync(binDir)).toHaveLength(10)

      const res = runPs1(base)
      expect(res.status, `stdout: ${res.stdout}\nstderr: ${res.stderr}`).toBe(0)
      expect(res.stdout).toContain('Uninstall complete.')
      expect(res.stdout).toContain('swarmboard-mcp.exe is still running; renamed it to')
      const left = fs.readdirSync(binDir).sort()
      expect(left.filter((n) => !/^swarmboard-mcp\.exe\.old-\d+$/.test(n))).toEqual(['other.cmd', 'swarmboard-mcp'])
      expect(left).toHaveLength(3)
      expect(fs.existsSync(appDir)).toBe(false)
    } finally {
      busy.kill()
    }
    await once(busy, 'exit')

    // Once the launcher exits, the next uninstall sweeps the renamed copy too.
    const again = runPs1(['-Uninstall', '-HomeDir', path.join(root, 'home'), '-Dir', appDir, '-BinDir', binDir])
    expect(again.status, `again stdout: ${again.stdout}\nstderr: ${again.stderr}`).toBe(0)
    expect(fs.readdirSync(binDir).sort()).toEqual(['other.cmd', 'swarmboard-mcp'])
  }, 120_000)

  it('swarmboard-install-update.cmd pauses by default and skips the pause when SWARMBOARD_NO_PAUSE is set', () => {
    const root = mkTmp('sb-cmd-pause-')
    const localTarball = path.join(root, 'rel.tar.gz')
    fs.copyFileSync(tarballPath, localTarball)
    const args = ['-Tarball', localTarball, '-HomeDir', path.join(root, 'home'), '-Dir', path.join(root, 'app'), '-BinDir', path.join(root, 'bin'), '-DryRun', '-NoSetup']
    const line = [COMMAND_CMD, ...args].map((a) => (a.startsWith('-') ? a : `"${a}"`)).join(' ')
    const run = (noPause: boolean) => {
      const env: NodeJS.ProcessEnv = { ...process.env }
      delete env['SWARMBOARD_NO_PAUSE']
      if (noPause) env['SWARMBOARD_NO_PAUSE'] = '1'
      // stdin is NUL here, so even the default `pause` returns at once instead of waiting for a key.
      return spawnSync(process.env['ComSpec'] ?? 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
        cwd: os.tmpdir(),
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 120_000,
        windowsHide: true,
        windowsVerbatimArguments: true,
      })
    }
    const paused = run(false)
    expect(paused.status, `stdout: ${paused.stdout}\nstderr: ${paused.stderr}`).toBe(0)
    expect(paused.stdout).toContain('[dry-run] would install standalone app')
    expect(paused.stdout).toContain('Press any key to continue')
    const skipped = run(true)
    expect(skipped.status, `stdout: ${skipped.stdout}\nstderr: ${skipped.stderr}`).toBe(0)
    expect(skipped.stdout).toContain('[dry-run] would install standalone app')
    expect(skipped.stdout).not.toContain('Press any key to continue')
  }, 120_000)

  it('fresh install, then an update that backs up the board and keeps exactly one coordination note', () => {
    const home = mkTmp('sb-ps1-home-')
    const appDir = path.join(mkTmp('sb-ps1-app-'), 'app')
    const binDir = mkTmp('sb-ps1-bin-')
    const base = ['-Tarball', tarballPath, '-HomeDir', home, '-Dir', appDir, '-BinDir', binDir]
    const agentsMd = path.join(home, 'AGENTS.md')
    fs.writeFileSync(agentsMd, '# Mine\n')
    const START = '<!-- swarmboard:universal:start -->'

    const fresh = runPs1([...base, '-Instructions'])
    expect(fresh.status, `fresh stderr: ${fresh.stderr}\nstdout: ${fresh.stdout}`).toBe(0)
    expect(fresh.stdout).toContain('No existing Swarmboard installation detected')
    for (const name of ['swarmboard', 'swarmboard-mcp', 'swarmboard-daemon']) {
      expect(fs.existsSync(path.join(binDir, `${name}.cmd`)), name).toBe(true)
    }
    expect(fs.readFileSync(agentsMd, 'utf8').split(START).length - 1).toBe(1)

    // Post through the installed CLI, with the profile pointing at the isolated home.
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    }
    for (const k of ['SWARMBOARD_DB', 'SWARMBOARD_DIR', 'SWARMBOARD_URL', 'BOARD_URL', 'SWARMBOARD_TOKEN', 'BOARD_TOKEN']) delete env[k]
    const cli = path.join(appDir, 'dist', 'bin', 'swarmboard.mjs')
    const post = spawnSync(process.execPath, [cli, 'post', 'general', 'message-before-update-42', '--as', 'claude', '--json'], {
      cwd: os.tmpdir(),
      env,
      encoding: 'utf8',
      windowsHide: true,
    })
    expect(post.status, `post stderr: ${post.stderr}`).toBe(0)

    // Update without any instructions flag: the note is already there, so there is no prompt and no second copy.
    const upd = runPs1(base)
    expect(upd.status, `upd stderr: ${upd.stderr}\nstdout: ${upd.stdout}`).toBe(0)
    expect(upd.stdout).toContain('Existing Swarmboard installation detected')
    expect(upd.stdout).toContain('coordination note already present')
    expect(upd.stdout).toContain('Backed up board database to')
    expect(fs.readFileSync(agentsMd, 'utf8').split(START).length - 1).toBe(1)

    const backupsDir = path.join(home, '.local', 'state', 'swarmboard', 'backups')
    const backups = fs.readdirSync(backupsDir).filter((f) => f.endsWith('.db'))
    expect(backups).toHaveLength(1)
    const bak = new DatabaseSync(path.join(backupsDir, backups[0]!), { readOnly: true })
    try {
      const row = bak.prepare("SELECT text FROM board_messages WHERE text LIKE '%message-before-update-42%'").get() as
        | { text?: string }
        | undefined
      expect(row?.text).toContain('message-before-update-42')
    } finally {
      bak.close()
    }
  }, 180_000)
})
