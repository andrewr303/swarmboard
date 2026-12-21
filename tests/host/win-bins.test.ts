// Windows bin launchers (src/host/win-bins.ts): pure content builders, PATH matching, and install/uninstall driven
// through injected compile / smoke-test seams. Runs on every host: win32 semantics come from the `platform` option,
// and darwin/linux must stay a no-op. Real csc/exe behavior is covered in win-bins-native.test.ts (Windows only).
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  WIN_CSC_ENV,
  WIN_NO_NATIVE_LAUNCHER_ENV,
  WIN_SH_SHIM_MARKER,
  buildWinCmdShim,
  buildWinShShim,
  buildWinShimSidecar,
  compileWinLauncherWithCsc,
  findCsc,
  installWinBins,
  isCurrentWinLauncher,
  isDirOnPathWin,
  smokeTestWinLauncher,
  uninstallWinBins,
  type CompileLauncher,
  type CompileLauncherResult,
  type InstallWinBinsOptions,
  type SmokeTestLauncher,
  type WinBinsExec,
} from '../../src/host/win-bins.ts'
import { WIN_LAUNCHER_BUILD_ID, WIN_LAUNCHER_SOURCE } from '../../src/host/win-launcher-source.ts'

const NAMES = ['swarmboard', 'swarmboard-mcp', 'swarmboard-daemon'] as const
const FAKE_EXE = Buffer.concat([Buffer.from('MZ fake launcher '), Buffer.from(WIN_LAUNCHER_BUILD_ID, 'utf16le')])
const OLD_EXE = Buffer.concat([Buffer.from('MZ fake launcher '), Buffer.from('swarmboard-launcher/1:0000000000000000', 'utf16le')])

const tmpDirs: string[] = []
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function mkTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-win-bins-'))
  tmpDirs.push(d)
  return d
}

/** A package root with `dist/bin/<name>.mjs` stand-ins and an empty bin dir next to it. */
function fixture(): { root: string; pkg: string; binDir: string } {
  const root = mkTmp()
  const pkg = path.join(root, 'app')
  fs.mkdirSync(path.join(pkg, 'dist', 'bin'), { recursive: true })
  for (const n of NAMES) fs.writeFileSync(path.join(pkg, 'dist', 'bin', `${n}.mjs`), `// ${n}\n`)
  return { root, pkg, binDir: path.join(root, 'bin') }
}

function fakeCompile(result: CompileLauncherResult = { ok: true, bytes: FAKE_EXE }): CompileLauncher & { calls: number } {
  const fn = Object.assign(() => {
    fn.calls += 1
    return result
  }, { calls: 0 })
  return fn
}

function fakeSmoke(ok: boolean | ((exe: string) => boolean) = true): SmokeTestLauncher & { probed: string[] } {
  const fn = Object.assign(
    (exe: string) => {
      fn.probed.push(exe)
      const pass = typeof ok === 'function' ? ok(exe) : ok
      return pass ? { ok: true } : { ok: false, detail: 'blocked by policy' }
    },
    { probed: [] as string[] },
  )
  return fn
}

function install(fx: { pkg: string; binDir: string }, extra: Partial<InstallWinBinsOptions> = {}) {
  return installWinBins({
    binDir: fx.binDir,
    packageRoot: fx.pkg,
    names: NAMES,
    platform: 'win32',
    env: {},
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    compile: fakeCompile(),
    smokeTest: fakeSmoke(),
    ...extra,
  })
}

const ls = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [])

/** The MSYS name clash: `<name>` and `<name>.exe` must never both exist. */
function expectNoExeShClash(binDir: string): void {
  for (const n of NAMES) {
    expect(fs.existsSync(path.join(binDir, n)) && fs.existsSync(path.join(binDir, `${n}.exe`)), n).toBe(false)
  }
}

