// Fault injection for node:fs in tests. Spies on the CJS `fs` object and re-syncs the builtin ESM namespace, which is
// what the source modules (`import * as fs from 'node:fs'`) read from. Always call `restore()` (use try/finally).
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { vi } from 'vitest'

type AnyFn = (...args: never[]) => unknown

export interface FsFault {
  /** Every call, in order, as `[...args]`. */
  readonly calls: unknown[][]
  restore(): void
}

/** Replaces `fs[name]`; `impl` receives the real function first so it can fall through. */
export function spyFs<K extends keyof typeof fs>(
  name: K,
  impl: (real: (typeof fs)[K], ...args: unknown[]) => unknown,
): FsFault {
  const real = fs[name] as unknown as AnyFn
  const calls: unknown[][] = []
  const spy = vi.spyOn(fs as unknown as Record<string, AnyFn>, name as string).mockImplementation(((...args: unknown[]) => {
    calls.push(args)
    return impl(real as unknown as (typeof fs)[K], ...args)
  }) as unknown as AnyFn)
  syncBuiltinESMExports()
  return {
    calls,
    restore(): void {
      spy.mockRestore()
      syncBuiltinESMExports()
    },
  }
}

export function errno(code: string, syscall = 'rename'): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated ${syscall}`), { code, syscall })
}

/** Runs `body` with `process.platform` reported as `platform`. */
export function withProcessPlatform<T>(platform: NodeJS.Platform, body: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    return body()
  } finally {
    Object.defineProperty(process, 'platform', original)
  }
}

/**
 * Lets POSIX-mode hygiene checks (`mode & 0o022`, owner) pass for tests that inject a POSIX `platform` while running on a
 * Windows host, where stat reports 0666. A no-op wrapper elsewhere. Always call `restore()`.
 */
export function posixModesOnWindows(): { restore(): void } {
  if (process.platform !== 'win32') return { restore: () => undefined }
  const fault = spyFs('lstatSync', (real, ...args) => {
    const st = (real as (...a: unknown[]) => unknown)(...args)
    if (st === undefined || st === null || typeof (st as { isDirectory?: unknown }).isDirectory !== 'function') return st
    const stats = st as import('node:fs').Stats
    return new Proxy(stats, {
      get(target, key) {
        if (key === 'mode') return target.isDirectory() ? 0o40700 : 0o100600
        const value = Reflect.get(target, key, target) as unknown
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
      },
    })
  })
  return fault
}
