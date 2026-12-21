// The native Windows launcher compiled with the real csc.exe (Windows only): argument fidelity from node and
// PowerShell, stdin, exit codes, node lookup, the Job Object (killing the launcher kills node, a detached
// grandchild survives) and that the caller's pipes close when the launcher exits even if node left a daemon behind.
// Everything runs in a temp dir with stand-in .mjs files, plus one scratch `daemon start` of the real CLI.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildWinShimSidecar, compileWinLauncherWithCsc, defaultWinBinsExec, findCsc, isCurrentWinLauncher } from '../../src/host/win-bins.ts'
import { WIN_LAUNCHER_SOURCE } from '../../src/host/win-launcher-source.ts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const IS_WIN = process.platform === 'win32'
const CSC = IS_WIN ? findCsc(process.env) : null

/** 14 arguments that the .cmd shim corrupts or turns into commands when the caller is PowerShell (SHIM-1). */
const HOSTILE = ['say "hi"', 'a&b', 'a|b', 'a^b', '%PATH%', '', 'x\ny', 'a<b>c', '!x!', '😀 é', 'tr\\', '/leading', 'a b\\', 'q"']

const ECHO_MJS = `import { createHash } from 'node:crypto'
const a = process.argv.slice(2)
if (a[0] === '--exit') process.exit(Number(a[1]))
if (a[0] === '--stdin') {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  const buf = Buffer.concat(chunks)
  process.stdout.write(JSON.stringify({ bytes: buf.length, sha: createHash('sha256').update(buf).digest('hex') }))
} else {
  process.stdout.write(JSON.stringify(a))
}
`

/** Writes {node, detached} pids to argv[2], leaves a detached sleeper behind, then exits (or waits with --wait). */
const TREE_MJS = `import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const det = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'ignore', windowsHide: true })
det.unref()
writeFileSync(process.argv[2], JSON.stringify({ node: process.pid, detached: det.pid }))
if (process.argv[3] === '--wait') setTimeout(() => {}, 30000)
`

let root = ''
let launcher: Buffer = Buffer.alloc(0)
const started = new Set<number>()

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function killQuietly(pid: number): void {
  try {
    process.kill(pid)
  } catch {
    // already gone
  }
}

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return cond()
}

/** process.env with PATH replaced (Windows env keys are case-insensitive: drop every spelling first). */
function envWithPath(value: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (k.toUpperCase() !== 'PATH') env[k] = v
  return { ...env, Path: value, ...extra }
}

/** `<dir>\<name>.exe` + sidecar pointing at `mjs`. */
function makeLauncher(dir: string, name: string, mjs: string, nodePath: string = process.execPath): string {
  fs.mkdirSync(dir, { recursive: true })
  const exe = path.join(dir, `${name}.exe`)
  fs.writeFileSync(exe, launcher)
  fs.writeFileSync(path.join(dir, `${name}.shim`), buildWinShimSidecar(mjs, nodePath))
  return exe
}

function findPowerShell(cmd: string): boolean {
  const r = spawnSync(cmd, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { stdio: 'ignore', windowsHide: true, timeout: 20_000 })
  return r.status === 0
}

/** Run `& '<exe>' <args>` from a .ps1 file (UTF-8 with BOM so Windows PowerShell 5.1 reads the emoji). */
function viaPowerShell(shell: string, exe: string, args: readonly string[]): string {
  const ps1 = path.join(root, `args-${shell}-${path.basename(exe)}.ps1`)
  const quoted = args.map((a) => `'${a.replace(/'/g, "''")}'`).join(' ')
  fs.writeFileSync(ps1, `\uFEFF[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n& '${exe.replace(/'/g, "''")}' ${quoted}\nexit $LASTEXITCODE\n`, 'utf8')
  const r = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1], { encoding: 'utf8', windowsHide: true, timeout: 30_000 })
  expect(r.status, r.stderr).toBe(0)
  return r.stdout.trim()
}