describe('content builders', () => {
  it('.cmd for an ASCII target: absolute path, % doubled, (goto) self-termination, CRLF', () => {
    expect(buildWinCmdShim('C:\\Users\\ann\\.local\\share\\swarmboard\\app\\dist\\bin\\swarmboard.mjs')).toBe(
      '@echo off\r\n(goto) 2>nul & node "C:\\Users\\ann\\.local\\share\\swarmboard\\app\\dist\\bin\\swarmboard.mjs" %*\r\n',
    )
    expect(buildWinCmdShim('C:\\100%PATH% off\\wow!x! (x86) & ^ co\\swarmboard.mjs')).toBe(
      '@echo off\r\n(goto) 2>nul & node "C:\\100%%PATH%% off\\wow!x! (x86) & ^ co\\swarmboard.mjs" %*\r\n',
    )
  })

  it('.cmd for a non-ASCII target: %~dp0-relative first (default layout), chcp 65001 + absolute as the fallback', () => {
    const binDir = 'C:\\Users\\José ✓\\.local\\bin'
    const target = 'C:\\Users\\José ✓\\.local\\share\\swarmboard\\app\\dist\\bin\\swarmboard.mjs'
    const text = buildWinCmdShim(target, { binDir })
    expect(text).toBe(
      [
        '@echo off',
        'setlocal',
        'if exist "%~dp0..\\share\\swarmboard\\app\\dist\\bin\\swarmboard.mjs" (goto) 2>nul & node "%~dp0..\\share\\swarmboard\\app\\dist\\bin\\swarmboard.mjs" %*',
        `for /f "tokens=2 delims=:." %%c in ('chcp') do set "SB_CP=%%c"`,
        'chcp 65001 >nul',
        `(goto) 2>nul & chcp %SB_CP% >nul & node "${target}" %*`,
        '',
      ].join('\r\n'),
    )
    expect(text.replace(/\r\n/g, '')).not.toContain('\n')
    // Everything before the UTF-8 path line is ASCII, so it decodes the same under any console code page.
    const lines = text.split('\r\n')
    expect(lines.slice(0, 5).every((l) => /^[\x00-\x7f]*$/.test(l))).toBe(true)
  })

  it('.cmd for a non-ASCII target with no ASCII relative route (other drive, or no binDir) has no %~dp0 line', () => {
    const target = 'D:\\Ünïcode\\app\\dist\\bin\\swarmboard.mjs'
    for (const text of [buildWinCmdShim(target, { binDir: 'C:\\Users\\a\\.local\\bin' }), buildWinCmdShim(target)]) {
      expect(text).not.toContain('%~dp0')
      expect(text).toContain('chcp 65001 >nul')
      expect(text.endsWith(`(goto) 2>nul & chcp %SB_CP% >nul & node "${target}" %*\r\n`)).toBe(true)
    }
  })

  it('sh shim: LF, marker, forward slashes, single-quoted with embedded quotes escaped', () => {
    expect(buildWinShShim('C:\\Users\\ann\\app\\dist\\bin\\swarmboard.mjs')).toBe(
      `#!/bin/sh\n${WIN_SH_SHIM_MARKER}\nexec node 'C:/Users/ann/app/dist/bin/swarmboard.mjs' "$@"\n`,
    )
    expect(buildWinShShim("C:\\O'Brien $HOME `x` 100%\\swarmboard.mjs")).toBe(
      `#!/bin/sh\n${WIN_SH_SHIM_MARKER}\nexec node 'C:/O'\\''Brien $HOME \`x\` 100%/swarmboard.mjs' "$@"\n`,
    )
  })

  it('sidecar: line 1 target, line 2 node, LF', () => {
    expect(buildWinShimSidecar('C:\\app\\swarmboard.mjs', 'C:\\Program Files\\nodejs\\node.exe')).toBe(
      'C:\\app\\swarmboard.mjs\nC:\\Program Files\\nodejs\\node.exe\n',
    )
  })

  it('launcher source: ASCII, CRLF, embeds the build id, exact node-missing message, C# 5 safe', () => {
    expect(/^[\x00-\x7f]*$/.test(WIN_LAUNCHER_SOURCE)).toBe(true)
    expect(WIN_LAUNCHER_SOURCE.replace(/\r\n/g, '')).not.toContain('\n')
    expect(WIN_LAUNCHER_BUILD_ID).toMatch(/^swarmboard-launcher\/1:[0-9a-f]{16}$/)
    expect(WIN_LAUNCHER_SOURCE).toContain(`"${WIN_LAUNCHER_BUILD_ID}"`)
    expect(WIN_LAUNCHER_SOURCE).not.toContain('@@SWARMBOARD_LAUNCHER_BUILD_ID@@')
    expect(WIN_LAUNCHER_SOURCE).toContain('"swarmboard: node not found on PATH (need Node >= 22.18)"')
    expect(WIN_LAUNCHER_SOURCE).toContain('JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK')
    expect(WIN_LAUNCHER_SOURCE).toContain('PROC_THREAD_ATTRIBUTE_HANDLE_LIST')
    // C# 6+ syntax the .NET Framework 4 csc rejects
    expect(WIN_LAUNCHER_SOURCE).not.toMatch(/\$"|\?\.|=>\s*[^{]|nameof\(/)
  })

  it('isCurrentWinLauncher matches the embedded UTF-16LE build id only', () => {
    expect(isCurrentWinLauncher(FAKE_EXE)).toBe(true)
    expect(isCurrentWinLauncher(OLD_EXE)).toBe(false)
    expect(isCurrentWinLauncher(Buffer.from(WIN_LAUNCHER_BUILD_ID, 'utf8'))).toBe(false)
  })
})

describe('isDirOnPathWin', () => {
  const dir = 'C:\\Users\\alice\\.local\\bin'
  it.each([
    ['exact', 'C:\\Windows;C:\\Users\\alice\\.local\\bin', true],
    ['case-insensitive', 'c:\\users\\alice\\.local\\bin', true],
    ['quoted entry', 'C:\\Windows;"C:\\Users\\alice\\.local\\bin";C:\\x', true],
    ['trailing separator', 'C:\\Users\\alice\\.local\\bin\\', true],
    ['forward slashes', 'C:/Users/alice/.local/bin/', true],
    ['dot segments', 'C:\\Users\\alice\\x\\..\\.local\\bin', true],
    ['empty entries around it', ';;C:\\Users\\alice\\.local\\bin;;', true],
    ['unexpanded variable (Windows does not expand it either)', '%USERPROFILE%\\.local\\bin', false],
    ['prefix only', 'C:\\Users\\alice\\.local', false],
    ['longer sibling', 'C:\\Users\\alice\\.local\\bin2', false],
    ['POSIX delimiter is not a Windows delimiter', 'C:\\Windows:C:\\Users\\alice\\.local\\bin', false],
  ])('%s', (_label, pathEnv, expected) => {
    expect(isDirOnPathWin(dir, pathEnv)).toBe(expected)
  })
  it('missing PATH', () => {
    expect(isDirOnPathWin(dir, undefined)).toBe(false)
    expect(isDirOnPathWin(dir, '')).toBe(false)
  })
})

describe('findCsc / default compile / default smoke test', () => {
  const windir = 'C:\\Windows'
  const fw64 = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'
  const fw32 = 'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe'

  it('prefers Framework64, falls back to Framework, honors the override only if it exists', () => {
    expect(findCsc({ WINDIR: windir }, (p) => p === fw64 || p === fw32)).toBe(fw64)
    expect(findCsc({ SystemRoot: windir }, (p) => p === fw32)).toBe(fw32)
    expect(findCsc({}, () => true)).toBe(null)
    expect(findCsc({ WINDIR: windir, [WIN_CSC_ENV]: 'D:\\tools\\csc.exe' }, (p) => p === 'D:\\tools\\csc.exe')).toBe('D:\\tools\\csc.exe')
    expect(findCsc({ WINDIR: windir, [WIN_CSC_ENV]: 'D:\\nope\\csc.exe' }, (p) => p === fw64)).toBe(null)
  })

  it('compile reports csc-missing when the override points nowhere', () => {
    const r = compileWinLauncherWithCsc({ source: WIN_LAUNCHER_SOURCE, env: { [WIN_CSC_ENV]: path.join(mkTmp(), 'missing-csc.exe') }, exec: () => ({ status: 0, stdout: '', stderr: '' }) })
    expect(r).toEqual({ ok: false, cscMissing: true, reason: 'csc.exe (.NET Framework 4) not found' })
  })

  it('compile runs csc in a temp dir with relative names, returns the exe bytes, and memoizes', () => {
    const csc = path.join(mkTmp(), 'csc.exe')
    fs.writeFileSync(csc, '')
    const calls: { file: string; args: readonly string[]; source: string }[] = []
    const exec: WinBinsExec = (file, args, options) => {
      calls.push({ file, args, source: fs.readFileSync(path.join(options.cwd!, 'launcher.cs'), 'utf8') })
      fs.writeFileSync(path.join(options.cwd!, 'launcher.exe'), FAKE_EXE)
      return { status: 0, stdout: '', stderr: '' }
    }
    const first = compileWinLauncherWithCsc({ source: WIN_LAUNCHER_SOURCE, env: { [WIN_CSC_ENV]: csc }, exec })
    const second = compileWinLauncherWithCsc({ source: WIN_LAUNCHER_SOURCE, env: { [WIN_CSC_ENV]: csc }, exec })
    expect(first).toEqual({ ok: true, bytes: FAKE_EXE })
    expect(second).toEqual({ ok: true, bytes: FAKE_EXE })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.file).toBe(csc)
    expect(calls[0]!.args).toEqual(['/nologo', '/target:exe', '/platform:anycpu', '/optimize+', '/out:launcher.exe', 'launcher.cs'])
    expect(calls[0]!.source).toBe(WIN_LAUNCHER_SOURCE)
  })

  it('compile failure carries csc output and is not memoized', () => {
    const csc = path.join(mkTmp(), 'csc.exe')
    fs.writeFileSync(csc, '')
    let n = 0
    const exec: WinBinsExec = () => {
      n += 1
      return { status: 1, stdout: 'launcher.cs(1,1): error CS1002: ; expected', stderr: '' }
    }
    const r = compileWinLauncherWithCsc({ source: 'class X {', env: { [WIN_CSC_ENV]: csc }, exec })
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.cscMissing).toBe(false)
    expect(r.ok === false && r.reason).toContain('CS1002')
    compileWinLauncherWithCsc({ source: 'class X {', env: { [WIN_CSC_ENV]: csc }, exec })
    expect(n).toBe(2)
  })

  it('smoke test passes only on exit 0', () => {
    const args: (readonly string[])[] = []
    const ok: WinBinsExec = (_f, a) => (args.push(a), { status: 0, stdout: 'swarmboard 0.3.0\n', stderr: '' })
    expect(smokeTestWinLauncher('C:\\b\\swarmboard.exe', { env: {}, exec: ok, timeoutMs: 5000 })).toEqual({ ok: true })
    expect(args).toEqual([['--version']])
    const blocked: WinBinsExec = () => ({ status: 1, stdout: '', stderr: 'This program is blocked by group policy.\r\nmore' })
    expect(smokeTestWinLauncher('C:\\b\\swarmboard.exe', { env: {}, exec: blocked, timeoutMs: 5000 })).toEqual({ ok: false, detail: 'This program is blocked by group policy.' })
    const timeout: WinBinsExec = () => ({ status: null, stdout: '', stderr: '', error: new Error('spawnSync C:\\b\\swarmboard.exe ETIMEDOUT') })
    expect(smokeTestWinLauncher('C:\\b\\swarmboard.exe', { env: {}, exec: timeout, timeoutMs: 5000 }).ok).toBe(false)
  })
})

