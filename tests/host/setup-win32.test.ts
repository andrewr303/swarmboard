// Windows hardening of `swarmboard setup` / `uninstall` (src/host/setup.ts), driven through the `platform` seam so it
// runs on every host. Each win32 behavior is paired with the same call under darwin/linux asserting today's POSIX
// behavior. The one real csc + exe end-to-end run is Windows-only. Everything lives in temp dirs; the real home, bin
// dir, %APPDATA% and %LOCALAPPDATA% are never touched (env vars the code reads are pointed at temp dirs and restored).
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildUniversalInstructionBlock,
  formatSetupReport,
  formatUninstallReport,
  runSetup,
  runUninstall,
  type SetupOptions,
} from '../../src/host/setup.ts'
import {
  WIN_CSC_ENV,
  WIN_NO_NATIVE_LAUNCHER_ENV,
  buildWinCmdShim,
  buildWinShShim,
  buildWinShimSidecar,
  findCsc,
  type CompileLauncher,
  type SmokeTestLauncher,
} from '../../src/host/win-bins.ts'
import { WIN_LAUNCHER_BUILD_ID } from '../../src/host/win-launcher-source.ts'

// ---------------------------------------------------------------------------------------------------------------------
// Module mocks (pass-through unless a test sets a hook): `fs.renameSync` failure injection, and `execFileSync` stand-ins
// for the Python TOML check and the `node <cli> daemon stop` child of uninstall.
// ---------------------------------------------------------------------------------------------------------------------
const hooks = vi.hoisted(() => ({
  failRename: null as null | ((from: string, to: string) => Error | null),
  renameCalls: [] as Array<{ from: string; to: string }>,
  python: null as null | ((file: string, args: readonly string[]) => void),
  pythonCalls: [] as Array<{ file: string; args: string[]; toml: string | null }>,
  nodeExec: null as null | ((args: readonly string[]) => void),
  nodeCalls: [] as string[][],
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const renameSync = ((from: fs.PathLike, to: fs.PathLike): void => {
    hooks.renameCalls.push({ from: String(from), to: String(to) })
    const injected = hooks.failRename?.(String(from), String(to))
    if (injected) throw injected
    actual.renameSync(from, to)
  }) as typeof actual.renameSync
  return { ...actual, renameSync, default: { ...actual, renameSync } }
})

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const realFs = await vi.importActual<typeof import('node:fs')>('node:fs')
  const execFileSync = ((file: string, args?: readonly string[], options?: unknown) => {
    const a = [...(args ?? [])]
    if (hooks.python && ['python3', 'python', 'py'].includes(file)) {
      const tmp = a[a.length - 1]
      hooks.pythonCalls.push({ file, args: a, toml: tmp && realFs.existsSync(tmp) ? realFs.readFileSync(tmp, 'utf8') : null })
      hooks.python(file, a)
      return Buffer.alloc(0)
    }
    if (hooks.nodeExec && file === process.execPath) {
      hooks.nodeCalls.push(a)
      hooks.nodeExec(a)
      return ''
    }
    return (actual.execFileSync as (...x: unknown[]) => unknown)(file, args, options)
  }) as unknown as typeof actual.execFileSync
  return { ...actual, execFileSync }
})

// ---------------------------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------------------------
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')
const IS_WIN = process.platform === 'win32'
const NAMES = ['swarmboard', 'swarmboard-mcp', 'swarmboard-daemon'] as const
const BLOCK = buildUniversalInstructionBlock()
const BOM = '\uFEFF'
const FAKE_EXE = Buffer.concat([Buffer.from('MZ fake launcher '), Buffer.from(WIN_LAUNCHER_BUILD_ID, 'utf16le')])
const POSIX = ['darwin', 'linux'] as const

const tmpDirs: string[] = []
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})
afterEach(() => {
  hooks.failRename = null
  hooks.renameCalls.length = 0
  hooks.python = null
  hooks.pythonCalls.length = 0
  hooks.nodeExec = null
  hooks.nodeCalls.length = 0
})

function mkTmp(prefix = 'sb-setup-win32-'): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  tmpDirs.push(d)
  return d
}

interface Fx {
  readonly root: string
  readonly home: string
  readonly pkg: string
  readonly binDir: string
  write(rel: string, content: string | Buffer): string
  read(rel: string): string
}

