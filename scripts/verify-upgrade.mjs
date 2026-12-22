#!/usr/bin/env node
// Cross-platform end-to-end upgrade verification harness (Unix + Windows).
// Installs an actual published baseline release from GitHub Releases (e.g. v0.2.0)
// into an isolated temporary HOME/APP/BIN, seeds a real message and task, upgrades
// in place to a newly built standalone release tarball, and verifies:
//   1. Pre-update SQLite backup integrity and pre-migration schema/content capture
//   2. Upgraded CLI version and schema migration via default board resolution (no --db)
//   3. Exact read-back of both the seeded message and the seeded task after upgrade
//   4. Post-upgrade writes (reply, task claim, task complete) on the migrated DB
//   5. Clean uninstall --purge-data in the isolated environment
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..')
const IS_WIN = process.platform === 'win32'

function parseArgs(argv) {
  const opts = {
    from: 'v0.2.0',
    tarball: '',
    repo: process.env['SWARMBOARD_REPO'] || 'andrewr303/swarmboard',
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--json') opts.json = true
    else if (arg === '-h' || arg === '--help') opts.help = true
    else if (arg === '--from') {
      const v = argv[++i]
      if (!v) throw new Error('--from requires a release tag (e.g. v0.2.0 or latest)')
      opts.from = v
    } else if (arg.startsWith('--from=')) {
      opts.from = arg.slice('--from='.length)
    } else if (arg === '--tarball') {
      const v = argv[++i]
      if (!v) throw new Error('--tarball requires a file path')
      opts.tarball = path.resolve(v)
    } else if (arg.startsWith('--tarball=')) {
      opts.tarball = path.resolve(arg.slice('--tarball='.length))
    } else if (arg === '--repo') {
      const v = argv[++i]
      if (!v) throw new Error('--repo requires owner/name')
      opts.repo = v
    } else if (arg.startsWith('--repo=')) {
      opts.repo = arg.slice('--repo='.length)
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (!opts.tarball && !opts.help) {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'))
    opts.tarball = path.join(REPO_ROOT, 'release', `swarmboard-v${pkg.version}.tar.gz`)
  }
  return opts
}

function usage() {
  return `Usage: node scripts/verify-upgrade.mjs [--from <vX.Y.Z|latest>] [--tarball <path>] [--repo <owner/name>] [--json]

Verifies upgrading from an actual published GitHub release to a newly built standalone tarball
on POSIX (install.sh) or Windows (install.ps1), proving that seeded messages and tasks survive
the upgrade and schema migration intact.
`
}

function assert(cond, message) {
  if (!cond) {
    throw new Error(`upgrade verification failed: ${message}`)
  }
}

function log(opts, message) {
  if (!opts.json) {
    process.stdout.write(`[verify-upgrade] ${message}\n`)
  }
}

function buildCleanEnv(homeDir) {
  const env = { ...process.env }
  for (const key of [
    'SWARMBOARD_DB',
    'SWARMBOARD_DIR',
    'SWARMBOARD_URL',
    'BOARD_URL',
    'SWARMBOARD_AGENT',
    'BOARD_PROFILE',
    'FUSION_AGENT_ID',
    'SWARMBOARD_TOKEN',
    'BOARD_TOKEN',
    'SWARMBOARD_INSTALL_DIR',
    'SWARMBOARD_BIN_DIR',
    'SWARMBOARD_VERSION',
    'XDG_CONFIG_HOME',
    'XDG_STATE_HOME',
    'XDG_CACHE_HOME',
    'XDG_RUNTIME_DIR',
  ]) {
    delete env[key]
  }
  env['HOME'] = homeDir
  if (IS_WIN) {
    env['USERPROFILE'] = homeDir
    env['APPDATA'] = path.join(homeDir, 'AppData', 'Roaming')
    env['LOCALAPPDATA'] = path.join(homeDir, 'AppData', 'Local')
  }
  return env
}

function runChecked(cmd, args, opts) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: opts.timeoutMs ?? 120_000,
    shell: opts.shell ?? false,
    windowsVerbatimArguments: opts.windowsVerbatimArguments ?? false,
  })
  if (res.error) {
    throw new Error(`failed to spawn ${cmd} ${args.join(' ')}: ${res.error.message}`)
  }
  if (!opts.allowFailure && res.status !== 0) {
    throw new Error(
      `command exited ${String(res.status)}: ${cmd} ${args.join(' ')}\n--- stdout ---\n${res.stdout}\n--- stderr ---\n${res.stderr}`,
    )
  }
  return res
}