describe('installWinBins / uninstallWinBins on darwin and linux: no-op (POSIX behavior unchanged)', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    it(`${platform}: install writes nothing, uninstall removes nothing`, () => {
      const fx = fixture()
      const compile = fakeCompile()
      const smoke = fakeSmoke()
      const r = install(fx, { platform, compile, smokeTest: smoke })
      expect(r).toEqual({ skipped: true, dryRun: false, mode: 'script', fallbackReason: null, bins: [], written: [], removed: [], pendingDelete: [], warnings: [] })
      expect(fs.existsSync(fx.binDir)).toBe(false)
      expect(compile.calls).toBe(0)
      expect(smoke.probed).toEqual([])

      fs.mkdirSync(fx.binDir)
      for (const f of ['swarmboard', 'swarmboard.cmd', 'swarmboard.exe', 'swarmboard.shim', 'swarmboard.exe.old-1']) {
        fs.writeFileSync(path.join(fx.binDir, f), buildWinShShim('/x/swarmboard.mjs'))
      }
      const u = uninstallWinBins({ binDir: fx.binDir, names: NAMES, platform })
      expect(u).toEqual({ skipped: true, dryRun: false, removed: [], pendingDelete: [], deferred: false, warnings: [] })
      expect(ls(fx.binDir)).toEqual(['swarmboard', 'swarmboard.cmd', 'swarmboard.exe', 'swarmboard.exe.old-1', 'swarmboard.shim'])
    })
  }
})

