// Windows filesystem retry helpers for the thin layers (client, mcp, cli). Node built-ins only (HS-55).
//
// On Windows a rename over a file that another process has open (an AV scanner, an indexer, a reader mid-`readFileSync`)
// fails with EPERM/EBUSY/EACCES, and a read racing a rename-over can fail the same way. Every helper here is gated on an
// injectable `platform` (default `process.platform`): off win32 it makes exactly one underlying call and propagates the
// first error unchanged, so macOS and Linux behave byte-for-byte as before.
import * as fs from 'node:fs'
import { dirname } from 'node:path'

/** Errors Windows reports while another handle briefly pins a file (sharing violations, delete-pending). */
const TRANSIENT_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES'])

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4))

/** Blocks the thread for `ms` milliseconds (`Atomics.wait`; no busy loop). */
export function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(SLEEP_CELL, 0, 0, ms)
}

function codeOf(e: unknown): string | undefined {
  return (e as { code?: string } | null | undefined)?.code
}

/** True for EPERM/EBUSY/EACCES: the codes Windows uses for "a handle is open on it right now". */
export function isTransientFsCode(code: string | undefined): boolean {
  return code !== undefined && TRANSIENT_CODES.has(code)
}

export interface RenameRetryOptions {
  /** Defaults to `process.platform`. Anything but `'win32'` makes exactly one `renameSync` call. */
  readonly platform?: NodeJS.Platform
  /** Total tries on win32 (default 14). */
  readonly attempts?: number
  /**
   * First backoff in ms on win32 (default 2); it doubles up to `maxDelayMs` (default 40), about 380 ms in total. Many
   * quick tries beat a few long sleeps: the window in which a reader's handle is closed is short.
   */
  readonly delayMs?: number
  readonly maxDelayMs?: number
  /** win32 only: remove `from` when the rename finally fails (default true; it is a temp file by convention). */
  readonly cleanupSource?: boolean
  /** Test seams. */
  readonly rename?: (from: string, to: string) => void
  readonly unlink?: (path: string) => void
  readonly sleep?: (ms: number) => void
}

/**
 * `renameSync(from, to)` that, on win32 only, retries EPERM/EBUSY/EACCES with a short doubling backoff. When it gives up
 * (or hits any other error) it removes `from`, best effort, and rethrows the original error. Off win32 it is exactly
 * `renameSync(from, to)`: one call, the first error propagates, nothing is cleaned up.
 */
export function renameWithRetry(from: string, to: string, opts: RenameRetryOptions = {}): void {
  const rename = opts.rename ?? fs.renameSync
  if ((opts.platform ?? process.platform) !== 'win32') {
    rename(from, to)
    return
  }
  const attempts = Math.max(1, Math.floor(opts.attempts ?? 14))
  const maxDelay = opts.maxDelayMs ?? 40
  const sleep = opts.sleep ?? sleepSync
  let delay = opts.delayMs ?? 2
  for (let attempt = 1; ; attempt++) {
    try {
      rename(from, to)
      return
    } catch (e) {
      if (!isTransientFsCode(codeOf(e)) || attempt >= attempts) {
        if (opts.cleanupSource !== false) {
          try {
            ;(opts.unlink ?? fs.unlinkSync)(from)
          } catch {
            // already gone, or still pinned: nothing more to do
          }
        }
        throw e
      }
      sleep(delay)
      delay = Math.min(delay * 2, maxDelay)
    }
  }
}

export interface ReadRetryOptions {
  readonly platform?: NodeJS.Platform
  /** Total tries for EPERM/EBUSY/EACCES on win32 (default 14, same backoff as `renameWithRetry`). */
  readonly attempts?: number
  readonly delayMs?: number
  readonly maxDelayMs?: number
  /**
   * Total tries when win32 reports ENOENT (default 3, 5 ms apart). A reader can briefly miss a file that a rename-over is
   * replacing; a file that is genuinely absent costs only these few milliseconds.
   */
  readonly missingAttempts?: number
  /** Test seams. */
  readonly read?: (path: string) => string
  readonly sleep?: (ms: number) => void
}

/**
 * `readFileSync(path, 'utf8')` that, on win32 only, retries a read that raced a rename-over (EPERM/EBUSY/EACCES, plus a
 * short ENOENT window). Off win32 it is exactly one `readFileSync` call whose first error propagates.
 */
