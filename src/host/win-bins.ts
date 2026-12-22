// Windows bin launchers for `swarmboard setup` / `uninstall` (win32 only; every entry point is a no-op elsewhere).
//
// Two layouts, never mixed for one name:
// - native: `<name>.exe` (generic launcher compiled from win-launcher-source.ts with the csc.exe that ships with
//   Windows) + `<name>.shim` sidecar (target .mjs and recorded node.exe). The exe forwards the raw command line, so
//   PowerShell callers get byte-exact argv (the .cmd shim cannot: SHIM-1).
// - script: extensionless LF `#!/bin/sh` shim for Git Bash and hook commands.
// Both layouts also get a hardened CRLF `<name>.cmd` (fallback, and for tools that look for `.cmd`). `.exe` wins
// PATHEXT resolution in cmd, PowerShell and Git Bash. The extensionless sh file and the `.exe` are never left side
// by side: MSYS treats `swarmboard` and `swarmboard.exe` as one name.
//
// Uses Node built-ins and src/host only; errors are plain `Error`s (callers map them to their own error type).
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { WIN_LAUNCHER_BUILD_ID, WIN_LAUNCHER_SOURCE } from './win-launcher-source.ts'

/** Set to a non-empty value other than `0`/`false`/`no` to skip the native launcher and install script shims. */
export const WIN_NO_NATIVE_LAUNCHER_ENV = 'SWARMBOARD_NO_NATIVE_LAUNCHER'
/** Overrides the csc.exe path (a missing file makes the native launcher unavailable, as on a machine without csc). */
export const WIN_CSC_ENV = 'SWARMBOARD_CSC'
/** Ownership marker on line 2 of the extensionless sh shim; uninstall only removes extensionless files carrying it. */
export const WIN_SH_SHIM_MARKER = '# swarmboard-managed-shim'

const SMOKE_TIMEOUT_MS = 5_000
const COMPILE_TIMEOUT_MS = 60_000
const DEFERRED_DELETE_WINDOW_MS = 60_000

export type WinBinMode = 'native' | 'script'
export type WinBinStatus = 'linked' | 'updated' | 'unchanged'
export type WinBinFallbackReason = 'opt-out' | 'csc-missing' | 'compile-failed' | 'smoke-test-failed'

export interface WinBinsExecOptions {
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
  readonly cwd?: string
}

export interface WinBinsExecResult {
  /** Exit status; `null` when the process could not start or was killed (timeout). */
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly error?: Error
}

/** Synchronous process runner used by the default compile and smoke-test steps (test seam). */
export type WinBinsExec = (file: string, args: readonly string[], options: WinBinsExecOptions) => WinBinsExecResult

export type CompileLauncherResult =
  | { readonly ok: true; readonly bytes: Buffer }
  | { readonly ok: false; readonly reason: string; readonly cscMissing: boolean }

export type CompileLauncher = (input: {
  readonly source: string
  readonly env: NodeJS.ProcessEnv
  readonly exec: WinBinsExec
}) => CompileLauncherResult

export type SmokeTestLauncher = (
  exePath: string,
  input: { readonly env: NodeJS.ProcessEnv; readonly exec: WinBinsExec; readonly timeoutMs: number },
) => { readonly ok: boolean; readonly detail?: string }

export interface InstallWinBinsOptions {
  readonly binDir: string
  /** App dir containing `dist/bin/<name>.mjs`. */
  readonly packageRoot: string
  readonly names: readonly string[]
  /** Default `process.platform`. Anything but win32 returns `{ skipped: true }` without touching the disk. */
  readonly platform?: NodeJS.Platform
  readonly dryRun?: boolean
  /** Default `process.env`: read for the opt-out and csc override, and passed to csc and the smoke test. */
  readonly env?: NodeJS.ProcessEnv
  /** node.exe recorded in the sidecar as the fallback when node is not on PATH. Default: realpath of `process.execPath`. */
  readonly nodePath?: string
  /** Default: compile WIN_LAUNCHER_SOURCE with csc.exe (memoized per process). */
  readonly compile?: CompileLauncher
  /** Default: `<exe> --version` must exit 0 within 5 s. */
  readonly smokeTest?: SmokeTestLauncher
  /** Default: `spawnSync` without a shell. */
  readonly exec?: WinBinsExec
}