describe('installWinBins (win32 semantics, injected compile and smoke test)', () => {
  it('native: exe + sidecar + cmd per name, no sh; re-run is unchanged without recompiling', () => {
    const fx = fixture()
    const compile = fakeCompile()
    const smoke = fakeSmoke()
    const r = install(fx, { compile, smokeTest: smoke })
    expect(r.mode).toBe('native')
    expect(r.fallbackReason).toBe(null)
    expect(r.warnings).toEqual([])
    expect(r.bins.map((b) => b.status)).toEqual(['linked', 'linked', 'linked'])
    expect(r.bins.map((b) => b.linkPath)).toEqual(NAMES.map((n) => path.join(fx.binDir, `${n}.exe`)))
    expect(ls(fx.binDir)).toEqual(NAMES.flatMap((n) => [`${n}.cmd`, `${n}.exe`, `${n}.shim`]).sort())
    for (const n of NAMES) {
      const target = path.join(fx.pkg, 'dist', 'bin', `${n}.mjs`)
      expect(fs.readFileSync(path.join(fx.binDir, `${n}.exe`))).toEqual(FAKE_EXE)
      expect(fs.readFileSync(path.join(fx.binDir, `${n}.shim`), 'utf8')).toBe(`${target}\nC:\\Program Files\\nodejs\\node.exe\n`)
      expect(fs.readFileSync(path.join(fx.binDir, `${n}.cmd`), 'utf8')).toBe(buildWinCmdShim(target, { binDir: fx.binDir }))
    }
    expect(compile.calls).toBe(1)
    expect(smoke.probed).toEqual(NAMES.map((n) => path.join(fx.binDir, `${n}.exe`)))

    const compile2 = fakeCompile()
    const smoke2 = fakeSmoke()
    const r2 = install(fx, { compile: compile2, smokeTest: smoke2 })
    expect(r2.bins.map((b) => b.status)).toEqual(['unchanged', 'unchanged', 'unchanged'])
    expect(r2.written).toEqual([])
    expect(compile2.calls).toBe(0)
    // one probe still runs on an unchanged re-run (catches an exe blocked since the last setup)
    expect(smoke2.probed).toEqual([path.join(fx.binDir, 'swarmboard.exe')])
  })

  it('an outdated exe is rebuilt and only the changed sidecar is rewritten', () => {
    const fx = fixture()
    install(fx)
    fs.writeFileSync(path.join(fx.binDir, 'swarmboard-mcp.exe'), OLD_EXE)
    const compile = fakeCompile()
    const r = install(fx, { compile, nodePath: 'D:\\node\\node.exe' })
    expect(compile.calls).toBe(1)
    expect(r.bins.map((b) => b.status)).toEqual(['updated', 'updated', 'updated'])
    expect(fs.readFileSync(path.join(fx.binDir, 'swarmboard-mcp.exe'))).toEqual(FAKE_EXE)
    expect(r.written.filter((p) => p.endsWith('.exe'))).toEqual([path.join(fx.binDir, 'swarmboard-mcp.exe')])
    expect(fs.readFileSync(path.join(fx.binDir, 'swarmboard.shim'), 'utf8').split('\n')[1]).toBe('D:\\node\\node.exe')
  })

  it.each([
    ['csc missing', { ok: false, reason: 'csc.exe (.NET Framework 4) not found', cscMissing: true } as const, 'csc-missing', /native launcher unavailable: csc\.exe/],
    ['compile error', { ok: false, reason: 'csc exited 1: error CS1002', cscMissing: false } as const, 'compile-failed', /native launcher build failed \(csc exited 1: error CS1002\)/],
  ])('%s: falls back to sh + cmd with a warning', (_label, result, reason, warning) => {
    const fx = fixture()
    const smoke = fakeSmoke()
    const r = install(fx, { compile: fakeCompile(result), smokeTest: smoke })
    expect(r.mode).toBe('script')
    expect(r.fallbackReason).toBe(reason)
    expect(r.warnings).toHaveLength(1)
    expect(r.warnings[0]).toMatch(warning)
    expect(smoke.probed).toEqual([])
    expect(ls(fx.binDir)).toEqual(NAMES.flatMap((n) => [n, `${n}.cmd`]).sort())
    expect(r.bins.map((b) => b.status)).toEqual(['linked', 'linked', 'linked'])
    expect(r.bins.map((b) => b.linkPath)).toEqual(NAMES.map((n) => path.join(fx.binDir, `${n}.cmd`)))
    for (const n of NAMES) {
      expect(fs.readFileSync(path.join(fx.binDir, n), 'utf8')).toBe(buildWinShShim(path.join(fx.pkg, 'dist', 'bin', `${n}.mjs`)))
    }
  })

  it('the default compile with SWARMBOARD_CSC pointing at a missing file falls back as csc-missing', () => {
    const fx = fixture()
    const r = installWinBins({ binDir: fx.binDir, packageRoot: fx.pkg, names: NAMES, platform: 'win32', env: { [WIN_CSC_ENV]: path.join(fx.root, 'no-csc.exe') }, smokeTest: fakeSmoke() })
    expect(r.mode).toBe('script')
    expect(r.fallbackReason).toBe('csc-missing')
    expectNoExeShClash(fx.binDir)
  })

  it('smoke-test failure removes every exe and sidecar and installs sh + cmd', () => {
    const fx = fixture()
    const smoke = fakeSmoke((exe) => !exe.endsWith('swarmboard-mcp.exe'))
    const r = install(fx, { smokeTest: smoke })
    expect(r.mode).toBe('script')
    expect(r.fallbackReason).toBe('smoke-test-failed')
    expect(r.warnings).toEqual(['native launcher failed its smoke test (swarmboard-mcp.exe --version: blocked by policy); using .cmd + sh shims'])
    expect(ls(fx.binDir)).toEqual(NAMES.flatMap((n) => [n, `${n}.cmd`]).sort())
    expect(r.bins.map((b) => b.status)).toEqual(['linked', 'linked', 'linked'])
  })

  it('opt-out env forces script mode without compiling', () => {
    const fx = fixture()
    for (const value of ['1', 'true', 'YES']) {
      const compile = fakeCompile()
      const r = install(fx, { env: { [WIN_NO_NATIVE_LAUNCHER_ENV]: value }, compile })
      expect(r.mode).toBe('script')
      expect(r.fallbackReason).toBe('opt-out')
      expect(r.warnings).toEqual([])
      expect(compile.calls).toBe(0)
    }
    expect(install(fx, { env: { [WIN_NO_NATIVE_LAUNCHER_ENV]: '0' } }).mode).toBe('native')
  })

  it('switching native -> script -> native never leaves the sh shim next to the exe', () => {
    const fx = fixture()
    expect(install(fx).mode).toBe('native')
    expectNoExeShClash(fx.binDir)
    const toScript = install(fx, { env: { [WIN_NO_NATIVE_LAUNCHER_ENV]: '1' } })
    expect(toScript.mode).toBe('script')
    expect(toScript.bins.map((b) => b.status)).toEqual(['updated', 'updated', 'updated'])
    expect(ls(fx.binDir)).toEqual(NAMES.flatMap((n) => [n, `${n}.cmd`]).sort())
    const back = install(fx)
    expect(back.mode).toBe('native')
    expect(back.bins.map((b) => b.status)).toEqual(['updated', 'updated', 'updated'])
    expect(ls(fx.binDir)).toEqual(NAMES.flatMap((n) => [`${n}.cmd`, `${n}.exe`, `${n}.shim`]).sort())
    expectNoExeShClash(fx.binDir)
  })

  it('upgrades a legacy 2-line .cmd install in place', () => {
    const fx = fixture()
    fs.mkdirSync(fx.binDir)
    for (const n of NAMES) {
      fs.writeFileSync(path.join(fx.binDir, `${n}.cmd`), `@echo off\r\nnode "${path.join(fx.pkg, 'dist', 'bin', `${n}.mjs`)}" %*\r\n`)
    }
    const r = install(fx)
    expect(r.bins.map((b) => b.status)).toEqual(['updated', 'updated', 'updated'])
    expect(fs.readFileSync(path.join(fx.binDir, 'swarmboard.cmd'), 'utf8')).toContain('(goto) 2>nul & node ')
  })

  it('a foreign extensionless file is kept in native mode (warning) and backed up before script mode replaces it', () => {
    const fx = fixture()
    fs.mkdirSync(fx.binDir)
    fs.writeFileSync(path.join(fx.binDir, 'swarmboard'), '#!/bin/sh\necho mine\n')
    const native = install(fx)
    expect(native.warnings).toEqual([`${path.join(fx.binDir, 'swarmboard')} is not a swarmboard shim; left in place (Git Bash may run it instead of swarmboard.exe)`])
    expect(fs.readFileSync(path.join(fx.binDir, 'swarmboard'), 'utf8')).toBe('#!/bin/sh\necho mine\n')
    const script = install(fx, { env: { [WIN_NO_NATIVE_LAUNCHER_ENV]: '1' } })
    expect(script.warnings[0]).toContain('was not a swarmboard shim; replaced')
    expect(fs.readFileSync(path.join(fx.binDir, 'swarmboard.bak.swarmboard'), 'utf8')).toBe('#!/bin/sh\necho mine\n')
    expect(fs.readFileSync(path.join(fx.binDir, 'swarmboard'), 'utf8')).toContain(WIN_SH_SHIM_MARKER)
  })

  it('dry run reports the plan and writes nothing', () => {
    const fx = fixture()
    const compile = fakeCompile()
    const smoke = fakeSmoke()
    const r = install(fx, { dryRun: true, compile, smokeTest: smoke })
    expect(r.dryRun).toBe(true)
    expect(r.mode).toBe('native')
    expect(r.bins.map((b) => b.status)).toEqual(['linked', 'linked', 'linked'])
    expect(r.written).toHaveLength(9)
    expect(fs.existsSync(fx.binDir)).toBe(false)
    expect(compile.calls).toBe(0)
    expect(smoke.probed).toEqual([])
    const scriptDry = install(fx, { dryRun: true, env: { [WIN_NO_NATIVE_LAUNCHER_ENV]: '1' } })
    expect(scriptDry.mode).toBe('script')
    expect(scriptDry.written).toHaveLength(6)
    expect(fs.existsSync(fx.binDir)).toBe(false)
  })

  it('sweeps renamed-aside leftovers of managed names only', () => {
    const fx = fixture()
    fs.mkdirSync(fx.binDir)
    for (const f of ['swarmboard.exe.old-123', 'swarmboard-mcp.exe.old-9-2', 'other.exe.old-1', 'swarmboard.exe.old-x']) {
      fs.writeFileSync(path.join(fx.binDir, f), 'x')
    }
    const r = install(fx)
    expect(r.removed.map((p) => path.basename(p)).sort()).toEqual(['swarmboard-mcp.exe.old-9-2', 'swarmboard.exe.old-123'])
    expect(ls(fx.binDir)).toContain('other.exe.old-1')
    expect(ls(fx.binDir)).toContain('swarmboard.exe.old-x')
    expect(r.pendingDelete).toEqual([])
  })

  it('throws when a built .mjs is missing', () => {
    const fx = fixture()
    fs.rmSync(path.join(fx.pkg, 'dist', 'bin', 'swarmboard-daemon.mjs'))
    expect(() => install(fx)).toThrow(/missing built binary .*swarmboard-daemon\.mjs/)
    expect(fs.existsSync(fx.binDir)).toBe(false)
  })
})

