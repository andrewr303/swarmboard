// Host-layer retry surface (src/host/fs-retry.ts), layout's exclusive create, and the agent-card atomic write/read.
// Platform is injected, so the darwin/linux cases assert the OLD behavior on every OS.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as clientRetry from '../../src/client/fs-retry.ts'
import { loadAgentCard, writeAgentCard } from '../../src/host/auth/local.ts'
import * as hostRetry from '../../src/host/fs-retry.ts'
import { isExclusiveCreateContention, renameWithRetry, retryExclusiveCreate } from '../../src/host/fs-retry.ts'
import { createExclusive } from '../../src/host/layout.ts'
import { errno, posixModesOnWindows, spyFs } from '../fs-fault.ts'

const POSIX: readonly NodeJS.Platform[] = ['darwin', 'linux']
const dirs: string[] = []
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'sb-hostretry-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('host fs-retry surface', () => {
  it('re-exports the one implementation (signature for the setup integrator)', () => {
    expect(hostRetry.renameWithRetry).toBe(clientRetry.renameWithRetry)
    expect(hostRetry.readTextWithRetry).toBe(clientRetry.readTextWithRetry)
    expect(hostRetry.sleepSync).toBe(clientRetry.sleepSync)
    expect(renameWithRetry.length).toBeLessThanOrEqual(3)
  })

  it('renameWithRetry(from, to, { platform, attempts, delayMs }) retries on win32 and not elsewhere', () => {
    const d = tmp()
    for (const platform of ['win32', ...POSIX] as const) {
      writeFileSync(join(d, 'a.tmp'), platform)
      let n = 0
      const fault = spyFs('renameSync', (real, ...args) => {
        if (++n === 1) throw errno('EPERM')
        return (real as (...a: unknown[]) => unknown)(...args)
      })
      try {
        if (platform === 'win32') {
          renameWithRetry(join(d, 'a.tmp'), join(d, 'a'), { platform, attempts: 4, delayMs: 1 })
          expect(readFileSync(join(d, 'a'), 'utf8')).toBe('win32')
          expect(n).toBe(2)
        } else {
          expect(() => renameWithRetry(join(d, 'a.tmp'), join(d, 'a'), { platform })).toThrow(/EPERM/)
          expect(n).toBe(1)
          rmSync(join(d, 'a.tmp'))
        }
      } finally {
        fault.restore()
      }
    }
  })
})

describe('isExclusiveCreateContention', () => {
  it('EEXIST everywhere; EPERM/EACCES only on win32', () => {
    for (const p of ['win32', ...POSIX] as const) expect(isExclusiveCreateContention('EEXIST', p)).toBe(true)
    expect(isExclusiveCreateContention('EPERM', 'win32')).toBe(true)
    expect(isExclusiveCreateContention('EACCES', 'win32')).toBe(true)
    expect(isExclusiveCreateContention('EBUSY', 'win32')).toBe(false)
    for (const p of POSIX) {
      expect(isExclusiveCreateContention('EPERM', p)).toBe(false)
      expect(isExclusiveCreateContention('EACCES', p)).toBe(false)
    }
  })
})

describe('retryExclusiveCreate', () => {
  it('win32: EPERM is retried, then the create wins', () => {
    let n = 0
    const sleeps: number[] = []
    const r = retryExclusiveCreate(
      () => {
        if (++n < 3) throw errno('EPERM', 'open')
        return 'created'
      },
      'p',
      () => 'exists',
      { platform: 'win32', sleep: (ms) => sleeps.push(ms) },
    )
    expect(r).toBe('created')
    expect(sleeps).toEqual([2, 4])
  })

  it('win32: still EPERM and the path exists means "already there"; if it does not exist the original error is thrown', () => {
    const e = errno('EACCES', 'open')
    const make = (): never => {
      throw e
    }
    expect(retryExclusiveCreate(make, 'p', () => 'exists', { platform: 'win32', sleep: () => {}, exists: () => true })).toBe('exists')
    let caught: unknown
    try {
      retryExclusiveCreate(make, 'p', () => 'exists', { platform: 'win32', sleep: () => {}, exists: () => false })
    } catch (x) {
      caught = x
    }
    expect(caught).toBe(e)
  })

  it('win32: EEXIST and other errors are not retried', () => {
    for (const code of ['EEXIST', 'ENOTDIR', 'ENOSPC']) {
      let n = 0
      expect(() =>
        retryExclusiveCreate(
          () => {
            n++
            throw errno(code, 'open')
          },
          'p',
          () => 'exists',
          { platform: 'win32', sleep: () => {} },
        ),
      ).toThrow(code)
      expect(n).toBe(1)
    }
  })

  it.each(POSIX)('%s: one call, EPERM/EACCES propagate unchanged, no sleep, no existence probe', (platform) => {
    for (const code of ['EPERM', 'EACCES', 'EEXIST']) {
      const e = errno(code, 'open')
      let n = 0
      let caught: unknown
      try {
        retryExclusiveCreate(
          () => {
            n++
            throw e
          },
          'p',
          () => 'exists',
          {
            platform,
            sleep: () => {
              throw new Error('must not sleep')
            },
            exists: () => {
              throw new Error('must not probe')
            },
          },
        )
      } catch (x) {
        caught = x
      }
      expect(caught).toBe(e)
      expect(n).toBe(1)
    }
  })
})

