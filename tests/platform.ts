// Platform seams for tests that rely on POSIX-only behavior.
import { expect } from 'vitest'

export const IS_WIN = process.platform === 'win32'

/**
 * Asserts that a child died abnormally. POSIX reports `signal === 'SIGKILL'`; Windows has no signals, so
 * `process.kill(pid, 'SIGKILL')` terminates the process with a non-zero exit code and no signal.
 */
export function expectKilled(exit: { readonly signal: NodeJS.Signals | string | null; readonly code?: number | null }): void {
  if (IS_WIN) {
    expect(exit.signal === 'SIGKILL' || (exit.code !== null && exit.code !== undefined && exit.code !== 0)).toBe(true)
    return
  }
  expect(exit.signal).toBe('SIGKILL')
}

/**
 * Command line for running a Node script the way a user would. POSIX runs the file through its shebang; Windows cannot
 * execute a `.mjs` file directly, so it is passed to `node`. Spread the result into `spawn`/`spawnSync`/`execFile`.
 */
export function nodeCmd(script: string, args: readonly string[]): [string, string[]] {
  return IS_WIN ? [process.execPath, [script, ...args]] : [script, [...args]]
}

/**
 * `tar` for reading release archives. On Windows the OS-bundled bsdtar: a GNU tar earlier on PATH (Git for Windows)
 * reads `C:\\...` as a remote host:path.
 */
export const TAR = IS_WIN ? `${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\tar.exe` : 'tar'

/**
 * Multiplier for wall-clock latency ceilings (p95 lag, max gaps). Windows opens SQLite files and spawns processes
 * several times slower than POSIX, so ceilings tuned on POSIX would measure the OS, not the code. The scaled values
 * still catch hangs and unbounded delivery delays.
 */
export const LATENCY_SCALE = IS_WIN ? 10 : 1
