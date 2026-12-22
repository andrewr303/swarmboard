// Host-layer entry point for the Windows filesystem retry helpers. One implementation lives in src/client/fs-retry.ts
// (Node built-ins only, so the thin layers can use it under HS-55); the host layer may import from the client layer.
// Every helper is gated on an injectable `platform` and is a plain single call off win32.
import * as fs from 'node:fs'
import { sleepSync } from '../client/fs-retry.ts'

export {
  isTransientFsCode,
  readTextWithRetry,
  renameWithRetry,
  sleepSync,
  type ReadRetryOptions,
  type RenameRetryOptions,
} from '../client/fs-retry.ts'

export interface ExclusiveCreateRetryOptions {
  readonly platform?: NodeJS.Platform
  /** Total tries on win32 (default 6; delays 2, 4, 8, 16, 32 ms). */
  readonly attempts?: number
  /** Test seams. */
  readonly sleep?: (ms: number) => void
  readonly exists?: (path: string) => boolean
}

/**
 * True when `err` from an exclusive create (`wx`/`O_EXCL`/`mkdir`) means "someone holds it" on this platform. POSIX:
 * only EEXIST. win32: also EPERM/EACCES, because a file whose last handle is still open after an unlink is
 * delete-pending and reports EPERM instead of EEXIST.
 */
export function isExclusiveCreateContention(code: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  if (code === 'EEXIST') return true
  return platform === 'win32' && (code === 'EPERM' || code === 'EACCES')
}

/**
 * Runs `create` (an exclusive create) and returns what it returns. On win32 only, an EPERM/EACCES is retried a few times
 * with a short backoff (delete-pending clears within milliseconds); if it still fails and `path` now exists the call
 * counts as "already there" and `onExists()` is returned, otherwise the original error is rethrown. Off win32 `create`
 * runs once and its error propagates unchanged.
 */
export function retryExclusiveCreate<T>(
  create: () => T,
  path: string,
  onExists: () => T,
  opts: ExclusiveCreateRetryOptions = {},
): T {
  if ((opts.platform ?? process.platform) !== 'win32') return create()
  const attempts = Math.max(1, Math.floor(opts.attempts ?? 6))
  const sleep = opts.sleep ?? sleepSync
  const exists = opts.exists ?? ((p: string): boolean => fs.existsSync(p))
  let delay = 2
  for (let attempt = 1; ; attempt++) {
    try {
      return create()
    } catch (e) {
      const code = (e as { code?: string } | null | undefined)?.code
      if (code !== 'EPERM' && code !== 'EACCES') throw e
      if (attempt >= attempts) {
        if (exists(path)) return onExists()
        throw e
      }
      sleep(delay)
      delay *= 2
    }
  }
}