describe('layout createExclusive', () => {
  it('creates, then reports EEXIST as false, on every platform value', () => {
    const d = tmp()
    for (const p of ['win32', ...POSIX] as const) {
      const f = join(d, `${p}.bin`)
      expect(createExclusive(f, 0o600, 'x', undefined, p)).toBe(true)
      expect(createExclusive(f, 0o600, 'y', undefined, p)).toBe(false)
      expect(readFileSync(f, 'utf8')).toBe('x')
    }
  })

  it('win32: a delete-pending EPERM that clears is retried into a normal create', () => {
    const d = tmp()
    const f = join(d, 'w.bin')
    let n = 0
    const fault = spyFs('openSync', (real, ...args) => {
      if (String(args[0]) === f && ++n <= 2) throw errno('EPERM', 'open')
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      expect(createExclusive(f, 0o600, 'x', undefined, 'win32')).toBe(true)
    } finally {
      fault.restore()
    }
    expect(n).toBe(3)
    expect(readFileSync(f, 'utf8')).toBe('x')
  })

  it('win32: a persistent EPERM on a path that does not exist is a real error and is rethrown', () => {
    const d = tmp()
    const f = join(d, 'nope.bin')
    const fault = spyFs('openSync', (real, ...args) => {
      if (String(args[0]) === f) throw errno('EPERM', 'open')
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      expect(() => createExclusive(f, 0o600, 'x', undefined, 'win32')).toThrow(/EPERM/)
    } finally {
      fault.restore()
    }
  })

  it.each(POSIX)('%s: EPERM from the create is thrown at once (old behavior), one open call', (platform) => {
    const d = tmp()
    const f = join(d, 'p.bin')
    const fault = spyFs('openSync', (real, ...args) => {
      if (String(args[0]) === f) throw errno('EPERM', 'open')
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      expect(() => createExclusive(f, 0o600, 'x', undefined, platform)).toThrow(/EPERM/)
    } finally {
      fault.restore()
    }
    expect(fault.calls).toHaveLength(1)
  })
})

describe('agent card atomic write and read', () => {
  const card = { version: 1, profile: 'claude', impersonatePerson: false } as const

  it('win32: a card write survives transient rename EPERM and leaves no tmp file', () => {
    const board = tmp()
    let n = 0
    const fault = spyFs('renameSync', (real, ...args) => {
      if (++n <= 3) throw errno('EBUSY')
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      const path = writeAgentCard(board, card, { platform: 'win32' })
      expect(JSON.parse(readFileSync(path, 'utf8')).profile).toBe('claude')
    } finally {
      fault.restore()
    }
    expect(n).toBe(4)
    expect(readdirSync(join(board, 'agents'))).toEqual(['claude.json'])
  })

  it('win32: a card write that never succeeds throws and removes its tmp file', () => {
    const board = tmp()
    const fault = spyFs('renameSync', () => {
      throw errno('EPERM')
    })
    try {
      expect(() => writeAgentCard(board, card, { platform: 'win32' })).toThrow(/EPERM/)
    } finally {
      fault.restore()
    }
    expect(readdirSync(join(board, 'agents'))).toEqual([])
  })

  it.each(POSIX)('%s: a failing rename is attempted once and propagates (old behavior)', (platform) => {
    const board = tmp()
    const fault = spyFs('renameSync', () => {
      throw errno('EPERM')
    })
    try {
      expect(() => writeAgentCard(board, card, { platform })).toThrow(/EPERM/)
    } finally {
      fault.restore()
    }
    expect(fault.calls).toHaveLength(1)
  })

  const flakyRead = (file: string): ReturnType<typeof spyFs> & { count: () => number } => {
    let n = 0
    const fault = spyFs('readFileSync', (real, ...args) => {
      if (String(args[0]) === file && ++n <= 2) throw errno('EPERM', 'open')
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    return Object.assign(fault, { count: () => n })
  }

  it('win32: a card read that races a rename is retried', () => {
    const board = tmp()
    writeAgentCard(board, card)
    const fault = flakyRead(join(board, 'agents', 'claude.json'))
    try {
      expect(loadAgentCard(board, 'claude', { platform: 'win32', uid: null })?.profile).toBe('claude')
    } finally {
      fault.restore()
    }
    expect(fault.count()).toBe(3)
  })

  it.each(POSIX)(
    '%s: a card read error surfaces from the first attempt as invalid_config (old behavior)',
    (platform) => {
      const board = tmp()
      writeAgentCard(board, card)
      const hygiene = posixModesOnWindows() // stat reports 0666 on a Windows host
      const fault = flakyRead(join(board, 'agents', 'claude.json'))
      try {
        expect(() => loadAgentCard(board, 'claude', { platform, uid: null })).toThrow(/cannot read agent card/)
      } finally {
        fault.restore()
        hygiene.restore()
      }
      expect(fault.count()).toBe(1)
    },
  )

  it('the agents directory path is created like before', () => {
    const board = tmp()
    mkdirSync(join(board, 'agents'), { recursive: true })
    expect(writeAgentCard(board, card)).toBe(join(board, 'agents', 'claude.json'))
  })
})
