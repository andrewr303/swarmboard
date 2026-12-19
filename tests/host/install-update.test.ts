// Tests for install.sh update/backup/flags flow, swarmboard-install-update.command,
// Windows installer/updater scripts (swarmboard-install-update.cmd + install.ps1),
// and release packaging of installer scripts. All execution runs in isolated temp directories.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { IS_WIN } from '../platform.ts'

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')
const INSTALL_SH = path.join(REPO_ROOT, 'install.sh')
const COMMAND_SH = path.join(REPO_ROOT, 'swarmboard-install-update.command')
const INSTALL_COMMAND = path.join(REPO_ROOT, 'install.command')
const INSTALL_PS1 = path.join(REPO_ROOT, 'install.ps1')
const COMMAND_CMD = path.join(REPO_ROOT, 'swarmboard-install-update.cmd')
const BUILD_RELEASE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build-release.mjs')
const PKG_VERSION = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }).version

const tmpDirs: string[] = []
afterAll(() => {
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true })
  }
})

function mkTmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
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
    expect(raw).toMatch(/\r\npause\r\n/i)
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
    const stagedSwapIdx = ps1.indexOf('Move-Item -LiteralPath $StageTarget -Destination $Dir')
    expect(daemonStopIdx).toBeGreaterThan(0)
    expect(stagedSwapIdx).toBeGreaterThan(daemonStopIdx)

    // PowerShell 5.1 compatibility guards (no PS 7+ null-coalescing or -AsHashtable, TLS 1.2 + -UseBasicParsing)
    expect(ps1).not.toContain('-AsHashtable')
    expect(ps1).not.toContain('??')
    expect(ps1).toContain('[Net.SecurityProtocolType]::Tls12')
    expect(ps1).toContain('-UseBasicParsing')
    expect(ps1).toContain('UTF8Encoding($false)')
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
    const relOut = mkTmp('sb-ps1-rel-')
    const raw = execFileSync(
      process.execPath,
      [BUILD_RELEASE_SCRIPT, '--skip-build', '--skip-npm-pack', '--out', relOut, '--json'],
      { encoding: 'utf8' },
    )
    const report = JSON.parse(raw) as { artifacts: { kind: string; path: string }[] }
    tarballPath = report.artifacts.find((a) => a.kind === 'standalone')!.path
    expect(fs.existsSync(tarballPath)).toBe(true)
  }, 60_000)

  const runPs1 = (args: string[]) =>
    spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', INSTALL_PS1, ...args],
      { cwd: os.tmpdir(), encoding: 'utf8', timeout: 120_000, windowsHide: true },
    )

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