/** A temp home, a stand-in package (`dist/bin/*.mjs`, `docs/skill/*`) and a bin dir. */
function makeFx(): Fx {
  const root = mkTmp()
  const home = path.join(root, 'home')
  const pkg = path.join(root, 'pkg')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(pkg, 'dist', 'bin'), { recursive: true })
  fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"swarmboard","version":"0.0.0-test"}\n')
  for (const n of NAMES) fs.writeFileSync(path.join(pkg, 'dist', 'bin', `${n}.mjs`), `// ${n}\n`)
  fs.mkdirSync(path.join(pkg, 'docs', 'skill'), { recursive: true })
  fs.writeFileSync(path.join(pkg, 'docs', 'skill', 'SKILL.md'), '# Skill\n')
  fs.writeFileSync(path.join(pkg, 'docs', 'skill', 'JOIN.md'), '# Join\n')
  return {
    root,
    home,
    pkg,
    binDir: path.join(root, 'bin'),
    write(rel, content) {
      const f = path.join(home, ...rel.split('/'))
      fs.mkdirSync(path.dirname(f), { recursive: true })
      fs.writeFileSync(f, content)
      return f
    },
    read(rel) {
      return fs.readFileSync(path.join(home, ...rel.split('/')), 'utf8')
    },
  }
}

/** Only what a test opts into: no bins, shell, skills, instructions, MCP or board init. */
const QUIET = { skipInit: true, linkBins: false, configureShell: false, installSkills: false, configureInstructions: false } as const

function setup(fx: Fx, platform: NodeJS.Platform, extra: Partial<SetupOptions> = {}) {
  return runSetup({ home: fx.home, binDir: fx.binDir, packageRoot: fx.pkg, platform, ...QUIET, ...extra })
}

function fakeCompile(ok = true): CompileLauncher & { calls: number } {
  const fn = Object.assign(
    () => {
      fn.calls += 1
      return ok ? ({ ok: true, bytes: FAKE_EXE } as const) : ({ ok: false, cscMissing: true, reason: 'csc.exe (.NET Framework 4) not found' } as const)
    },
    { calls: 0 },
  )
  return fn
}

const fakeSmoke: SmokeTestLauncher = () => ({ ok: true })

const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'PATH'] as const

