// Windows filesystem retry helpers (src/client/fs-retry.ts). Platform is injected, so every case runs on every OS:
// win32 retries with a bounded backoff; darwin/linux make exactly one call and propagate the first error unchanged.
import * as fs from 'node:fs'
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isTransientFsCode,
  readTextWithRetry,
  renameWithRetry,
  retryTransientSync,
  withFileLockSync,
} from '../../src/client/fs-retry.ts'
import { errno, spyFs } from '../fs-fault.ts'

const POSIX: readonly NodeJS.Platform[] = ['darwin', 'linux']
const dirs: string[] = []
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'sb-fsretry-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('isTransientFsCode', () => {
  it('is EPERM, EBUSY and EACCES only', () => {
    for (const c of ['EPERM', 'EBUSY', 'EACCES']) expect(isTransientFsCode(c)).toBe(true)
    for (const c of ['ENOENT', 'EEXIST', 'EIO', undefined]) expect(isTransientFsCode(c)).toBe(false)
  })
})

describe('renameWithRetry', () => {
  it('win32: retries transient errors with a doubling backoff and then succeeds', () => {
    let calls = 0
    const sleeps: number[] = []
    renameWithRetry('a.tmp', 'a', {
      platform: 'win32',
      rename: () => {
        if (++calls < 4) throw errno('EPERM')
      },
      sleep: (ms) => sleeps.push(ms),
    })
    expect(calls).toBe(4)
    expect(sleeps).toEqual([2, 4, 8])
  })

  it('win32: the default policy is 14 attempts over about 380 ms', () => {
    const sleeps: number[] = []
    let calls = 0
    expect(() =>
      renameWithRetry('a.tmp', 'a', {
        platform: 'win32',
        rename: () => {
          calls++
          throw errno('EBUSY')
        },
        unlink: () => {},
        sleep: (ms) => sleeps.push(ms),
      }),
    ).toThrow(/EBUSY/)
    expect(calls).toBe(14)
    expect(sleeps).toEqual([2, 4, 8, 16, 32, 40, 40, 40, 40, 40, 40, 40, 40])
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(300)
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(450)
  })

  it('win32: gives up with the ORIGINAL error object and removes the tmp file', () => {
    const original = errno('EPERM')
    const unlinked: string[] = []
    let caught: unknown
    try {
      renameWithRetry('x.tmp', 'x', {
        platform: 'win32',
        attempts: 3,
        rename: () => {
          throw original
        },
        unlink: (p) => unlinked.push(p),
        sleep: () => {},
      })
    } catch (e) {
      caught = e
    }
    expect(caught).toBe(original)
    expect(unlinked).toEqual(['x.tmp'])
  })

  it('win32: a non-transient error is not retried (tmp still removed)', () => {
    let calls = 0
    const unlinked: string[] = []
    expect(() =>
      renameWithRetry('x.tmp', 'x', {
        platform: 'win32',
        rename: () => {
          calls++
          throw errno('ENOENT')
        },
        unlink: (p) => unlinked.push(p),
        sleep: () => {
          throw new Error('must not sleep')
        },
      }),
    ).toThrow(/ENOENT/)
    expect(calls).toBe(1)
    expect(unlinked).toEqual(['x.tmp'])
  })

  it('win32: cleanupSource false keeps the source (retire-style renames)', () => {
    const unlinked: string[] = []
    expect(() =>
      renameWithRetry('live.json', 'live.json.retiring', {
        platform: 'win32',
        attempts: 2,
        cleanupSource: false,
        rename: () => {
          throw errno('EPERM')
        },
        unlink: (p) => unlinked.push(p),
        sleep: () => {},
      }),
    ).toThrow(/EPERM/)
    expect(unlinked).toEqual([])
  })

  it.each(POSIX)('%s: exactly one rename, the first error propagates unchanged, nothing is cleaned up', (platform) => {
    for (const code of ['EPERM', 'EBUSY', 'EACCES', 'ENOENT']) {
      const original = errno(code)
      let calls = 0
      let caught: unknown
      try {
        renameWithRetry('x.tmp', 'x', {
          platform,
          rename: () => {
            calls++
            throw original
          },
          unlink: () => {
            throw new Error('must not unlink off win32')
          },
          sleep: () => {
            throw new Error('must not sleep off win32')
          },
        })
      } catch (e) {
        caught = e
      }
      expect(caught).toBe(original)
      expect(calls).toBe(1)
    }
  })

  it.each(POSIX)('%s: a successful rename is one call', (platform) => {
    let calls = 0
    renameWithRetry('a', 'b', { platform, rename: () => void calls++ })
    expect(calls).toBe(1)
  })

  it('defaults to fs.renameSync and process.platform (real files)', () => {
    const d = tmp()
    writeFileSync(join(d, 'a.tmp'), 'new')
    writeFileSync(join(d, 'a'), 'old')
    renameWithRetry(join(d, 'a.tmp'), join(d, 'a'))
    expect(readFileSync(join(d, 'a'), 'utf8')).toBe('new')
    expect(readdirSync(d)).toEqual(['a'])
  })

  it('win32 through the real fs seam: two EPERMs then the real rename lands; the tmp is gone', () => {
    const d = tmp()
    writeFileSync(join(d, 'a.tmp'), 'new')
    let n = 0
    const fault = spyFs('renameSync', (real, ...args) => {
      if (++n <= 2) throw errno('EPERM')
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      renameWithRetry(join(d, 'a.tmp'), join(d, 'a'), { platform: 'win32', delayMs: 1 })
    } finally {
      fault.restore()
    }
    expect(n).toBe(3)
    expect(readdirSync(d)).toEqual(['a'])
  })

  it('win32 through the real fs seam: permanent EPERM throws EPERM and removes the real tmp file', () => {
    const d = tmp()
    writeFileSync(join(d, 'a.tmp'), 'new')
    writeFileSync(join(d, 'a'), 'old')
    const fault = spyFs('renameSync', () => {
      throw errno('EPERM')
    })
    try {
      expect(() => renameWithRetry(join(d, 'a.tmp'), join(d, 'a'), { platform: 'win32', attempts: 3, delayMs: 1 })).toThrow(
        /EPERM/,
      )
    } finally {
      fault.restore()
    }
    expect(fault.calls).toHaveLength(3)
    expect(readdirSync(d)).toEqual(['a'])
    expect(readFileSync(join(d, 'a'), 'utf8')).toBe('old')
  })
})

describe('readTextWithRetry', () => {
  it('win32: retries EPERM/EBUSY then returns the text', () => {
    let calls = 0
    const text = readTextWithRetry('f', {
      platform: 'win32',
      read: () => {
        if (++calls < 3) throw errno(calls === 1 ? 'EPERM' : 'EBUSY', 'read')
        return 'ok'
      },
      sleep: () => {},
    })
    expect(text).toBe('ok')
    expect(calls).toBe(3)
  })

  it('win32: ENOENT gets a short bounded window (3 tries) and then throws ENOENT', () => {
    let calls = 0
    const sleeps: number[] = []
    expect(() =>
      readTextWithRetry('f', {
        platform: 'win32',
        read: () => {
          calls++
          throw errno('ENOENT', 'open')
        },
        sleep: (ms) => sleeps.push(ms),
      }),
    ).toThrow(/ENOENT/)
    expect(calls).toBe(3)
    expect(sleeps).toEqual([5, 5])
  })

  it('win32: permanent EPERM throws the original error after 14 tries; other codes are not retried', () => {
    const original = errno('EPERM', 'open')
    let calls = 0
    let caught: unknown
    try {
      readTextWithRetry('f', {
        platform: 'win32',
        read: () => {
          calls++
          throw original
        },
        sleep: () => {},
      })
    } catch (e) {
      caught = e
    }
    expect(caught).toBe(original)
    expect(calls).toBe(14)
    calls = 0
    expect(() =>
      readTextWithRetry('f', {
        platform: 'win32',
        read: () => {
          calls++
          throw errno('EISDIR', 'read')
        },
        sleep: () => {},
      }),
    ).toThrow(/EISDIR/)
    expect(calls).toBe(1)
  })

  it.each(POSIX)('%s: one read, first error propagates unchanged', (platform) => {
    for (const code of ['EPERM', 'EBUSY', 'ENOENT']) {
      const original = errno(code, 'open')
      let calls = 0
      let caught: unknown
      try {
        readTextWithRetry('f', {
          platform,
          read: () => {
            calls++
            throw original
          },
          sleep: () => {
            throw new Error('must not sleep off win32')
          },
        })
      } catch (e) {
        caught = e
      }
      expect(caught).toBe(original)
      expect(calls).toBe(1)
    }
  })

  it('reads a real file by default', () => {
    const d = tmp()
    writeFileSync(join(d, 'f'), 'hello')
    expect(readTextWithRetry(join(d, 'f'))).toBe('hello')
  })
})

describe('retryTransientSync', () => {
  it('win32 retries EPERM, darwin/linux do not', () => {
    for (const platform of ['win32', ...POSIX] as const) {
      let calls = 0
      const run = (): string =>
        retryTransientSync(
          () => {
            if (++calls < 3) throw errno('EPERM', 'lstat')
            return 'v'
          },
          { platform, sleep: () => {} },
        )
      if (platform === 'win32') {
        expect(run()).toBe('v')
        expect(calls).toBe(3)
      } else {
        expect(run).toThrow(/EPERM/)
        expect(calls).toBe(1)
      }
    }
  })
})

describe('withFileLockSync', () => {
  it.each(POSIX)('%s: runs fn directly and never touches a lock file', (platform) => {
    const d = tmp()
    const lock = join(d, 'x.lock')
    let sawLock = false
    const r = withFileLockSync(
      lock,
      () => {
        sawLock = readdirSync(d).includes('x.lock')
        return 7
      },
      { platform },
    )
    expect(r).toBe(7)
    expect(sawLock).toBe(false)
    expect(readdirSync(d)).toEqual([])
  })

  it('win32: holds the lock file while fn runs and removes it afterwards, even when fn throws', () => {
    const d = tmp()
    const lock = join(d, 'x.lock')
    let during = false
    withFileLockSync(lock, () => void (during = readdirSync(d).includes('x.lock')), { platform: 'win32' })
    expect(during).toBe(true)
    expect(readdirSync(d)).toEqual([])
    expect(() =>
      withFileLockSync(
        lock,
        () => {
          throw new Error('boom')
        },
        { platform: 'win32' },
      ),
    ).toThrow('boom')
    expect(readdirSync(d)).toEqual([])
  })

  it('win32: waits for a held lock, breaks a stale one, and runs unlocked after the timeout', () => {
    const d = tmp()
    const lock = join(d, 'x.lock')
    // Held and fresh: fn runs after the timeout without taking or removing the other holder's lock.
    writeFileSync(lock, '999999')
    let ran = false
    withFileLockSync(lock, () => void (ran = true), { platform: 'win32', timeoutMs: 40, staleMs: 60_000 })
    expect(ran).toBe(true)
    expect(readFileSync(lock, 'utf8')).toBe('999999')
    // Stale: removed and taken.
    const old = new Date(Date.now() - 60_000)
    utimesSync(lock, old, old)
    let held = ''
    withFileLockSync(lock, () => void (held = readFileSync(lock, 'utf8')), { platform: 'win32', staleMs: 1000 })
    expect(held).toBe(String(process.pid))
    expect(readdirSync(d)).toEqual([])
  })

  it('win32: an EPERM from the exclusive create is treated as held and retried', () => {
    const d = tmp()
    const lock = join(d, 'x.lock')
    let n = 0
    const fault = spyFs('openSync', (real, ...args) => {
      if (String(args[0]) === lock && ++n <= 2) throw errno('EPERM', 'open')
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    let got = false
    try {
      withFileLockSync(lock, () => void (got = readdirSync(d).includes('x.lock')), { platform: 'win32' })
    } finally {
      fault.restore()
    }
    expect(got).toBe(true)
    expect(n).toBe(3)
  })

  it('exports stay Node-only: the module imports nothing but node built-ins', () => {
    const src = fs.readFileSync(new URL('../../src/client/fs-retry.ts', import.meta.url), 'utf8')
    const specs = [...src.matchAll(/from '([^']+)'/g)].map((m) => m[1])
    expect(specs.every((s) => s!.startsWith('node:'))).toBe(true)
  })
})