export function readTextWithRetry(path: string, opts: ReadRetryOptions = {}): string {
  const read = opts.read ?? ((p: string): string => fs.readFileSync(p, 'utf8'))
  if ((opts.platform ?? process.platform) !== 'win32') return read(path)
  const attempts = Math.max(1, Math.floor(opts.attempts ?? 14))
  const missingAttempts = Math.max(1, Math.floor(opts.missingAttempts ?? 3))
  const maxDelay = opts.maxDelayMs ?? 40
  const sleep = opts.sleep ?? sleepSync
  let delay = opts.delayMs ?? 2
  let missing = 0
  for (let attempt = 1; ; attempt++) {
    try {
      return read(path)
    } catch (e) {
      const code = codeOf(e)
      if (code === 'ENOENT') {
        if (++missing >= missingAttempts) throw e
        sleep(5)
        continue
      }
      if (!isTransientFsCode(code) || attempt >= attempts) throw e
      sleep(delay)
      delay = Math.min(delay * 2, maxDelay)
    }
  }
}

export interface FileLockOptions {
  /** Defaults to `process.platform`. Anything but `'win32'` runs `fn` directly with no lock file. */
  readonly platform?: NodeJS.Platform
  /** Give up waiting after this long and run `fn` unlocked rather than wedge (default 3000 ms). */
  readonly timeoutMs?: number
  /** A lock file older than this is treated as left by a dead process and removed (default 10000 ms). */
  readonly staleMs?: number
  readonly sleep?: (ms: number) => void
}

/**
 * Runs `fn` while holding the exclusive-create lock file `lockPath`, on win32 only. Used to serialize the unlocked
 * read-modify-write of small JSON caches between processes. Contention (EEXIST, or the EPERM/EACCES Windows reports for a
 * delete-pending file) is retried with a 1-25 ms backoff. If the lock cannot be taken (timeout, missing directory,
 * anything else) `fn` still runs unlocked, so the lock can only improve on the old behavior. Off win32 it is `fn()`.
 */
export function withFileLockSync<T>(lockPath: string, fn: () => T, opts: FileLockOptions = {}): T {
  if ((opts.platform ?? process.platform) !== 'win32') return fn()
  const timeoutMs = opts.timeoutMs ?? 3000
  const staleMs = opts.staleMs ?? 10_000
  const sleep = opts.sleep ?? sleepSync
  try {
    fs.mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  } catch {
    // the open below reports what matters
  }
  const start = Date.now()
  let delay = 1
  let fd: number | null = null
  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600)
      try {
        fs.writeSync(fd, String(process.pid))
      } catch {
        // the lock is the file's existence, not its content
      }
      break
    } catch (e) {
      const code = codeOf(e)
      if (code !== 'EEXIST' && !isTransientFsCode(code)) break
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > staleMs) {
          fs.unlinkSync(lockPath)
          continue
        }
      } catch {
        // gone or pinned: just try again
      }
      if (Date.now() - start > timeoutMs) break
      sleep(delay)
      delay = Math.min(delay * 2, 25)
    }
  }
  try {
    return fn()
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore
      }
      for (let i = 0; i < 5; i++) {
        try {
          fs.unlinkSync(lockPath)
          break
        } catch (e) {
          if (!isTransientFsCode(codeOf(e))) break
          sleep(2 * (i + 1))
        }
      }
    }
  }
}

export interface TransientRetryOptions {
  readonly platform?: NodeJS.Platform
  readonly attempts?: number
  readonly delayMs?: number
  readonly maxDelayMs?: number
  readonly sleep?: (ms: number) => void
}

/**
 * Runs `op` and, on win32 only, retries it while it throws EPERM/EBUSY/EACCES (the final error is rethrown unchanged).
 * Off win32 it is exactly `op()`.
 */
export function retryTransientSync<T>(op: () => T, opts: TransientRetryOptions = {}): T {
  if ((opts.platform ?? process.platform) !== 'win32') return op()
  const attempts = Math.max(1, Math.floor(opts.attempts ?? 14))
  const maxDelay = opts.maxDelayMs ?? 40
  const sleep = opts.sleep ?? sleepSync
  let delay = opts.delayMs ?? 2
  for (let attempt = 1; ; attempt++) {
    try {
      return op()
    } catch (e) {
      if (!isTransientFsCode(codeOf(e)) || attempt >= attempts) throw e
      sleep(delay)
      delay = Math.min(delay * 2, maxDelay)
    }
  }
}