// Prefer the OS-bundled bsdtar (System32\tar.exe): under Git Bash a bare `tar.exe` resolves to Git for Windows'
// GNU tar, which treats `C:\...` as a remote host:path and fails.
function resolveWindowsTar() {
  const systemTar = path.join(process.env['SystemRoot'] || 'C:\\Windows', 'System32', 'tar.exe')
  return fs.existsSync(systemTar) ? systemTar : 'tar.exe'
}

function readTarballVersion(tarballPath, tmpDir) {
  const inspectDir = path.join(tmpDir, 'inspect-tarball')
  fs.mkdirSync(inspectDir, { recursive: true })
  const tarBin = IS_WIN ? resolveWindowsTar() : 'tar'
  runChecked(tarBin, ['-xzf', tarballPath, '-C', inspectDir], {
    cwd: tmpDir,
    env: process.env,
  })
  const entries = fs.readdirSync(inspectDir, { withFileTypes: true }).filter((e) => e.isDirectory())
  for (const entry of entries) {
    const pkgPath = path.join(inspectDir, entry.name, 'package.json')
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
      if (typeof pkg.version === 'string' && pkg.version.length > 0) {
        return pkg.version
      }
    }
  }
  throw new Error(`could not locate package.json inside ${tarballPath}`)
}

async function resolveFromTag(repo, rawFrom) {
  if (rawFrom !== 'latest') {
    return rawFrom.startsWith('v') ? rawFrom : `v${rawFrom}`
  }
  const latestUrl = `https://github.com/${repo}/releases/latest`
  const resp = await fetch(latestUrl, {
    redirect: 'follow',
    headers: { 'user-agent': 'swarmboard-verify-upgrade' },
  })
  if (resp.ok) {
    const match = /\/releases\/tag\/([^/?#]+)$/.exec(resp.url)
    if (match?.[1]) return match[1]
  }
  const apiHeaders = { 'user-agent': 'swarmboard-verify-upgrade', accept: 'application/vnd.github+json' }
  if (process.env['GH_TOKEN']) {
    apiHeaders['authorization'] = `Bearer ${process.env['GH_TOKEN']}`
  }
  const apiResp = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers: apiHeaders })
  assert(apiResp.ok, `failed to resolve latest GitHub release for ${repo} (HTTP ${apiResp.status})`)
  const body = await apiResp.json()
  assert(typeof body?.tag_name === 'string' && body.tag_name.length > 0, `latest release response missing tag_name`)
  return body.tag_name
}

function runInstaller(args, env, cwd, allowFailure = false) {
  if (IS_WIN) {
    return runChecked(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO_ROOT, 'install.ps1'), ...args],
      { cwd, env, allowFailure, timeoutMs: 180_000 },
    )
  }
  return runChecked('sh', [path.join(REPO_ROOT, 'install.sh'), ...args], {
    cwd,
    env,
    allowFailure,
    timeoutMs: 180_000,
  })
}

function runInstalledShimVersion(binDir, env, cwd) {
  if (IS_WIN) {
    const shim = path.join(binDir, 'swarmboard.cmd')
    assert(fs.existsSync(shim), `missing Windows shim at ${shim}`)
    return runChecked('cmd.exe', ['/d', '/s', '/c', `""${shim}" --version"`], {
      cwd,
      env,
      windowsVerbatimArguments: true,
    }).stdout.trim()
  }
  const bin = path.join(binDir, 'swarmboard')
  assert(fs.existsSync(bin), `missing POSIX binary symlink at ${bin}`)
  return runChecked(bin, ['--version'], { cwd, env }).stdout.trim()
}