export interface WinBinEntry {
  readonly name: string
  /** Absolute path of `dist/bin/<name>.mjs`. */
  readonly target: string
  /** Primary entry point: `<name>.exe` in native mode, `<name>.cmd` in script mode. */
  readonly linkPath: string
  /** Worst of the per-file outcomes: `linked` (nothing existed before), `updated`, `unchanged`. */
  readonly status: WinBinStatus
  /** Files that make up this bin after the run. */
  readonly files: readonly string[]
}

export interface InstallWinBinsResult {
  readonly skipped: boolean
  readonly dryRun: boolean
  /** `script` when skipped. */
  readonly mode: WinBinMode
  /** Why script mode was used although native was preferred; `null` in native mode or when skipped. */
  readonly fallbackReason: WinBinFallbackReason | null
  readonly bins: readonly WinBinEntry[]
  /** Files written (or that would be written in a dry run). */
  readonly written: readonly string[]
  /** Files removed (or that would be removed in a dry run), including swept `<name>.exe.old-*` leftovers. */
  readonly removed: readonly string[]
  /** Renamed-aside launchers still locked by a running process; the next install/uninstall sweeps them. */
  readonly pendingDelete: readonly string[]
  readonly warnings: readonly string[]
}

export interface UninstallWinBinsOptions {
  readonly binDir: string
  readonly names: readonly string[]
  readonly platform?: NodeJS.Platform
  readonly dryRun?: boolean
  /**
   * Called with renamed-aside launchers that are still running (e.g. the `swarmboard.exe` running this uninstall).
   * Returns true when a deletion was scheduled. Default on a win32 host: a detached node process that retries the
   * deletes for 60 s, so the bin dir is clean shortly after the launcher exits.
   */
  readonly deferDelete?: (paths: readonly string[]) => boolean
}

export interface UninstallWinBinEntry {
  readonly path: string
  readonly status: 'removed' | 'would-remove'
}

export interface UninstallWinBinsResult {
  readonly skipped: boolean
  readonly dryRun: boolean
  readonly removed: readonly UninstallWinBinEntry[]
  /** Renamed-aside launchers that could not be deleted yet (still running). */
  readonly pendingDelete: readonly string[]
  /** True when `deferDelete` scheduled the pending deletes. */
  readonly deferred: boolean
  readonly warnings: readonly string[]
}

// ---------------------------------------------------------------------------------------------------------------
// Pure content builders (install.ps1 mirrors these bytes)
// ---------------------------------------------------------------------------------------------------------------

function isAscii(s: string): boolean {
  return /^[\x00-\x7f]*$/.test(s)
}

function cmdPercent(s: string): string {
  return s.replace(/%/g, '%%')
}

/**
 * `<name>.cmd` content (CRLF; write as UTF-8 without BOM). `target` is the absolute .mjs path.
 *
 * - `(goto) 2>nul &` ends the batch context before node runs, so `swarmboard uninstall` deleting this very file
 *   does not end in "The batch file cannot be found." / exit 1 (IS-4); node's exit code is still returned.
 * - `%` in paths is doubled (SHIM-4).
 * - ASCII target: one absolute line, the same bytes for every console code page.
 * - Non-ASCII target (IS-3/SHIM-4: cmd decodes batch lines in the console code page, not UTF-8):
 *   1. if `binDir` is given and the target is reachable by an ASCII path relative to it (the default
 *      `~/.local/bin` -> `~/.local/share/swarmboard/app` layout), try `%~dp0<relative>`. cmd keeps `%~dp0` as
 *      UTF-16 internally, so this works under every code page and without a console;
 *   2. otherwise (and when `%~dp0` is wrong, which cmd does for a quoted bare name found through PATH) switch the
 *      console to 65001 before the line holding the UTF-8 path is read, and restore the caller's code page on that
 *      same line, before node starts. `setlocal` keeps `SB_CP` out of the caller's environment.
 * Known limits: a `!` in the install path when the caller enabled delayed expansion, and step 2 needs a console.
 */