describe.skipIf(!IS_WIN || CSC === null)('native launcher (real csc.exe)', () => {
  let echoExe = ''
  let echoMjs = ''

  beforeAll(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-win-launcher-')))
    const compiled = compileWinLauncherWithCsc({ source: WIN_LAUNCHER_SOURCE, env: process.env, exec: defaultWinBinsExec })
    if (!compiled.ok) throw new Error(`csc failed: ${compiled.reason}`)
    launcher = compiled.bytes
    echoMjs = path.join(root, 'echo.mjs')
    fs.writeFileSync(echoMjs, ECHO_MJS)
    fs.writeFileSync(path.join(root, 'tree.mjs'), TREE_MJS)
    echoExe = makeLauncher(path.join(root, 'bin'), 'echo', echoMjs)
  })

  afterAll(() => {
    for (const pid of started) killQuietly(pid)
    if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  it('compiles to a small exe that carries the current build id', () => {
    expect(launcher.subarray(0, 2).toString('latin1')).toBe('MZ')
    expect(launcher.length).toBeLessThan(64 * 1024)
    expect(isCurrentWinLauncher(launcher)).toBe(true)
  })

  it('forwards 14 hostile args byte-exact (spawned without a shell)', () => {
    const r = spawnSync(echoExe, HOSTILE, { encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual(HOSTILE)
  })

  it('forwards 14 hostile args byte-exact from PowerShell 7', (ctx) => {
    if (!findPowerShell('pwsh')) ctx.skip()
    expect(JSON.parse(viaPowerShell('pwsh', echoExe, HOSTILE))).toEqual(HOSTILE)
  })

  it('Windows PowerShell 5.1: the exe receives exactly what node.exe itself would (no launcher distortion)', (ctx) => {
    if (!findPowerShell('powershell')) ctx.skip()
    const direct = path.join(root, 'bin', 'direct.ps1')
    const quoted = HOSTILE.map((a) => `'${a.replace(/'/g, "''")}'`).join(' ')
    fs.writeFileSync(direct, `\uFEFF[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n& '${process.execPath}' '${echoMjs}' ${quoted}\n`, 'utf8')
    const viaNode = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', direct], { encoding: 'utf8', windowsHide: true })
    expect(viaNode.status, viaNode.stderr).toBe(0)
    expect(viaPowerShell('powershell', echoExe, HOSTILE)).toBe(viaNode.stdout.trim())
  })

  it('passes 300 KB of UTF-8 stdin through intact', () => {
    const input = Buffer.from('{"k":"é😀 \\"quoted\\" & | ^ %PATH%"}\r\n'.repeat(8000), 'utf8')
    expect(input.length).toBeGreaterThan(300 * 1024)
    const r = spawnSync(echoExe, ['--stdin'], { input, encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ bytes: input.length, sha: createHash('sha256').update(input).digest('hex') })
  })

  it.each([0, 2, 5])('propagates exit code %i', (code) => {
    expect(spawnSync(echoExe, ['--exit', String(code)]).status).toBe(code)
  })

  it('uses node from PATH first, then the sidecar path; exits 127 with a message when neither exists', () => {
    const noNode = envWithPath(path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32'))
    const viaSidecar = spawnSync(echoExe, ['a b'], { encoding: 'utf8', env: noNode })
    expect(viaSidecar.status, viaSidecar.stderr).toBe(0)
    expect(JSON.parse(viaSidecar.stdout)).toEqual(['a b'])

    const bogus = makeLauncher(path.join(root, 'bogus'), 'echo', echoMjs, path.join(root, 'no-such-node.exe'))
    const missing = spawnSync(bogus, ['x'], { encoding: 'utf8', env: noNode })
    expect(missing.status).toBe(127)
    expect(missing.stderr.trim()).toBe('swarmboard: node not found on PATH (need Node >= 22.18)')
  })

  it('exits 127 with a hint when the sidecar is missing', () => {
    const dir = path.join(root, 'nosidecar')
    fs.mkdirSync(dir)
    const exe = path.join(dir, 'swarmboard.exe')
    fs.writeFileSync(exe, launcher)
    const r = spawnSync(exe, ['--version'], { encoding: 'utf8' })
    expect(r.status).toBe(127)
    expect(r.stderr).toContain(`cannot read launcher config ${path.join(dir, 'swarmboard.shim')}`)
    expect(r.stderr).toContain("re-run 'swarmboard setup'")
  })

  it("the caller's pipes close when the launcher exits, though node left a detached process running", async () => {
    const exe = makeLauncher(path.join(root, 'bin'), 'tree', path.join(root, 'tree.mjs'))
    const pidsFile = path.join(root, 'pids-leak.json')
    const child = spawn(exe, [pidsFile], { stdio: ['ignore', 'pipe', 'pipe'] })
    started.add(child.pid!)
    child.stdout.resume()
    child.stderr.resume()
    const exitAt = new Promise<number>((resolve) => child.on('exit', () => resolve(Date.now())))
    const closeAt = new Promise<number>((resolve) => child.on('close', () => resolve(Date.now())))
    const exited = await exitAt
    const closed = await Promise.race([closeAt, new Promise<number>((resolve) => setTimeout(() => resolve(-1), 5_000))])
    const pids = JSON.parse(fs.readFileSync(pidsFile, 'utf8')) as { node: number; detached: number }
    started.add(pids.detached)
    expect(closed, 'stdout/stderr stayed open: a grandchild inherited the pipes').not.toBe(-1)
    expect(closed - exited).toBeLessThan(2_000)
    expect(alive(pids.detached)).toBe(true)
    killQuietly(pids.detached)
  })

  it('killing the launcher kills node (Job Object); a detached grandchild survives', async () => {
    const exe = makeLauncher(path.join(root, 'bin'), 'tree', path.join(root, 'tree.mjs'))
    const pidsFile = path.join(root, 'pids-kill.json')
    const child: ChildProcess = spawn(exe, [pidsFile, '--wait'], { stdio: 'ignore' })
    started.add(child.pid!)
    expect(await waitFor(() => fs.existsSync(pidsFile) && fs.statSync(pidsFile).size > 0, 10_000)).toBe(true)
    const pids = JSON.parse(fs.readFileSync(pidsFile, 'utf8')) as { node: number; detached: number }
    started.add(pids.node)
    started.add(pids.detached)
    expect(alive(pids.node)).toBe(true)
    child.kill()
    expect(await waitFor(() => !alive(pids.node), 5_000)).toBe(true)
    expect(alive(pids.detached)).toBe(true)
    killQuietly(pids.detached)
  })

  const DIST_CLI = path.join(REPO_ROOT, 'dist', 'bin', 'swarmboard.mjs')
  it.skipIf(!fs.existsSync(DIST_CLI))('a daemon started through the exe keeps running after the launcher exits (scratch board)', async () => {
    const home = path.join(root, 'daemon-home')
    for (const d of ['AppData\\Local', 'AppData\\Roaming']) fs.mkdirSync(path.join(home, d), { recursive: true })
    const db = path.join(root, 'daemon-board.db')
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      SWARMBOARD_DB: db,
    }
    const exe = makeLauncher(path.join(root, 'cli'), 'swarmboard', DIST_CLI)
    const run = (args: string[]) => spawnSync(exe, [...args, '--db', db], { encoding: 'utf8', env, timeout: 20_000 })
    expect(run(['init']).status).toBe(0)
    let daemonPid = 0
    try {
      const start = run(['daemon', 'start'])
      expect(start.status, start.stderr).toBe(0)
      expect(start.error).toBeUndefined() // spawnSync returned: no grandchild kept our pipes open
      const status = run(['daemon', 'status'])
      expect(status.stdout).toMatch(/running=true pid=(\d+)/)
      daemonPid = Number(/pid=(\d+)/.exec(status.stdout)?.[1])
      started.add(daemonPid)
      expect(alive(daemonPid)).toBe(true)
    } finally {
      // A graceful `daemon stop` takes about 5 s; the scratch board is discarded, so end the process directly.
      if (daemonPid) {
        killQuietly(daemonPid)
        await waitFor(() => !alive(daemonPid), 5_000)
      } else {
        run(['daemon', 'stop'])
      }
    }
  })
})