describe('uninstallWinBins (win32 semantics)', () => {
  it('removes exe, sidecar, cmd, own sh shim and old leftovers; keeps foreign files', () => {
    const fx = fixture()
    install(fx)
    fs.writeFileSync(path.join(fx.binDir, 'swarmboard.exe.old-77'), 'x')
    fs.writeFileSync(path.join(fx.binDir, 'unrelated.cmd'), 'x')
    const r = uninstallWinBins({ binDir: fx.binDir, names: NAMES, platform: 'win32', deferDelete: () => true })
    expect(r.skipped).toBe(false)
    expect(r.removed.every((e) => e.status === 'removed')).toBe(true)
    expect(r.removed.map((e) => path.basename(e.path)).sort()).toEqual(['swarmboard.exe.old-77', ...NAMES.flatMap((n) => [`${n}.cmd`, `${n}.exe`, `${n}.shim`])].sort())
    expect(r.pendingDelete).toEqual([])
    expect(r.deferred).toBe(false)
    expect(ls(fx.binDir)).toEqual(['unrelated.cmd'])

    install(fx, { env: { [WIN_NO_NATIVE_LAUNCHER_ENV]: '1' } })
    fs.writeFileSync(path.join(fx.binDir, 'swarmboard'), '#!/bin/sh\necho mine\n')
    const r2 = uninstallWinBins({ binDir: fx.binDir, names: NAMES, platform: 'win32' })
    expect(r2.warnings).toEqual([`${path.join(fx.binDir, 'swarmboard')} is not a swarmboard shim; left in place`])
    expect(ls(fx.binDir)).toEqual(['swarmboard', 'unrelated.cmd'])
  })

  it('recognizes an unmarked sh shim of the same shape', () => {
    const fx = fixture()
    fs.mkdirSync(fx.binDir)
    fs.writeFileSync(path.join(fx.binDir, 'swarmboard'), `#!/bin/sh\nexec node 'C:/x/dist/bin/swarmboard.mjs' "$@"\n`)
    uninstallWinBins({ binDir: fx.binDir, names: NAMES, platform: 'win32' })
    expect(ls(fx.binDir)).toEqual([])
  })

  it('dry run lists what it would remove and keeps everything', () => {
    const fx = fixture()
    install(fx)
    const before = ls(fx.binDir)
    const r = uninstallWinBins({ binDir: fx.binDir, names: NAMES, platform: 'win32', dryRun: true, deferDelete: () => { throw new Error('must not defer in a dry run') } })
    expect(r.removed).toHaveLength(9)
    expect(r.removed.every((e) => e.status === 'would-remove')).toBe(true)
    expect(ls(fx.binDir)).toEqual(before)
  })

  it('missing bin dir is fine', () => {
    const r = uninstallWinBins({ binDir: path.join(mkTmp(), 'nope'), names: NAMES, platform: 'win32' })
    expect(r.removed).toEqual([])
    expect(r.warnings).toEqual([])
  })
})
