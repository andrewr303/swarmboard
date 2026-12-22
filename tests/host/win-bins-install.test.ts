// installWinBins / uninstallWinBins against the real csc.exe and real processes (Windows only): fallbacks
// (csc missing, smoke test failing), replacing a launcher that is running, uninstall run through the launcher it
// deletes (exe and .cmd), non-ASCII install paths under a non-UTF-8 console code page, and the sh shim in Git Bash.
// Stand-in packages in a temp dir; the real CLI is never installed anywhere.
import { spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  WIN_CSC_ENV,
  WIN_NO_NATIVE_LAUNCHER_ENV,
  compileWinLauncherWithCsc,
  defaultWinBinsExec,
  findCsc,
  installWinBins,
  isCurrentWinLauncher,
  uninstallWinBins,
  type InstallWinBinsOptions,
} from '../../src/host/win-bins.ts'
import { WIN_LAUNCHER_BUILD_ID, WIN_LAUNCHER_SOURCE } from '../../src/host/win-launcher-source.ts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const IS_WIN = process.platform === 'win32'
const CSC = IS_WIN ? findCsc(process.env) : null
const NAMES = ['swarmboard', 'swarmboard-mcp', 'swarmboard-daemon'] as const
const HOSTILE = ['say "hi"', 'a&b', 'a|b', 'a^b', '%PATH%', '', 'x\ny', 'a<b>c', '!x!', '😀 é', 'tr\\', '/leading', 'a b\\', 'q"']
const GIT_BASH = path.join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe')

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
const FAILS_VERSION_MJS = `if (process.argv[2] === '--version') { console.error('broken build'); process.exit(3) }\n`
const UNINSTALLER_MJS = (winBinsUrl: string) => `import { uninstallWinBins } from ${JSON.stringify(winBinsUrl)}
if (process.argv[2] === '--version') { process.stdout.write('stand-in 0\\n'); process.exit(0) }
const r = uninstallWinBins({ binDir: process.argv[2], names: ${JSON.stringify(NAMES)} })
process.stdout.write(JSON.stringify(r))
`

let root = ''
let launcher: Buffer = Buffer.alloc(0)
let seq = 0
const started = new Set<number>()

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

function envWithPath(prepend: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  let current = ''
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toUpperCase() === 'PATH') current = v ?? ''
    else env[k] = v
  }
  return { ...env, Path: `${prepend};${current}`, ...extra }
}

/** `<base>/app/dist/bin/<name>.mjs` stand-ins (echo by default) and `<base>/bin`. */
function standIn(base: string, overrides: Partial<Record<(typeof NAMES)[number], string>> = {}): { pkg: string; binDir: string } {
  const pkg = path.join(base, 'app')
  fs.mkdirSync(path.join(pkg, 'dist', 'bin'), { recursive: true })
  for (const n of NAMES) fs.writeFileSync(path.join(pkg, 'dist', 'bin', `${n}.mjs`), overrides[n] ?? ECHO_MJS)
  return { pkg, binDir: path.join(base, 'bin') }
}

function freshDir(label: string): string {
  seq += 1
  const d = path.join(root, `${seq}-${label}`)
  fs.mkdirSync(d, { recursive: true })
  return d
}

function install(fx: { pkg: string; binDir: string }, extra: Partial<InstallWinBinsOptions> = {}) {
  return installWinBins({ binDir: fx.binDir, packageRoot: fx.pkg, names: NAMES, ...extra })
}

const ls = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [])

function cmdLine(line: string, env: NodeJS.ProcessEnv, cwd?: string) {
  return spawnSync('cmd.exe', ['/d', '/s', '/c', `"${line}"`], { windowsVerbatimArguments: true, encoding: 'utf8', env, ...(cwd ? { cwd } : {}) })
}

function bashQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

