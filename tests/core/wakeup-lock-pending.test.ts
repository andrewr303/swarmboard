// FS-5: on win32 a delete-pending .wakeup.lock reports EPERM/EACCES instead of EEXIST on an exclusive create. The writer
// must treat that as "held, retry"; off win32 the old strict `code !== 'EEXIST'` rethrow stays.
import * as fs from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SqliteUnifiedStore } from '../../src/core/index.ts'
import { errno, spyFs, withProcessPlatform } from '../fs-fault.ts'

const POSIX: readonly NodeJS.Platform[] = ['darwin', 'linux']
const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function openStore(): { store: SqliteUnifiedStore; reported: unknown[]; lock: string } {
  const dir = fs.mkdtempSync(join(import.meta.dirname, '.tmp-wakelock-'))
  tempDirs.push(dir)
  const reported: unknown[] = []
  const store = new SqliteUnifiedStore({
    path: join(dir, 'board.sqlite'),
    onSidecarError: (e, step) => reported.push([step, (e as { code?: string }).code]),
  })
  return { store, reported, lock: `${store.wakeupPath}.lock` }
}

/** Fails the first `n` exclusive creates of `lock` with `code`, like a delete-pending lock file would. */
function pendingLock(lock: string, code: string, n: number): ReturnType<typeof spyFs> {
  let seen = 0
  return spyFs('openSync', (real, ...args) => {
    if (String(args[0]) === lock && ++seen <= n) throw errno(code, 'open')
    return (real as (...a: unknown[]) => unknown)(...args)
  })
}

describe('writeWakeupFile on a delete-pending lock', () => {
  it('win32: EPERM is retried like EEXIST; the commit succeeds, the wakeup is written, nothing is reported', () => {
    const { store, reported, lock } = openStore()
    const fault = pendingLock(lock, 'EPERM', 3)
    try {
      withProcessPlatform('win32', () => store.appendEvent({ type: 'x', payload: {} }))
    } finally {
      fault.restore()
      store.close()
    }
    expect(fault.calls.length).toBeGreaterThanOrEqual(4)
    expect(reported).toEqual([])
    expect(fs.existsSync(lock)).toBe(false)
    expect(fs.readFileSync(store.wakeupPath!).length).toBeGreaterThanOrEqual(8)
  })

  it('win32: a persistent EPERM is reported as the sidecar error within about a second, not retried for the 5 s lock timeout', () => {
    const { store, reported, lock } = openStore()
    const fault = pendingLock(lock, 'EPERM', Number.MAX_SAFE_INTEGER)
    const t0 = Date.now()
    try {
      withProcessPlatform('win32', () => store.appendEvent({ type: 'x', payload: {} }))
    } finally {
      fault.restore()
      store.close()
    }
    expect(Date.now() - t0).toBeLessThan(4000)
    expect(reported).toEqual([['wakeup', 'EPERM']])
  })

  it.each(POSIX)('%s: EPERM from the lock create is thrown at once (reported once, a single open attempt)', (platform) => {
    const { store, reported, lock } = openStore()
    const fault = pendingLock(lock, 'EPERM', Number.MAX_SAFE_INTEGER)
    try {
      withProcessPlatform(platform, () => store.appendEvent({ type: 'x', payload: {} }))
    } finally {
      fault.restore()
      store.close()
    }
    expect(fault.calls.filter((c) => String(c[0]) === lock)).toHaveLength(1)
    expect(reported).toEqual([['wakeup', 'EPERM']])
  })

  it('EEXIST handling is unchanged on every platform value: a stale lock of a dead pid is broken at once', () => {
    for (const platform of ['win32', ...POSIX] as const) {
      const { store, reported, lock } = openStore()
      fs.writeFileSync(lock, '2147483646') // a pid that is not running
      try {
        withProcessPlatform(platform, () => store.appendEvent({ type: 'x', payload: {} }))
      } finally {
        store.close()
      }
      expect(reported).toEqual([])
      expect(fs.existsSync(lock)).toBe(false)
    }
  })
})