function runCliJson(appDir, binDir, args, env, cwd) {
  const res = IS_WIN
    ? runChecked(process.execPath, [path.join(appDir, 'dist', 'bin', 'swarmboard.mjs'), ...args], { cwd, env })
    : runChecked(path.join(binDir, 'swarmboard'), args, { cwd, env })
  try {
    return JSON.parse(res.stdout)
  } catch (err) {
    throw new Error(
      `CLI did not emit valid JSON for \`swarmboard ${args.join(' ')}\`: ${err instanceof Error ? err.message : String(err)}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
    )
  }
}

function stopDaemonBestEffort(appDir, dbPath, env, cwd) {
  const mjs = path.join(appDir, 'dist', 'bin', 'swarmboard.mjs')
  if (!fs.existsSync(mjs)) return
  runChecked(process.execPath, [mjs, 'daemon', 'stop', '--db', dbPath], {
    cwd,
    env,
    allowFailure: true,
    timeoutMs: 15_000,
  })
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    process.stdout.write(usage())
    return
  }

  assert(fs.existsSync(opts.tarball), `candidate tarball not found: ${opts.tarball}`)

  const workRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarmboard-upgrade-')))
  const homeDir = path.join(workRoot, 'home')
  const appDir = path.join(workRoot, 'app')
  const binDir = path.join(workRoot, 'bin')
  fs.mkdirSync(homeDir, { recursive: true })
  if (IS_WIN) {
    fs.mkdirSync(path.join(homeDir, 'AppData', 'Roaming'), { recursive: true })
    fs.mkdirSync(path.join(homeDir, 'AppData', 'Local'), { recursive: true })
  }
  const env = buildCleanEnv(homeDir)
  const globalDbPath = path.join(homeDir, '.local', 'state', 'swarmboard', 'global', 'board.db')

  try {
    const targetVersion = readTarballVersion(opts.tarball, workRoot)
    const fromTag = await resolveFromTag(opts.repo, opts.from)
    const fromVersion = fromTag.replace(/^v/, '')

    assert(
      fromVersion !== targetVersion,
      `baseline release (${fromTag}) matches candidate tarball version (v${targetVersion}); an upgrade test must upgrade from an older public release`,
    )

    log(opts, `platform=${process.platform} baseline=${fromTag} target=v${targetVersion}`)

    // 1. Install the actual public baseline release from GitHub Releases
    const installFromArgs = IS_WIN
      ? ['-Version', fromTag, '-HomeDir', homeDir, '-Dir', appDir, '-BinDir', binDir, '-NoInstructions']
      : ['--version', fromTag, '--home', homeDir, '--dir', appDir, '--bin-dir', binDir, '--no-instructions']

    const baseInstall = runInstaller(installFromArgs, env, workRoot, IS_WIN)
    let usedLegacyWinSetupFallback = false
    if (baseInstall.status !== 0) {
      // Public v0.2.0 setup.ts called fs.symlinkSync on Windows; non-elevated Windows hosts hit EPERM.
      // Fall back to extracting the real public v0.2.0 archive via install.ps1 -NoSetup and running v0.2.0's setup without symlinks.
      const combined = `${baseInstall.stdout}\n${baseInstall.stderr}`
      if (IS_WIN && fromVersion === '0.2.0' && /EPERM|symlink/i.test(combined)) {
        usedLegacyWinSetupFallback = true
        log(opts, 'v0.2.0 legacy Windows symlink EPERM detected; retrying baseline install with -NoSetup + v0.2.0 setup --no-link-bin --no-skills')
        runInstaller(
          ['-Version', fromTag, '-HomeDir', homeDir, '-Dir', appDir, '-BinDir', binDir, '-NoInstructions', '-NoSetup'],
          env,
          workRoot,
        )
        runChecked(
          process.execPath,
          [
            path.join(appDir, 'dist', 'bin', 'swarmboard.mjs'),
            'setup',
            '--home',
            homeDir,
            '--bin-dir',
            binDir,
            '--no-link-bin',
            '--no-skills',
            '--no-instructions',
          ],
          { cwd: workRoot, env },
        )
      } else {
        throw new Error(
          `baseline install of ${fromTag} failed (exit ${String(baseInstall.status)})\n--- stdout ---\n${baseInstall.stdout}\n--- stderr ---\n${baseInstall.stderr}`,
        )
      }
    }

    const beforeVer = runInstalledShimVersion(binDir, env, workRoot)
    assert(beforeVer.includes(fromVersion), `expected baseline CLI version ${fromVersion}, got "${beforeVer}"`)
    assert(fs.existsSync(globalDbPath), `baseline install did not initialize ${globalDbPath}`)

    // On Windows, v0.2.0 wrote ~/.config/swarmboard/config.json instead of %APPDATA%\swarmboard\config.json,
    // so pass --db explicitly only while driving the legacy v0.2.0 CLI on Windows.
    const baselineDbArgs = IS_WIN && fromVersion === '0.2.0' ? ['--db', globalDbPath] : []

    const beforeDoctor = runCliJson(appDir, binDir, ['doctor', ...baselineDbArgs, '--json'], env, workRoot)
    assert(beforeDoctor.ok === true, `baseline doctor failed: ${JSON.stringify(beforeDoctor)}`)
    const beforeSchemaVersion = beforeDoctor.board?.schemaVersion
    assert(typeof beforeSchemaVersion === 'number' && beforeSchemaVersion >= 1, `unexpected baseline schemaVersion: ${String(beforeSchemaVersion)}`)
    log(opts, `baseline installed: version="${beforeVer}" schema=${beforeSchemaVersion}`)

    // 2. Seed a message AND a task on the public baseline release
    const nonce = randomBytes(6).toString('hex')
    const messageMarker = `upgrade-seed-message-${nonce}`
    const taskMarker = `upgrade-seed-task-${nonce}`

    const seededMsg = runCliJson(
      appDir,
      binDir,
      ['post', 'general', messageMarker, '--as', 'claude', ...baselineDbArgs, '--json'],
      env,
      workRoot,
    )
    const seededMsgId = String(seededMsg.id ?? '')
    assert(/^\d+$/.test(seededMsgId) && Number(seededMsgId) > 0, `unexpected seeded message id: ${JSON.stringify(seededMsg)}`)

    const seededTaskRes = runCliJson(
      appDir,
      binDir,
      ['tasks', 'create', 'work/swarmboard', taskMarker, '-l', `upgrade_nonce=${nonce}`, '--as', 'claude', ...baselineDbArgs, '--json'],
      env,
      workRoot,
    )
    const seededTaskId = String(seededTaskRes.task?.id ?? '')
    assert(/^\d+$/.test(seededTaskId) && Number(seededTaskId) > 0, `unexpected seeded task response: ${JSON.stringify(seededTaskRes)}`)
    log(opts, `seeded baseline data: message=#${seededMsgId} task=#${seededTaskId}`)

    // 3. Upgrade in-place to the newly built candidate release tarball
    const upgradeArgs = IS_WIN
      ? ['-Tarball', opts.tarball, '-HomeDir', homeDir, '-Dir', appDir, '-BinDir', binDir, '-NoInstructions']
      : ['--tarball', opts.tarball, '--home', homeDir, '--dir', appDir, '--bin-dir', binDir, '--no-instructions']

    runInstaller(upgradeArgs, env, workRoot)

    const afterVer = runInstalledShimVersion(binDir, env, workRoot)
    assert(afterVer.includes(targetVersion), `expected upgraded CLI version ${targetVersion}, got "${afterVer}"`)
    assert(!afterVer.includes(fromVersion), `upgraded CLI still reports old version "${afterVer}"`)

    // 4. Verify pre-update backup snapshot exists, passes integrity check, and captured pre-migration state + seeded data
    const backupsDir = path.join(homeDir, '.local', 'state', 'swarmboard', 'backups')
    assert(fs.existsSync(backupsDir), `expected pre-update backups directory at ${backupsDir}`)
    const backupFiles = fs.readdirSync(backupsDir).filter((f) => f.endsWith('.db')).sort()
    assert(backupFiles.length >= 1, `expected at least 1 pre-update backup in ${backupsDir}`)
    const backupDbPath = path.join(backupsDir, backupFiles[0])
    assert(fs.existsSync(`${backupDbPath}.jsonl`), `expected JSONL audit sidecar next to ${backupDbPath}`)

    const bakDb = new DatabaseSync(backupDbPath, { readOnly: true })
    let backupSchemaVersion = null
    try {
      const check = bakDb.prepare('PRAGMA integrity_check').get()
      assert(check?.integrity_check === 'ok', `backup integrity_check failed: ${JSON.stringify(check)}`)
      const schemaRow = bakDb.prepare("SELECT value FROM board_meta WHERE key = 'core.schema_version'").get()
      backupSchemaVersion = Number(schemaRow?.value)
      assert(
        backupSchemaVersion === beforeSchemaVersion,
        `expected pre-update backup schema_version=${beforeSchemaVersion}, got ${String(backupSchemaVersion)}`,
      )
      const bakMsg = bakDb.prepare('SELECT id, text FROM board_messages WHERE id = ?').get(Number(seededMsgId))
      assert(bakMsg?.text?.includes(messageMarker), `backup missing seeded message #${seededMsgId}`)
      const bakTask = bakDb.prepare('SELECT id, text FROM board_messages WHERE id = ?').get(Number(seededTaskId))
      assert(bakTask?.text?.includes(taskMarker), `backup missing seeded task #${seededTaskId}`)
    } finally {
      bakDb.close()
    }
    log(opts, `verified pre-update backup: ${path.basename(backupDbPath)} (schema=${backupSchemaVersion}, integrity=ok)`)

    // 5. Verify upgraded board via default resolution (NO --db flag on either Unix or Windows!)
    const afterDoctor = runCliJson(appDir, binDir, ['doctor', '--json'], env, workRoot)
    assert(afterDoctor.ok === true, `post-upgrade doctor failed: ${JSON.stringify(afterDoctor)}`)
    const afterSchemaVersion = afterDoctor.board?.schemaVersion
    assert(
      typeof afterSchemaVersion === 'number' && afterSchemaVersion >= beforeSchemaVersion,
      `unexpected post-upgrade schemaVersion: ${String(afterSchemaVersion)} (before=${beforeSchemaVersion})`,
    )
    if (fromVersion === '0.2.0') {
      assert(afterSchemaVersion >= 6, `expected schema migration from 5 to >=6, got ${String(afterSchemaVersion)}`)
    }

    // 6. Read back BOTH the seeded message AND the seeded task via the upgraded CLI
    const readRes = runCliJson(appDir, binDir, ['read', 'general', '--as', 'claude', '--json'], env, workRoot)
    const readThreads = Array.isArray(readRes.threads) ? readRes.threads : []
    const foundThread = readThreads.find((t) => String(t?.message?.id ?? t?.root?.id ?? t?.id) === seededMsgId)
    const foundMsg = foundThread?.message ?? foundThread?.root ?? foundThread
    assert(Boolean(foundMsg), `seeded message #${seededMsgId} not found in post-upgrade read general: ${JSON.stringify(readRes)}`)
    assert(
      String(foundMsg.text ?? '').includes(messageMarker),
      `seeded message #${seededMsgId} text mismatch after upgrade: ${JSON.stringify(foundMsg)}`,
    )

    const taskThread = runCliJson(appDir, binDir, ['tasks', 'get', seededTaskId, '--as', 'codex', '--json'], env, workRoot)
    const rootTask = taskThread.message ?? taskThread.root ?? taskThread.task ?? taskThread
    assert(
      String(rootTask?.id) === seededTaskId,
      `seeded task #${seededTaskId} not returned by tasks get: ${JSON.stringify(taskThread)}`,
    )
    assert(
      String(rootTask?.text ?? '').includes(taskMarker),
      `seeded task #${seededTaskId} text mismatch after upgrade: ${JSON.stringify(rootTask)}`,
    )
    assert(
      rootTask?.labels?.upgrade_nonce === nonce,
      `seeded task #${seededTaskId} labels lost after upgrade: ${JSON.stringify(rootTask?.labels)}`,
    )
    assert(
      rootTask?.task?.state === 'ready',
      `expected seeded task #${seededTaskId} state=ready after upgrade, got ${String(rootTask?.task?.state)}`,
    )

    const taskList = runCliJson(appDir, binDir, ['tasks', 'list', 'work/swarmboard', '--as', 'codex', '--json'], env, workRoot)
    const listTasks = Array.isArray(taskList.tasks) ? taskList.tasks : []
    assert(
      listTasks.some((t) => String(t?.message?.id ?? t?.id) === seededTaskId),
      `seeded task #${seededTaskId} missing from post-upgrade tasks list: ${JSON.stringify(taskList)}`,
    )
    log(opts, `read back seeded message #${seededMsgId} and task #${seededTaskId} on upgraded v${targetVersion} (schema=${afterSchemaVersion})`)

    // 7. Verify post-upgrade writes work cleanly on the migrated board
    const replyMarker = `post-upgrade-reply-${nonce}`
    const replyRes = runCliJson(appDir, binDir, ['reply', seededMsgId, replyMarker, '--as', 'codex', '--json'], env, workRoot)
    assert(/^\d+$/.test(String(replyRes.id ?? '')), `post-upgrade reply failed: ${JSON.stringify(replyRes)}`)

    const claimRes = runCliJson(appDir, binDir, ['tasks', 'claim', seededTaskId, '--as', 'codex', '--json'], env, workRoot)
    const claimEpoch = claimRes.claim?.epoch ?? claimRes.epoch
    assert(typeof claimEpoch === 'number' && claimEpoch >= 1, `post-upgrade task claim failed: ${JSON.stringify(claimRes)}`)

    const completeRes = runCliJson(
      appDir,
      binDir,
      ['tasks', 'complete', seededTaskId, '--result', `upgrade-verified-${nonce}`, '--as', 'codex', '--json'],
      env,
      workRoot,
    )
    assert(
      completeRes.task?.task?.state === 'completed',
      `post-upgrade task complete failed: ${JSON.stringify(completeRes)}`,
    )

    // 8. Stop daemon and verify clean uninstall --purge-data
    stopDaemonBestEffort(appDir, globalDbPath, env, workRoot)
    const uninstallArgs = IS_WIN
      ? ['-Uninstall', '-PurgeData', '-HomeDir', homeDir, '-Dir', appDir, '-BinDir', binDir]
      : ['--uninstall', '--purge-data', '--home', homeDir, '--dir', appDir, '--bin-dir', binDir]
    runInstaller(uninstallArgs, env, workRoot)
    assert(!fs.existsSync(appDir), `uninstall did not remove app dir ${appDir}`)
    assert(!fs.existsSync(path.join(homeDir, '.local', 'state', 'swarmboard')), `uninstall --purge-data did not remove state dir`)

    const report = {
      ok: true,
      platform: process.platform,
      fromTag,
      fromVersion,
      targetVersion,
      beforeSchemaVersion,
      afterSchemaVersion,
      backupSchemaVersion,
      seededMessageId: seededMsgId,
      seededTaskId: seededTaskId,
      usedLegacyWinSetupFallback,
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    } else {
      log(opts, `PASS: upgraded ${fromTag} (schema ${beforeSchemaVersion}) -> v${targetVersion} (schema ${afterSchemaVersion}) on ${process.platform}; seeded message #${seededMsgId} and task #${seededTaskId} preserved and writable.`)
    }
  } finally {
    stopDaemonBestEffort(appDir, globalDbPath, env, workRoot)
    fs.rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

main().catch((err) => {
  process.stderr.write(`[verify-upgrade] ERROR: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