describe.skipIf(!IS_WIN || CSC === null)('installWinBins / uninstallWinBins with real csc and processes', () => {
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-win-install-'))
    const compiled = compileWinLauncherWithCsc({ source: WIN_LAUNCHER_SOURCE, env: process.env, exec: defaultWinBinsExec })
    if (!compiled.ok) throw new Error(`csc failed: ${compiled.reason}`)
    launcher = compiled.bytes
  })

  afterAll(() => {
    for (const pid of started) killQuietly(pid)
    if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })

  it('native install: byte-exact args through the installed exe, idempotent re-run', () => {
    const fx = standIn(freshDir('native'))
    const r = install(fx)
    expect(r.warnings).toEqual([])
    expect(r.mode).toBe('native')
    expect(ls(fx.binDir)).toEqual(NAMES.flatMap((n) => [`${n}.cmd`, `${n}.exe`, `${n}.shim`]).sort())
    const out = spawnSync(path.join(fx.binDir, 'swarmboard.exe'), HOSTILE, { encoding: 'utf8' })
    expect(JSON.parse(out.stdout)).toEqual(HOSTILE)
    expect(install(fx).bins.map((b) => b.status)).toEqual(['unchanged', 'unchanged', 'unchanged'])
  })

  it('csc missing (SWARMBOARD_CSC -> nonexistent file): sh + cmd, and the .cmd works', () => {
    const fx = standIn(freshDir('nocsc'))
    const r = install(fx, { env: { ...process.env, [WIN_CSC_ENV]: path.join(root, 'no-such-csc.exe') } })
    expect(r.mode).toBe('script')
    expect(r.fallbackReason).toBe('csc-missing')
    expect(r.warnings[0]).toMatch(/csc\.exe/)
    expect(ls(fx.binDir)).toEqual(NAMES.flatMap((n) => [n, `${n}.cmd`]).sort())
    const viaCmd = cmdLine(`swarmboard "a&b" "x y" "say ""hi"""`, envWithPath(fx.binDir))
    expect(JSON.parse(viaCmd.stdout)).toEqual(['a&b', 'x y', 'say "hi"'])
  })

  it('a failing smoke test (`--version` exits 3) rolls back to sh + cmd', () => {
    const fx = standIn(freshDir('smokefail'), { swarmboard: FAILS_VERSION_MJS })
    const r = install(fx)
    expect(r.mode).toBe('script')
    expect(r.fallbackReason).toBe('smoke-test-failed')
    expect(r.warnings[0]).toContain('swarmboard.exe --version: broken build')
    expect(ls(fx.binDir)).toEqual(NAMES.flatMap((n) => [n, `${n}.cmd`]).sort())
  })

  it('replaces a launcher while it is running (renamed aside), and the next install sweeps the leftover', async () => {
    const fx = standIn(freshDir('locked'))
    const oldBytes = Buffer.from(launcher)
    const idAt = oldBytes.indexOf(Buffer.from(WIN_LAUNCHER_BUILD_ID, 'utf16le'))
    expect(idAt).toBeGreaterThan(0)
    Buffer.from('swarmboard-launcher/1:0123456789abcdef', 'utf16le').copy(oldBytes, idAt)
    expect(isCurrentWinLauncher(oldBytes)).toBe(false)
    expect(install(fx, { compile: () => ({ ok: true, bytes: oldBytes }) }).mode).toBe('native')

    const mcp = path.join(fx.binDir, 'swarmboard-mcp.exe')
    const running = spawn(mcp, ['--stdin'], { stdio: ['pipe', 'pipe', 'pipe'] })
    started.add(running.pid!)
    let out = ''
    running.stdout.on('data', (d) => (out += d))
    const exited = new Promise<number | null>((resolve) => running.on('close', (code) => resolve(code)))
    await new Promise((r) => setTimeout(r, 300))

    const upgrade = install(fx)
    expect(upgrade.mode).toBe('native')
    expect(upgrade.bins.map((b) => b.status)).toEqual(['updated', 'updated', 'updated'])
    expect(upgrade.pendingDelete).toHaveLength(1)
    expect(path.basename(upgrade.pendingDelete[0]!)).toMatch(new RegExp(`^swarmboard-mcp\\.exe\\.old-${process.pid}$`))
    for (const n of NAMES) expect(isCurrentWinLauncher(fs.readFileSync(path.join(fx.binDir, `${n}.exe`)))).toBe(true)

    running.stdin.end('still served by the old launcher')
    expect(await exited).toBe(0)
    expect(JSON.parse(out).bytes).toBe('still served by the old launcher'.length)

    const sweep = install(fx)
    expect(sweep.removed).toEqual(upgrade.pendingDelete)
    expect(sweep.pendingDelete).toEqual([])
    expect(ls(fx.binDir)).toEqual(NAMES.flatMap((n) => [`${n}.cmd`, `${n}.exe`, `${n}.shim`]).sort())
  })

  it('uninstall run through swarmboard.exe exits 0 and the bin dir ends up empty', async () => {
    const winBinsUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'host', 'win-bins.ts')).href
    const fx = standIn(freshDir('selfexe'), { swarmboard: UNINSTALLER_MJS(winBinsUrl) })
    expect(install(fx).mode).toBe('native')
    const r = spawnSync(path.join(fx.binDir, 'swarmboard.exe'), [fx.binDir], { encoding: 'utf8', timeout: 20_000 })
    expect(r.status, r.stderr).toBe(0)
    const report = JSON.parse(r.stdout) as { pendingDelete: string[]; deferred: boolean }
    expect(report.pendingDelete.map((p) => path.basename(p))).toEqual([expect.stringMatching(/^swarmboard\.exe\.old-\d+$/)])
    expect(report.deferred).toBe(true)
    expect(await waitFor(() => ls(fx.binDir).length === 0, 10_000), ls(fx.binDir).join(',')).toBe(true)
  })

  it('a launcher held open without delete sharing is reported, not fatal, and removed on the next run', async () => {
    const fx = standIn(freshDir('held'))
    expect(install(fx).mode).toBe('native')
    const exe = path.join(fx.binDir, 'swarmboard.exe')
    const holder = spawn(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', `$f = [IO.File]::Open('${exe.replace(/'/g, "''")}', 'Open', 'Read', 'None'); [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); Start-Sleep 20`],
      { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    )
    started.add(holder.pid!)
    const gone = new Promise<void>((resolve) => holder.on('exit', () => resolve()))
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.on('data', (d: Buffer) => d.toString().includes('held') && resolve())
        holder.on('exit', () => reject(new Error('holder exited early')))
      })
      const toScript = install(fx, { env: { ...process.env, [WIN_NO_NATIVE_LAUNCHER_ENV]: '1' } })
      expect(toScript.warnings).toEqual([
        `could not remove ${exe} (in use); delete it once the process using it exits`,
        `swarmboard: the sh shim was not written because ${exe} is still present`,
      ])
      expect(fs.existsSync(path.join(fx.binDir, 'swarmboard.shim'))).toBe(true)
      expect(fs.existsSync(path.join(fx.binDir, 'swarmboard'))).toBe(false)
      expect(fs.existsSync(path.join(fx.binDir, 'swarmboard-mcp'))).toBe(true)

      const u = uninstallWinBins({ binDir: fx.binDir, names: NAMES })
      expect(u.warnings).toEqual([`could not remove ${exe} (in use); delete it once the process using it exits`])
      expect(u.removed.map((e) => e.path)).not.toContain(exe)
      expect(ls(fx.binDir)).toEqual(['swarmboard.exe'])
    } finally {
      killQuietly(holder.pid!)
      await gone
    }
    expect(uninstallWinBins({ binDir: fx.binDir, names: NAMES }).warnings).toEqual([])
    expect(ls(fx.binDir)).toEqual([])
  })

  it('uninstall run through swarmboard.cmd exits 0 without "The batch file cannot be found."', () => {
    const winBinsUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'host', 'win-bins.ts')).href
    const fx = standIn(freshDir('selfcmd'), { swarmboard: UNINSTALLER_MJS(winBinsUrl) })
    expect(install(fx, { env: { ...process.env, [WIN_NO_NATIVE_LAUNCHER_ENV]: '1' } }).mode).toBe('script')
    const r = cmdLine(`"${path.join(fx.binDir, 'swarmboard.cmd')}" "${fx.binDir}"`, process.env)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stderr).not.toMatch(/batch file cannot be found/i)
    expect(ls(fx.binDir)).toEqual([])
  })

  it('non-ASCII install path: .cmd works under code pages 437 and 1252 (bare and quoted name), exe reads the UTF-8 sidecar', () => {
    const profile = path.join(freshDir('unicode'), 'José ✓ user')
    // The default layout: ~/.local/bin and ~/.local/share/swarmboard/app (standIn writes <base>/app).
    const { pkg } = standIn(path.join(profile, '.local', 'share', 'swarmboard'))
    const fx = { pkg, binDir: path.join(profile, '.local', 'bin') }
    expect(install(fx, { env: { ...process.env, [WIN_NO_NATIVE_LAUNCHER_ENV]: '1' } }).mode).toBe('script')
    const env = envWithPath(fx.binDir)
    for (const cp of [437, 1252]) {
      for (const form of ['swarmboard', '"swarmboard"']) {
        const r = cmdLine(`chcp ${cp} >nul & ${form} "a&b" "x y" "é😀"`, env, root)
        expect(r.status, `${cp} ${form}: ${r.stderr}`).toBe(0)
        expect(JSON.parse(r.stdout), `${cp} ${form}`).toEqual(['a&b', 'x y', 'é😀'])
      }
    }
    const exit = cmdLine('chcp 437 >nul & swarmboard --exit 5', env)
    expect(exit.status).toBe(5)

    expect(install(fx).mode).toBe('native')
    const viaExe = spawnSync(path.join(fx.binDir, 'swarmboard.exe'), ['é😀'], { encoding: 'utf8' })
    expect(JSON.parse(viaExe.stdout)).toEqual(['é😀'])
  })

  it.skipIf(!fs.existsSync(GIT_BASH))('Git Bash: sh shim in script mode, the exe in native mode (args, stdin, exit code)', () => {
    const base = freshDir("bash café ✓ 100% wow!x! $HOME (x86) & ^ O'Brien")
    const fx = standIn(base)
    const runBash = (script: string) => {
      const file = path.join(base, `t${(seq += 1)}.sh`)
      fs.writeFileSync(file, script)
      // MSYS rewrites args that look like POSIX paths (`/leading`) for every native program; that is MSYS, not the shim.
      return spawnSync(GIT_BASH, ['--noprofile', '--norc', file], { encoding: 'utf8', env: envWithPath(fx.binDir, { MSYS2_ARG_CONV_EXCL: '*' }), timeout: 20_000 })
    }
    const script = [
      `swarmboard ${HOSTILE.map(bashQuote).join(' ')}`,
      'echo',
      `printf '%s' 'é😀 & | ^' | swarmboard --stdin`,
      'echo',
      'swarmboard --exit 5; echo "rc=$?"',
      '',
    ].join('\n')

    expect(install(fx, { env: { ...process.env, [WIN_NO_NATIVE_LAUNCHER_ENV]: '1' } }).mode).toBe('script')
    const viaSh = runBash(script)
    expect(viaSh.status, viaSh.stderr).toBe(0)
    const [args, stdin, rc] = viaSh.stdout.split('\n')
    expect(JSON.parse(args!)).toEqual(HOSTILE)
    expect(JSON.parse(stdin!).bytes).toBe(Buffer.byteLength('é😀 & | ^'))
    expect(rc).toBe('rc=5')

    expect(install(fx).mode).toBe('native')
    expect(fs.existsSync(path.join(fx.binDir, 'swarmboard'))).toBe(false)
    const viaExe = runBash(script)
    expect(viaExe.status, viaExe.stderr).toBe(0)
    expect(viaExe.stdout.split('\n')).toEqual(viaSh.stdout.split('\n'))
  })
})