export function buildWinCmdShim(target: string, options: { readonly binDir?: string } = {}): string {
  if (isAscii(target)) return `@echo off\r\n(goto) 2>nul & node "${cmdPercent(target)}" %*\r\n`
  const lines = ['@echo off', 'setlocal']
  if (options.binDir !== undefined) {
    const rel = path.win32.relative(options.binDir, target)
    if (rel && !path.win32.isAbsolute(rel) && isAscii(rel)) {
      const relTarget = `%~dp0${cmdPercent(rel)}`
      lines.push(`if exist "${relTarget}" (goto) 2>nul & node "${relTarget}" %*`)
    }
  }
  lines.push(
    `for /f "tokens=2 delims=:." %%c in ('chcp') do set "SB_CP=%%c"`,
    'chcp 65001 >nul',
    `(goto) 2>nul & chcp %SB_CP% >nul & node "${cmdPercent(target)}" %*`,
  )
  return `${lines.join('\r\n')}\r\n`
}

/**
 * Extensionless `<name>` POSIX sh shim for Git Bash / MSYS (LF, UTF-8 without BOM). The path is forward-slashed and
 * single-quoted, so `$`, backticks, `%`, `!` and spaces in Windows directory names are literal.
 */
export function buildWinShShim(target: string): string {
  const quoted = target.replace(/\\/g, '/').replace(/'/g, `'\\''`)
  return `#!/bin/sh\n${WIN_SH_SHIM_MARKER}\nexec node '${quoted}' "$@"\n`
}

/** `<name>.shim` sidecar read by the native launcher (UTF-8 without BOM): line 1 target .mjs, line 2 node.exe. */
export function buildWinShimSidecar(target: string, nodePath: string): string {
  return `${target}\n${nodePath}\n`
}

function normalizeWinDir(entry: string): string | null {
  const unquoted = entry.replace(/"/g, '').trim()
  if (!unquoted) return null
  try {
    return path.win32.resolve(unquoted).replace(/[\\/]+$/, '').toLowerCase()
  } catch {
    return null
  }
}

/**
 * Whether `dir` is an entry of a Windows PATH string, with Windows semantics on any host: `;`-separated,
 * case-insensitive, quotes ignored, trailing separators and `/` vs `\` tolerated. `%VAR%` entries are not expanded
 * (Windows does not expand them at lookup time either). Fixes SHIM-10.
 */
export function isDirOnPathWin(dir: string, pathEnv: string | undefined): boolean {
  if (!pathEnv) return false
  const target = normalizeWinDir(dir)
  if (!target) return false
  for (const part of pathEnv.split(';')) {
    if (normalizeWinDir(part) === target) return true
  }
  return false
}

// ---------------------------------------------------------------------------------------------------------------
// Compile, smoke test, process helpers
// ---------------------------------------------------------------------------------------------------------------

export const defaultWinBinsExec: WinBinsExec = (file, args, options) => {
  const r = spawnSync(file, [...args], {
    env: options.env,
    timeout: options.timeoutMs,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return {
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    ...(r.error ? { error: r.error } : {}),
  }
}

function envValue(env: NodeJS.ProcessEnv, ...names: string[]): string | undefined {
  for (const name of names) {
    const v = env[name]?.trim()
    if (v) return v
  }
  return undefined
}

function isOptOut(env: NodeJS.ProcessEnv): boolean {
  const v = env[WIN_NO_NATIVE_LAUNCHER_ENV]?.trim().toLowerCase()
  return v !== undefined && v !== '' && v !== '0' && v !== 'false' && v !== 'no'
}

/**
 * csc.exe of .NET Framework 4 (present on stock Windows 10/11): `SWARMBOARD_CSC` if set (only if it exists),
 * else `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`, then the ARM64 and 32-bit framework dirs.
 */
export function findCsc(env: NodeJS.ProcessEnv, exists: (p: string) => boolean = fs.existsSync): string | null {
  const override = envValue(env, WIN_CSC_ENV)
  if (override) return exists(override) ? override : null
  const windir = envValue(env, 'WINDIR', 'windir', 'SystemRoot', 'SYSTEMROOT')
  if (!windir) return null
  for (const fw of ['Framework64', 'FrameworkArm64', 'Framework']) {
    const candidate = path.win32.join(windir, 'Microsoft.NET', fw, 'v4.0.30319', 'csc.exe')
    if (exists(candidate)) return candidate
  }
  return null
}

const compiledLaunchers = new Map<string, Buffer>()

/** Default {@link CompileLauncher}: csc in a temp dir (relative names, so spaces/unicode in TEMP are fine). */
export const compileWinLauncherWithCsc: CompileLauncher = ({ source, env, exec }) => {
  const csc = findCsc(env)
  if (!csc) return { ok: false, cscMissing: true, reason: 'csc.exe (.NET Framework 4) not found' }
  const key = `${csc}\0${createHash('sha256').update(source).digest('hex')}`
  const memo = compiledLaunchers.get(key)
  if (memo) return { ok: true, bytes: memo }
  let dir: string
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmboard-launcher-'))
  } catch (err) {
    return { ok: false, cscMissing: false, reason: `cannot create a temp dir: ${(err as Error).message}` }
  }
  try {
    fs.writeFileSync(path.join(dir, 'launcher.cs'), source, 'utf8')
    const r = exec(csc, ['/nologo', '/target:exe', '/platform:anycpu', '/optimize+', '/out:launcher.exe', 'launcher.cs'], {
      env,
      timeoutMs: COMPILE_TIMEOUT_MS,
      cwd: dir,
    })
    const out = path.join(dir, 'launcher.exe')
    if (r.status !== 0 || !fs.existsSync(out)) {
      const detail = (r.error?.message ?? `${r.stdout}\n${r.stderr}`).trim().split(/\r?\n/).slice(0, 3).join(' | ')
      return { ok: false, cscMissing: false, reason: `csc exited ${r.status ?? 'abnormally'}${detail ? `: ${detail}` : ''}` }
    }
    const bytes = fs.readFileSync(out)
    compiledLaunchers.set(key, bytes)
    return { ok: true, bytes }
  } catch (err) {
    return { ok: false, cscMissing: false, reason: (err as Error).message }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/** Default {@link SmokeTestLauncher}: `<exe> --version` exits 0 within the timeout. */
export const smokeTestWinLauncher: SmokeTestLauncher = (exePath, { env, exec, timeoutMs }) => {
  const r = exec(exePath, ['--version'], { env, timeoutMs })
  if (r.status === 0 && !r.error) return { ok: true }
  const detail = (r.error?.message ?? (r.stderr.trim() || `exit ${r.status ?? 'abnormal'}`)).split(/\r?\n/)[0] ?? ''
  return { ok: false, detail }
}

/** Whether `bytes` is a launcher built from the current WIN_LAUNCHER_SOURCE (its build id is embedded as UTF-16LE). */
export function isCurrentWinLauncher(bytes: Buffer): boolean {
  return bytes.includes(Buffer.from(WIN_LAUNCHER_BUILD_ID, 'utf16le'))
}

// ---------------------------------------------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------------------------------------------

function isLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function readIfExists(p: string): Buffer | null {
  try {
    return fs.readFileSync(p)
  } catch {
    return null
  }
}

function isRegularFile(p: string): boolean {
  try {
    return fs.lstatSync(p).isFile()
  } catch {
    return false
  }
}

function pathExists(p: string): boolean {
  try {
    fs.lstatSync(p)
    return true
  } catch {
    return false
  }
}

/** rename with short retries: a launcher reading the sidecar holds it open for a moment. */
function renameWithRetry(from: string, to: string, attempts: number): void {
  for (let i = 1; ; i += 1) {
    try {
      fs.renameSync(from, to)
      return
    } catch (err) {
      if (i >= attempts || !isLockError(err)) throw err
      sleepMs(25 * i)
    }
  }
}

function tmpPathFor(p: string): string {
  return `${p}.tmp.swarmboard.${process.pid}.${randomBytes(4).toString('hex')}`
}

/** Atomic replace (tmp + rename). Throws on a persistent lock; the tmp file is always cleaned up. */
function atomicReplace(p: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = tmpPathFor(p)
  try {
    fs.writeFileSync(tmp, data)
    renameWithRetry(tmp, p, 8)
  } catch (err) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      // ignore
    }
    throw err
  }
}

const OLD_SUFFIX = '.old-'

/** Rename a locked (running) launcher to `<name>.exe.old-<pid>[-n]` in the same directory; returns the new path. */
function renameAside(p: string): string {
  for (let n = 0; ; n += 1) {
    const aside = `${p}${OLD_SUFFIX}${process.pid}${n === 0 ? '' : `-${n}`}`
    if (pathExists(aside)) continue
    fs.renameSync(p, aside)
    return aside
  }
}

function tryUnlink(p: string): boolean {
  try {
    fs.unlinkSync(p)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

interface FileOps {
  readonly written: string[]
  readonly removed: string[]
  readonly pending: Set<string>
  readonly warnings: string[]
}

/** unlink with short retries: a launcher reading its sidecar or an AV scan holds a file for a moment. */
function unlinkWithRetry(p: string, attempts: number): void {
  for (let i = 1; ; i += 1) {
    try {
      fs.unlinkSync(p)
      return
    } catch (err) {
      if (i >= attempts || !isLockError(err)) throw err
      sleepMs(25 * i)
    }
  }
}

/**
 * Remove a file. A running exe (Windows refuses to delete a mapped image, but allows renaming it) is renamed aside
 * and deleted later. Returns false, with a warning, when the file is held so that it cannot even be renamed.
 */
function removeFile(p: string, ops: FileOps): boolean {
  try {
    unlinkWithRetry(p, 3)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true
    if (!isLockError(err)) throw err
    let aside: string
    try {
      aside = renameAside(p)
    } catch (renameErr) {
      if (!isLockError(renameErr)) throw renameErr
      ops.warnings.push(`could not remove ${p} (in use); delete it once the process using it exits`)
      return false
    }
    if (!tryUnlink(aside)) ops.pending.add(aside)
  }
  ops.removed.push(p)
  return true
}

/**
 * Replace an exe that may be running: write next to it, rename the running one aside, then move the new one in.
 * Returns false, with a warning, when the old exe cannot be moved; it keeps working (same sidecar format).
 */
function replaceExe(p: string, bytes: Buffer, ops: FileOps): boolean {
  const tmp = tmpPathFor(p)
  fs.writeFileSync(tmp, bytes)
  try {
    renameWithRetry(tmp, p, 3)
  } catch (err) {
    if (!isLockError(err) || !pathExists(p)) {
      tryUnlink(tmp)
      throw err
    }
    let aside: string
    try {
      aside = renameAside(p)
    } catch (renameErr) {
      tryUnlink(tmp)
      if (!isLockError(renameErr)) throw renameErr
      ops.warnings.push(`could not replace ${p} (in use); the previous launcher stays until the next setup`)
      return false
    }
    try {
      fs.renameSync(tmp, p)
    } catch (moveErr) {
      // Put the old launcher back so the name keeps working.
      try {
        fs.renameSync(aside, p)
      } catch {
        ops.pending.add(aside)
      }
      tryUnlink(tmp)
      throw moveErr
    }
    if (!tryUnlink(aside)) ops.pending.add(aside)
  }
  ops.written.push(p)
  return true
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Delete leftover `<name>.exe.old-*` files from earlier runs; ones still running stay in `ops.pending`. */
function sweepRenamedAside(binDir: string, names: readonly string[], ops: FileOps): void {
  let entries: string[]
  try {
    entries = fs.readdirSync(binDir)
  } catch {
    return
  }
  const pattern = new RegExp(`^(?:${names.map(escapeRegExp).join('|')})\\.exe\\.old-\\d+(?:-\\d+)?$`, 'i')
  for (const entry of entries) {
    if (!pattern.test(entry)) continue
    const p = path.join(binDir, entry)
    if (tryUnlink(p)) ops.removed.push(p)
    else ops.pending.add(p)
  }
}

/** True for an extensionless file this module wrote (marker), or the unmarked shape of the same shim. */
function isOwnShShim(p: string): boolean {
  if (!isRegularFile(p)) return false
  let head: string
  try {
    const fd = fs.openSync(p, 'r')
    try {
      const buf = Buffer.alloc(4096)
      head = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return false
  }
  return head.includes(WIN_SH_SHIM_MARKER) || /^#!\/bin\/sh\n(?:#[^\n]*\n)*exec node '[^\n]*\.mjs' "\$@"\n?$/.test(head)
}

// ---------------------------------------------------------------------------------------------------------------
// Install / uninstall
// ---------------------------------------------------------------------------------------------------------------

interface NameState {
  readonly name: string
  readonly target: string
  readonly exe: string
  readonly sidecar: string
  readonly sh: string
  readonly cmd: string
  /** Any of the four files existed before this run (status `updated` rather than `linked`). */
  readonly existedBefore: boolean
  changed: boolean
}

function defaultNodePath(): string {
  try {
    return fs.realpathSync(process.execPath)
  } catch {
    return process.execPath
  }
}

/**
 * Installs the Windows launchers for `names` into `binDir`. Native mode (exe + sidecar + cmd) is preferred; it falls
 * back to script mode (sh + cmd) when opted out, when csc.exe is missing or fails, or when any `<name>.exe --version`
 * smoke test fails (AppLocker/WDAC/AV). Re-runs compare bytes and only rewrite what changed; an existing exe carrying
 * the current build id is kept without recompiling. A running exe that must change is renamed aside.
 * Throws a plain `Error` when a target .mjs is missing.
 */
export function installWinBins(options: InstallWinBinsOptions): InstallWinBinsResult {
  const platform = options.platform ?? process.platform
  const dryRun = options.dryRun === true
  if (platform !== 'win32') {
    return { skipped: true, dryRun, mode: 'script', fallbackReason: null, bins: [], written: [], removed: [], pendingDelete: [], warnings: [] }
  }
  const env = options.env ?? process.env
  const exec = options.exec ?? defaultWinBinsExec
  const nodePath = options.nodePath ?? defaultNodePath()
  const binDir = path.resolve(options.binDir)
  const packageRoot = path.resolve(options.packageRoot)
  const warnings: string[] = []
  const ops: FileOps = { written: [], removed: [], pending: new Set(), warnings }

  const states: NameState[] = options.names.map((name) => {
    const target = path.join(packageRoot, 'dist', 'bin', `${name}.mjs`)
    if (!fs.existsSync(target)) throw new Error(`missing built binary ${target} — run "pnpm build" first`)
    const files = {
      exe: path.join(binDir, `${name}.exe`),
      sidecar: path.join(binDir, `${name}.shim`),
      sh: path.join(binDir, name),
      cmd: path.join(binDir, `${name}.cmd`),
    }
    return { name, target, ...files, existedBefore: Object.values(files).some(pathExists), changed: false }
  })

  if (!dryRun) {
    fs.mkdirSync(binDir, { recursive: true })
    sweepRenamedAside(binDir, options.names, ops)
  }

  /** Write `data` to `p` unless `same(current)`; marks `st` changed when it writes. */
  const ensure = (st: NameState, p: string, data: string | Buffer, same: (current: Buffer) => boolean): void => {
    const current = readIfExists(p)
    if (current !== null && same(current)) return
    if (dryRun) {
      st.changed = true
      ops.written.push(p)
      return
    }
    if (Buffer.isBuffer(data)) {
      if (replaceExe(p, data, ops)) st.changed = true
    } else {
      atomicReplace(p, data)
      ops.written.push(p)
      st.changed = true
    }
  }
  const ensureText = (st: NameState, p: string, text: string): void =>
    ensure(st, p, text, (current) => current.equals(Buffer.from(text, 'utf8')))
  const ensureAbsent = (st: NameState, p: string): void => {
    if (!pathExists(p)) return
    if (dryRun) {
      st.changed = true
      ops.removed.push(p)
    } else if (removeFile(p, ops)) {
      st.changed = true
    }
  }

  // ---- native attempt
  let mode: WinBinMode = 'script'
  let fallbackReason: WinBinFallbackReason | null = null
  if (isOptOut(env)) {
    fallbackReason = 'opt-out'
  } else if (dryRun) {
    const outdated = states.some((st) => {
      const bytes = readIfExists(st.exe)
      return bytes === null || !isCurrentWinLauncher(bytes)
    })
    if (outdated && options.compile === undefined && findCsc(env) === null) {
      fallbackReason = 'csc-missing'
      warnings.push(`native launcher unavailable: csc.exe (.NET Framework 4) not found; using .cmd + sh shims`)
    } else {
      mode = 'native'
    }
  } else {
    const outdated = states.filter((st) => {
      const bytes = readIfExists(st.exe)
      return bytes === null || !isCurrentWinLauncher(bytes)
    })
    let bytes: Buffer | null = null
    if (outdated.length > 0) {
      const compiled = (options.compile ?? compileWinLauncherWithCsc)({ source: WIN_LAUNCHER_SOURCE, env, exec })
      if (compiled.ok) bytes = compiled.bytes
      else {
        fallbackReason = compiled.cscMissing ? 'csc-missing' : 'compile-failed'
        warnings.push(
          compiled.cscMissing
            ? `native launcher unavailable: ${compiled.reason}; using .cmd + sh shims`
            : `native launcher build failed (${compiled.reason}); using .cmd + sh shims`,
        )
      }
    }
    if (fallbackReason === null) {
      const touched = new Set<NameState>()
      for (const st of states) {
        const before = st.changed
        ensureText(st, st.sidecar, buildWinShimSidecar(st.target, nodePath))
        // bytes is null only when every exe already carries the current build id.
        if (bytes !== null) ensure(st, st.exe, bytes, isCurrentWinLauncher)
        if (st.changed !== before) touched.add(st)
      }
      // Every launcher written in this run is smoke-tested; on an unchanged re-run one probe still catches an exe that
      // has since been blocked (the exes are byte-identical, so one result stands for all).
      const smoke = options.smokeTest ?? smokeTestWinLauncher
      const probes = touched.size > 0 ? states.filter((st) => touched.has(st)) : states.slice(0, 1)
      for (const st of probes) {
        const r = smoke(st.exe, { env, exec, timeoutMs: SMOKE_TIMEOUT_MS })
        if (!r.ok) {
          fallbackReason = 'smoke-test-failed'
          warnings.push(`native launcher failed its smoke test (${st.name}.exe --version: ${r.detail ?? 'failed'}); using .cmd + sh shims`)
          break
        }
      }
      // On failure the script branch below removes every exe and sidecar again.
      if (fallbackReason === null) mode = 'native'
    }
  }

  // ---- layout-specific files
  for (const st of states) {
    if (mode === 'native') {
      if (dryRun) {
        ensureText(st, st.sidecar, buildWinShimSidecar(st.target, nodePath))
        const current = readIfExists(st.exe)
        if (current === null || !isCurrentWinLauncher(current)) {
          st.changed = true
          ops.written.push(st.exe)
        }
      }
      if (isOwnShShim(st.sh)) ensureAbsent(st, st.sh)
      else if (isRegularFile(st.sh)) {
        warnings.push(`${st.sh} is not a swarmboard shim; left in place (Git Bash may run it instead of ${st.name}.exe)`)
      }
    } else {
      ensureAbsent(st, st.exe)
      if (!dryRun && pathExists(st.exe)) {
        // Could not even be renamed (warned above): keep its sidecar so it still works, and no sh shim next to it.
        warnings.push(`${st.name}: the sh shim was not written because ${st.exe} is still present`)
      } else {
        ensureAbsent(st, st.sidecar)
        if (!dryRun && isRegularFile(st.sh) && !isOwnShShim(st.sh)) {
          const bak = `${st.sh}.bak.swarmboard`
          if (!pathExists(bak)) fs.copyFileSync(st.sh, bak)
          warnings.push(`${st.sh} was not a swarmboard shim; replaced (backup: ${bak})`)
        }
        ensureText(st, st.sh, buildWinShShim(st.target))
      }
    }
    ensureText(st, st.cmd, buildWinCmdShim(st.target, { binDir }))
  }

  const bins: WinBinEntry[] = states.map((st) => ({
    name: st.name,
    target: st.target,
    linkPath: mode === 'native' ? st.exe : st.cmd,
    status: !st.changed ? 'unchanged' : st.existedBefore ? 'updated' : 'linked',
    files: mode === 'native' ? [st.exe, st.sidecar, st.cmd] : [st.sh, st.cmd],
  }))

  return {
    skipped: false,
    dryRun,
    mode,
    fallbackReason,
    bins,
    written: ops.written,
    removed: ops.removed,
    pendingDelete: [...ops.pending].filter(pathExists),
    warnings,
  }
}

/** Default deferred delete: a detached node process retries the deletes for up to 60 s (win32 hosts only). */
function spawnDeferredDelete(paths: readonly string[]): boolean {
  if (process.platform !== 'win32' || paths.length === 0) return false
  const script =
    `const fs=require('node:fs');const ps=JSON.parse(process.argv[1]);const end=Date.now()+${DEFERRED_DELETE_WINDOW_MS};` +
    `(function tick(){for(let i=ps.length-1;i>=0;i--){try{fs.unlinkSync(ps[i]);ps.splice(i,1)}catch(e){if(e&&e.code==='ENOENT')ps.splice(i,1)}}` +
    `if(ps.length&&Date.now()<end)setTimeout(tick,150)})()`
  try {
    const child = spawn(process.execPath, ['-e', script, JSON.stringify(paths)], { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

/**
 * Removes the Windows launchers for `names` from `binDir`: `<name>.exe`, `<name>.shim`, the extensionless sh shim
 * (only when it carries the swarmboard marker or shape; symlinks are left to the caller), `<name>.cmd`, and leftover
 * `<name>.exe.old-*` files. A running exe (including the one running this uninstall) is renamed aside and its delete
 * deferred until it exits.
 */
export function uninstallWinBins(options: UninstallWinBinsOptions): UninstallWinBinsResult {
  const platform = options.platform ?? process.platform
  const dryRun = options.dryRun === true
  if (platform !== 'win32') return { skipped: true, dryRun, removed: [], pendingDelete: [], deferred: false, warnings: [] }
  const binDir = path.resolve(options.binDir)
  const warnings: string[] = []
  const ops: FileOps = { written: [], removed: [], pending: new Set(), warnings }
  const removed: UninstallWinBinEntry[] = []

  if (!dryRun) {
    sweepRenamedAside(binDir, options.names, ops)
    for (const p of ops.removed) removed.push({ path: p, status: 'removed' })
    ops.removed.length = 0
  }
  for (const name of options.names) {
    const sh = path.join(binDir, name)
    const candidates = [path.join(binDir, `${name}.exe`), path.join(binDir, `${name}.shim`)]
    if (isRegularFile(sh)) {
      if (isOwnShShim(sh)) candidates.push(sh)
      else warnings.push(`${sh} is not a swarmboard shim; left in place`)
    }
    candidates.push(path.join(binDir, `${name}.cmd`))
    for (const p of candidates) {
      if (!pathExists(p)) continue
      if (dryRun) {
        removed.push({ path: p, status: 'would-remove' })
        continue
      }
      if (removeFile(p, ops)) removed.push({ path: p, status: 'removed' })
    }
  }

  const pendingDelete = [...ops.pending].filter(pathExists)
  const deferred = !dryRun && pendingDelete.length > 0 ? (options.deferDelete ?? spawnDeferredDelete)(pendingDelete) : false
  return { skipped: false, dryRun, removed, pendingDelete, deferred, warnings }
}