function withEnv<T>(patch: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>, run: () => T): T {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  try {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    return run()
  } finally {
    for (const k of ENV_KEYS) {
      const v = saved[k]
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

const ls = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [])

function errno(code: string): Error {
  return Object.assign(new Error(`injected ${code}`), { code, syscall: 'rename' })
}

function exitStatus(status: number): Error {
  return Object.assign(new Error(`Command failed (exit ${status})`), { status })
}

function probeSymlinks(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-setup-win32-probe-'))
  try {
    fs.writeFileSync(path.join(dir, 't'), '')
    fs.symlinkSync(path.join(dir, 't'), path.join(dir, 'l'))
    return fs.lstatSync(path.join(dir, 'l')).isSymbolicLink()
  } catch {
    return false
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
const CAN_SYMLINK = probeSymlinks()

// ---------------------------------------------------------------------------------------------------------------------
// 1-2. Bin launchers and uninstall
// ---------------------------------------------------------------------------------------------------------------------
describe('bin launchers: win32 installs them with installWinBins, POSIX keeps symlinks', () => {
  it('win32 native mode (stubbed csc + smoke test): exe + .shim + .cmd, report and summary, idempotent, uninstall leaves the bin dir empty', () => {
    const fx = makeFx()
    const compile = fakeCompile()
    const winLauncher = { env: {}, nodePath: 'C:\\nodejs\\node.exe', compile, smokeTest: fakeSmoke }
    const r = setup(fx, 'win32', { linkBins: true, winLauncher })
    expect(compile.calls).toBe(1)
    expect(r.bins).toEqual(NAMES.map((name) => ({ name, linkPath: path.join(fx.binDir, `${name}.exe`), target: path.join(fx.pkg, 'dist', 'bin', `${name}.mjs`), status: 'linked' })))
    expect(r.winLauncher).toEqual({ mode: 'native', fallbackReason: null, warnings: [], pendingDelete: [] })
    expect(ls(fx.binDir)).toEqual(NAMES.flatMap((n) => [`${n}.cmd`, `${n}.exe`, `${n}.shim`]).sort())
    for (const n of NAMES) {
      const target = path.join(fx.pkg, 'dist', 'bin', `${n}.mjs`)
      expect(fs.readFileSync(path.join(fx.binDir, `${n}.shim`), 'utf8')).toBe(buildWinShimSidecar(target, 'C:\\nodejs\\node.exe'))
      expect(fs.readFileSync(path.join(fx.binDir, `${n}.cmd`), 'utf8')).toBe(buildWinCmdShim(target, { binDir: fx.binDir }))
    }
    const summary = formatSetupReport(r).split('\n')
    expect(summary[1]).toBe('  bins: swarmboard=linked, swarmboard-mcp=linked, swarmboard-daemon=linked')
    expect(summary[2]).toBe('  launcher: native (<name>.exe + .shim; .cmd fallback)')
    expect(summary.filter((l) => l.startsWith('  warning:'))).toEqual([])

    const again = setup(fx, 'win32', { linkBins: true, winLauncher })
    expect(again.bins.map((b) => b.status)).toEqual(['unchanged', 'unchanged', 'unchanged'])
    expect(compile.calls).toBe(1)

    const u = runUninstall({ home: fx.home, binDir: fx.binDir, packageRoot: fx.pkg, platform: 'win32', winLauncher: { deferDelete: () => { throw new Error('nothing is running') } } })
    expect(u.removed.filter((e) => e.kind === 'bin').map((e) => path.basename(e.target)).sort()).toEqual(NAMES.flatMap((n) => [`${n}.cmd`, `${n}.exe`, `${n}.shim`]).sort())
    expect(u.winLauncher).toEqual({ warnings: [], pendingDelete: [], deferred: false })
    expect(ls(fx.binDir)).toEqual([])
  })

  it('win32 falls back to sh + .cmd script shims with a warning, and the summary says so', () => {
    const fx = makeFx()
    const r = setup(fx, 'win32', { linkBins: true, winLauncher: { env: {}, compile: fakeCompile(false), smokeTest: fakeSmoke } })
    expect(r.winLauncher?.mode).toBe('script')
    expect(r.winLauncher?.fallbackReason).toBe('csc-missing')
    expect(r.bins.map((b) => b.linkPath)).toEqual(NAMES.map((n) => path.join(fx.binDir, `${n}.cmd`)))
    expect(ls(fx.binDir)).toEqual(NAMES.flatMap((n) => [n, `${n}.cmd`]).sort())
    expect(fs.readFileSync(path.join(fx.binDir, 'swarmboard'), 'utf8')).toBe(buildWinShShim(path.join(fx.pkg, 'dist', 'bin', 'swarmboard.mjs')))
    const summary = formatSetupReport(r)
    expect(summary).toContain('\n  launcher: script shims (.cmd + sh) (csc.exe not found)\n')
    expect(summary).toContain('\n  warning: native launcher unavailable: csc.exe (.NET Framework 4) not found; using .cmd + sh shims\n')

    // Opting out by env gives the same layout, reported as the opt-out.
    const optOut = setup(fx, 'win32', { linkBins: true, winLauncher: { env: { [WIN_NO_NATIVE_LAUNCHER_ENV]: '1' } } })
    expect(optOut.winLauncher).toEqual({ mode: 'script', fallbackReason: 'opt-out', warnings: [], pendingDelete: [] })
    expect(optOut.bins.map((b) => b.status)).toEqual(['unchanged', 'unchanged', 'unchanged'])
    expect(formatSetupReport(optOut)).toContain(`\n  launcher: script shims (.cmd + sh) (${WIN_NO_NATIVE_LAUNCHER_ENV} is set)\n`)

    const u = runUninstall({ home: fx.home, binDir: fx.binDir, packageRoot: fx.pkg, platform: 'win32' })
    expect(u.removed.filter((e) => e.kind === 'bin')).toHaveLength(6)
    expect(ls(fx.binDir)).toEqual([])
    expect(formatUninstallReport(u)).not.toContain('warning:')
  })

  it('win32 --dry-run plans the launchers without writing anything', () => {
    const fx = makeFx()
    const r = setup(fx, 'win32', { linkBins: true, dryRun: true, winLauncher: { env: {}, compile: fakeCompile(), smokeTest: fakeSmoke } })
    expect(r.bins.map((b) => b.status)).toEqual(['linked', 'linked', 'linked'])
    expect(r.winLauncher?.mode).toBe('native')
    expect(fs.existsSync(fx.binDir)).toBe(false)
  })

  it('a missing built .mjs is still the same invalid_config error on win32', () => {
    const fx = makeFx()
    fs.rmSync(path.join(fx.pkg, 'dist', 'bin', 'swarmboard-mcp.mjs'))
    expect(() => setup(fx, 'win32', { linkBins: true, winLauncher: { env: {}, compile: fakeCompile(), smokeTest: fakeSmoke } })).toThrow(
      `missing built binary ${path.join(fx.pkg, 'dist', 'bin', 'swarmboard-mcp.mjs')} — run "pnpm build" first`,
    )
  })

  it.skipIf(!CAN_SYMLINK)('darwin/linux ignore the win32 seams: symlinks, no winLauncher key, no launcher line', () => {
    for (const platform of POSIX) {
      const fx = makeFx()
      const compile = fakeCompile()
      const r = setup(fx, platform, { linkBins: true, winLauncher: { env: {}, compile, smokeTest: fakeSmoke } })
      expect(compile.calls).toBe(0)
      expect(Object.hasOwn(r, 'winLauncher')).toBe(false)
      expect(ls(fx.binDir)).toEqual([...NAMES].sort())
      for (const n of NAMES) expect(fs.lstatSync(path.join(fx.binDir, n)).isSymbolicLink()).toBe(true)
      expect(formatSetupReport(r)).not.toContain('launcher:')
      const u = runUninstall({ home: fx.home, binDir: fx.binDir, packageRoot: fx.pkg, platform })
      expect(Object.hasOwn(u, 'winLauncher')).toBe(false)
      expect(ls(fx.binDir)).toEqual([])
    }
  })
})

describe('uninstall stops the daemon with `node <package>/dist/bin/swarmboard.mjs` (SHIM-6)', () => {
  function fixture(): Fx {
    const fx = makeFx()
    fx.write('.local/state/swarmboard/global/board.db', 'stand-in')
    fs.mkdirSync(fx.binDir, { recursive: true })
    fs.writeFileSync(path.join(fx.binDir, 'swarmboard'), buildWinShShim(path.join(fx.pkg, 'dist', 'bin', 'swarmboard.mjs')))
    hooks.nodeExec = () => {}
    return fx
  }

  it('win32: never runs the extensionless sh shim with node; uses the package .mjs', () => {
    const fx = fixture()
    const u = runUninstall({ home: fx.home, binDir: fx.binDir, platform: 'win32' })
    expect(hooks.nodeCalls).toEqual([[path.join(REPO_ROOT, 'dist', 'bin', 'swarmboard.mjs'), 'daemon', 'stop', '--db', path.join(fx.home, '.local', 'state', 'swarmboard', 'global', 'board.db')]])
    expect(u.daemonStopped).toBe(true)
    expect(ls(fx.binDir)).toEqual([])
  })

  it('darwin/linux: still prefer <binDir>/swarmboard when it exists (unchanged)', () => {
    for (const platform of POSIX) {
      const fx = fixture()
      hooks.nodeCalls.length = 0
      runUninstall({ home: fx.home, binDir: fx.binDir, platform })
      expect(hooks.nodeCalls[0]?.[0]).toBe(path.join(fx.binDir, 'swarmboard'))
    }
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// 3. binDirOnPath
// ---------------------------------------------------------------------------------------------------------------------
describe('binDirOnPath (SHIM-10/F9)', () => {
  it('win32 matches a PATH entry case-insensitively, quoted, with a trailing separator; POSIX keeps the exact compare', () => {
    const fx = makeFx()
    const variant = `"${fx.binDir.toUpperCase()}${path.sep}"`
    const other = path.join(fx.root, 'elsewhere')
    withEnv({ PATH: `${other};${variant}` }, () => {
      const win = setup(fx, 'win32', { dryRun: true })
      expect(win.binDirOnPath).toBe(true)
      for (const platform of POSIX) expect(setup(fx, platform, { dryRun: true }).binDirOnPath).toBe(false)
    })
    withEnv({ PATH: `${other};${fx.binDir.toLowerCase()}` }, () => {
      expect(setup(fx, 'win32', { dryRun: true }).binDirOnPath).toBe(true)
    })
    withEnv({ PATH: other }, () => {
      expect(setup(fx, 'win32', { dryRun: true }).binDirOnPath).toBe(false)
    })
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// 4. atomicWrite and the skill-link backup rename
// ---------------------------------------------------------------------------------------------------------------------
describe('rename retries (F5/FS-2)', () => {
  const configPath = (fx: Fx, platform: NodeJS.Platform) =>
    platform === 'win32' ? path.join(fx.home, 'AppData', 'Roaming', 'swarmboard', 'config.json') : path.join(fx.home, '.config', 'swarmboard', 'config.json')
  const tmpLeft = (fx: Fx, platform: NodeJS.Platform) => ls(path.dirname(configPath(fx, platform))).filter((n) => n.includes('.tmp'))

  it('win32 retries a briefly blocked rename (EPERM x3) and the write lands', () => {
    const fx = makeFx()
    const dest = configPath(fx, 'win32')
    let left = 3
    hooks.failRename = (_from, to) => (to === dest && left-- > 0 ? errno('EPERM') : null)
    const r = withEnv({ HOME: path.join(fx.root, 'decoy') }, () => setup(fx, 'win32'))
    expect(r.config?.status).toBe('created')
    expect(hooks.renameCalls.filter((c) => c.to === dest)).toHaveLength(4)
    expect(JSON.parse(fs.readFileSync(dest, 'utf8')).default).toBe('global')
    expect(tmpLeft(fx, 'win32')).toEqual([])
  })

  it('win32 gives up after the retries with the same error and no tmp file left', () => {
    const fx = makeFx()
    const dest = configPath(fx, 'win32')
    const err = errno('EBUSY')
    hooks.failRename = (_from, to) => (to === dest ? err : null)
    let thrown: unknown = null
    try {
      setup(fx, 'win32')
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBe(err)
    expect(hooks.renameCalls.filter((c) => c.to === dest).length).toBeGreaterThan(1)
    expect(fs.existsSync(dest)).toBe(false)
    expect(tmpLeft(fx, 'win32')).toEqual([])
  })

  it('darwin/linux: one attempt, the same error out, tmp removed (unchanged)', () => {
    for (const platform of POSIX) {
      const fx = makeFx()
      const dest = configPath(fx, platform)
      const err = errno('EPERM')
      hooks.renameCalls.length = 0
      hooks.failRename = (_from, to) => (to === dest ? err : null)
      let thrown: unknown = null
      try {
        setup(fx, platform)
      } catch (e) {
        thrown = e
      }
      expect(thrown).toBe(err)
      expect(hooks.renameCalls.filter((c) => c.to === dest)).toHaveLength(1)
      expect(tmpLeft(fx, platform)).toEqual([])
    }
  })

  it('win32 retries the backup rename of a real directory where the skill link goes; POSIX tries once', () => {
    const fx = makeFx()
    const linkPath = fx.write('.claude/skills/swarmboard/SKILL.md', 'mine\n') && path.join(fx.home, '.claude', 'skills', 'swarmboard')
    const bak = `${linkPath}.bak.swarmboard`
    let left = 2
    hooks.failRename = (from, to) => (from === linkPath && to === bak && left-- > 0 ? errno('EPERM') : null)
    const r = setup(fx, 'win32', { installSkills: true })
    expect(r.skills.symlinks.find((s) => s.harness === 'claude')?.status).toBe('linked')
    expect(hooks.renameCalls.filter((c) => c.to === bak)).toHaveLength(3)
    expect(fs.readFileSync(path.join(bak, 'SKILL.md'), 'utf8')).toBe('mine\n')
    expect(fs.readFileSync(path.join(linkPath, 'SKILL.md'), 'utf8')).toBe('# Skill\n')

    for (const platform of POSIX) {
      const p = makeFx()
      const link = p.write('.claude/skills/swarmboard/SKILL.md', 'mine\n') && path.join(p.home, '.claude', 'skills', 'swarmboard')
      hooks.renameCalls.length = 0
      hooks.failRename = (from) => (from === link ? errno('EPERM') : null)
      // Today the failed rename is swallowed and the link then cannot be created over the directory.
      expect(() => setup(p, platform, { installSkills: true })).toThrow()
      expect(hooks.renameCalls.filter((c) => c.from === link)).toHaveLength(1)
      expect(fs.readFileSync(path.join(link, 'SKILL.md'), 'utf8')).toBe('mine\n')
    }
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// 5. UTF-8 BOM: JSON configs and instruction files
// ---------------------------------------------------------------------------------------------------------------------
describe('UTF-8 BOM in JSON configs (FS-3)', () => {
  const claudeJson = `${BOM}{"numStartups":1,"mcpServers":{"keep":{"command":"echo"},"swarmboard":{"command":"old"}}}`

  it('win32 reads BOM-prefixed JSON configs in setup --mcp, default setup and uninstall', () => {
    const fx = makeFx()
    fx.write('.claude.json', claudeJson)
    fx.write('AppData/Roaming/swarmboard/config.json', `${BOM}{"version":1,"theme":"dark"}`)
    const r = setup(fx, 'win32', { configureMcp: true })
    expect(r.config?.status).toBe('updated')
    expect(JSON.parse(fx.read('AppData/Roaming/swarmboard/config.json')).theme).toBe('dark')
    expect(r.mcp.find((m) => m.harness === 'claude-code')).toMatchObject({ status: 'updated', verified: 'json' })
    const written = JSON.parse(fx.read('.claude.json')) as { numStartups: number; mcpServers: Record<string, { command: string }> }
    expect(written.numStartups).toBe(1)
    expect(written.mcpServers['keep']).toEqual({ command: 'echo' })
    expect(written.mcpServers['swarmboard']?.command).toBe(process.execPath)

    // Default setup removes the entry from a BOM-prefixed file; so does uninstall.
    fx.write('.claude.json', claudeJson)
    const d = setup(fx, 'win32')
    expect(d.mcp).toEqual([{ harness: 'claude-code', path: path.join(fx.home, '.claude.json'), status: 'removed' }])
    fx.write('.claude.json', claudeJson)
    const u = runUninstall({ home: fx.home, binDir: fx.binDir, packageRoot: fx.pkg, platform: 'win32' })
    expect(u.removed.map((e) => e.kind)).toContain('mcp-json')
    expect(JSON.parse(fx.read('.claude.json')).mcpServers).toEqual({ keep: { command: 'echo' } })
  })

  it('darwin/linux keep strict JSON.parse: a BOM is still a syntax error (unchanged)', () => {
    for (const platform of POSIX) {
      const fx = makeFx()
      fx.write('.claude.json', claudeJson)
      expect(() => setup(fx, platform, { configureMcp: true })).toThrow(SyntaxError)
      expect(() => setup(fx, platform)).toThrow(SyntaxError)
      const cfg = makeFx()
      cfg.write('.config/swarmboard/config.json', `${BOM}{"version":1}`)
      expect(() => withEnv({ HOME: path.join(cfg.root, 'decoy') }, () => setup(cfg, platform))).toThrow(SyntaxError)
    }
  })
})

describe('UTF-8 BOM in instruction files (F4)', () => {
  const instr = (fx: Fx, platform: NodeJS.Platform) => setup(fx, platform, { configureInstructions: true })
  const uninstall = (fx: Fx, platform: NodeJS.Platform) => runUninstall({ home: fx.home, binDir: fx.binDir, packageRoot: fx.pkg, platform })
  const crlf = (s: string) => s.replace(/\n/g, '\r\n')

  it('win32 keeps the BOM at byte 0 and puts the block after it (CRLF kept); rerun unchanged; uninstall restores the bytes', () => {
    const fx = makeFx()
    const original = `${BOM}# Rules\r\n\r\nKeep.\r\n`
    fx.write('AGENTS.md', original)
    const r = instr(fx, 'win32')
    expect(r.instructions.find((i) => i.path === path.join(fx.home, 'AGENTS.md'))?.status).toBe('prepended')
    expect(fx.read('AGENTS.md')).toBe(`${BOM}${crlf(BLOCK)}\r\n\r\n# Rules\r\n\r\nKeep.\r\n`)
    expect(instr(fx, 'win32').instructions.find((i) => i.path === path.join(fx.home, 'AGENTS.md'))?.status).toBe('unchanged')
    uninstall(fx, 'win32')
    expect(fx.read('AGENTS.md')).toBe(original)
  })

  it('win32 finds YAML front matter behind a BOM and inserts after it; uninstall restores the bytes', () => {
    const fx = makeFx()
    const original = `${BOM}---\nname: x\n---\n# Mine\n`
    fx.write('.claude/CLAUDE.md', original)
    instr(fx, 'win32')
    expect(fx.read('.claude/CLAUDE.md')).toBe(`${BOM}---\nname: x\n---\n${BLOCK}\n\n# Mine\n`)
    uninstall(fx, 'win32')
    expect(fx.read('.claude/CLAUDE.md')).toBe(original)
  })

  it('win32 moves a BOM an earlier release left behind the block back to byte 0', () => {
    const fx = makeFx()
    fx.write('AGENTS.md', `${BLOCK}\n\n${BOM}# Mine\n`)
    const r = instr(fx, 'win32')
    expect(r.instructions.find((i) => i.path === path.join(fx.home, 'AGENTS.md'))?.status).toBe('updated')
    expect(fx.read('AGENTS.md')).toBe(`${BOM}${BLOCK}\n\n# Mine\n`)
    uninstall(fx, 'win32')
    expect(fx.read('AGENTS.md')).toBe(`${BOM}# Mine\n`)
  })

  it('win32 sees a hand-pasted note behind a BOM (present-unmanaged)', () => {
    const fx = makeFx()
    const original = `${BOM}## Swarmboard coordination\n\nHand copy.\n`
    fx.write('AGENTS.md', original)
    expect(instr(fx, 'win32').instructions.find((i) => i.path === path.join(fx.home, 'AGENTS.md'))?.status).toBe('present-unmanaged')
    expect(fx.read('AGENTS.md')).toBe(original)
  })

  it('darwin/linux: the block still goes before the BOM, and uninstall restores the bytes (unchanged)', () => {
    for (const platform of POSIX) {
      const fx = makeFx()
      const original = `${BOM}# Rules\n`
      fx.write('AGENTS.md', original)
      instr(fx, platform)
      expect(fx.read('AGENTS.md')).toBe(`${BLOCK}\n\n${BOM}# Rules\n`)
      uninstall(fx, platform)
      expect(fx.read('AGENTS.md')).toBe(original)
    }
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// 6. Codex TOML validation without a usable python3 (FS-6/F3)
// ---------------------------------------------------------------------------------------------------------------------
describe('Codex TOML validation (FS-6/F3)', () => {
  const STORE_STUB = 9009
  const tomlFx = (content = 'model = "x"\n') => {
    const fx = makeFx()
    fx.write('.codex/config.toml', content)
    return fx
  }
  const codex = (r: ReturnType<typeof setup>) => r.mcp.find((m) => m.harness === 'codex')

  it('win32: Store alias stubs and a missing py launcher fall back to the regex check; setup completes', () => {
    const fx = tomlFx()
    hooks.python = (file) => {
      if (file === 'py') throw Object.assign(new Error('spawn py ENOENT'), { code: 'ENOENT' })
      throw exitStatus(STORE_STUB)
    }
    const r = setup(fx, 'win32', { configureMcp: true })
    expect(codex(r)).toMatchObject({ status: 'added', verified: 'regex-fallback' })
    expect(fx.read('.codex/config.toml')).toContain('[mcp_servers.swarmboard]')
    const tried = hooks.pythonCalls.map((c) => [c.file, ...c.args.slice(0, c.file === 'py' ? 2 : 1)].join(' '))
    expect(tried.slice(0, 3)).toEqual(['python3 -c', 'python -c', 'py -3 -c'])
    // Default setup / uninstall remove the block through the same check.
    expect(codex(setup(fx, 'win32'))?.status).toBe('removed')
    expect(fx.read('.codex/config.toml')).toBe('model = "x"\n')
  })

  it('win32: the next interpreter that can answer is used', () => {
    const fx = tomlFx()
    hooks.python = (file) => {
      if (file === 'python3') throw exitStatus(STORE_STUB)
    }
    expect(codex(setup(fx, 'win32', { configureMcp: true }))?.verified).toBe('tomllib')
    expect(hooks.pythonCalls.map((c) => c.file).slice(0, 2)).toEqual(['python3', 'python'])
  })

  it('win32: a real tomllib verdict (exit 43) still fails and leaves the file untouched', () => {
    const fx = tomlFx()
    hooks.python = () => {
      throw exitStatus(43)
    }
    expect(() => setup(fx, 'win32', { configureMcp: true })).toThrow(`${path.join(fx.home, '.codex', 'config.toml')}: TOML validation failed`)
    expect(fx.read('.codex/config.toml')).toBe('model = "x"\n')
    expect(hooks.pythonCalls).toHaveLength(1)
  })

  it('win32: a leading BOM stays in the file but is not fed to tomllib', () => {
    const fx = tomlFx(`${BOM}model = "x"\n`)
    hooks.python = () => {}
    expect(codex(setup(fx, 'win32', { configureMcp: true }))?.verified).toBe('tomllib')
    expect(hooks.pythonCalls.length).toBeGreaterThan(0)
    for (const c of hooks.pythonCalls) expect(c.toml?.startsWith(BOM)).toBe(false)
    expect(fx.read('.codex/config.toml').startsWith(`${BOM}model = "x"\n`)).toBe(true)
  })

  it('darwin/linux: only python3 is tried, a non-verdict exit still fails, ENOENT still falls back (unchanged)', () => {
    for (const platform of POSIX) {
      const fx = tomlFx()
      hooks.pythonCalls.length = 0
      hooks.python = () => {
        throw exitStatus(STORE_STUB)
      }
      expect(() => setup(fx, platform, { configureMcp: true })).toThrow('TOML validation failed')
      expect(hooks.pythonCalls.map((c) => c.file)).toEqual(['python3'])
      expect(hooks.pythonCalls[0]!.args[1]).not.toContain('43')

      hooks.python = () => {
        throw Object.assign(new Error('spawn python3 ENOENT'), { code: 'ENOENT' })
      }
      expect(codex(setup(fx, platform, { configureMcp: true }))?.verified).toBe('regex-fallback')
    }
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// 7. Default home when HOME != USERPROFILE (F6)
// ---------------------------------------------------------------------------------------------------------------------
describe('default home (F6)', () => {
  it('win32 treats --home equal to USERPROFILE as the real home even when HOME differs; POSIX still compares HOME', () => {
    const fx = makeFx()
    const appData = mkTmp('sb-setup-win32-appdata-')
    const localAppData = mkTmp('sb-setup-win32-localappdata-')
    fs.mkdirSync(path.join(localAppData, 'swarmboard'))
    withEnv({ USERPROFILE: fx.home, HOME: path.join(fx.root, 'git-bash-home'), APPDATA: appData, LOCALAPPDATA: localAppData }, () => {
      const win = setup(fx, 'win32', { dryRun: true })
      expect(win.config?.path).toBe(path.join(appData, 'swarmboard', 'config.json'))
      const winU = runUninstall({ home: fx.home, binDir: fx.binDir, packageRoot: fx.pkg, platform: 'win32', dryRun: true, purgeData: true })
      expect(winU.removed).toContainEqual({ kind: 'data', target: path.join(localAppData, 'swarmboard'), status: 'would-remove' })

      for (const platform of POSIX) {
        const posix = setup(fx, platform, { dryRun: true })
        expect(posix.config?.path).toBe(path.join(fx.home, '.config', 'swarmboard', 'config.json'))
        const u = runUninstall({ home: fx.home, binDir: fx.binDir, packageRoot: fx.pkg, platform, dryRun: true, purgeData: true })
        expect(u.removed.map((e) => e.target)).not.toContain(path.join(localAppData, 'swarmboard'))
      }
    })
    // win32 with a different USERPROFILE: an isolated --home, so %APPDATA% is not used.
    withEnv({ USERPROFILE: path.join(fx.root, 'someone-else'), HOME: fx.home, APPDATA: appData }, () => {
      expect(setup(fx, 'win32', { dryRun: true }).config?.path).toBe(path.join(fx.home, 'AppData', 'Roaming', 'swarmboard', 'config.json'))
    })
    expect(fs.readdirSync(appData)).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// End to end on a real Windows host: csc-compiled launcher, real exe, real uninstall.
// ---------------------------------------------------------------------------------------------------------------------
describe.skipIf(!IS_WIN || findCsc(process.env) === null)('Windows end to end: runSetup / runUninstall with the real native launcher', () => {
  it('installs swarmboard.exe that runs `--version`, re-runs unchanged, and uninstall leaves the bin dir empty', () => {
    const fx = makeFx()
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env[WIN_NO_NATIVE_LAUNCHER_ENV]
    delete env[WIN_CSC_ENV]
    const opts = { home: fx.home, binDir: fx.binDir, packageRoot: REPO_ROOT, platform: 'win32', ...QUIET, linkBins: true, winLauncher: { env } } as const
    const r = runSetup(opts)
    expect(r.winLauncher).toEqual({ mode: 'native', fallbackReason: null, warnings: [], pendingDelete: [] })
    expect(r.bins.map((b) => b.status)).toEqual(['linked', 'linked', 'linked'])
    expect(ls(fx.binDir)).toEqual(NAMES.flatMap((n) => [`${n}.cmd`, `${n}.exe`, `${n}.shim`]).sort())

    const version = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }).version
    const run = spawnSync(path.join(fx.binDir, 'swarmboard.exe'), ['--version'], { encoding: 'utf8', windowsHide: true })
    expect(run.status, run.stderr).toBe(0)
    expect(run.stdout).toContain(version)

    const again = runSetup(opts)
    expect(again.bins.map((b) => b.status)).toEqual(['unchanged', 'unchanged', 'unchanged'])
    expect(again.winLauncher?.mode).toBe('native')

    const u = runUninstall({ home: fx.home, binDir: fx.binDir, packageRoot: REPO_ROOT, platform: 'win32' })
    expect(u.winLauncher).toEqual({ warnings: [], pendingDelete: [], deferred: false })
    expect(ls(fx.binDir)).toEqual([])
  }, 120_000)
})
