// Hook state files (src/client/hooks.ts) and the Windows rename race, plus hook-stdin BOM handling. Platform is injected.
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { claimRewakeWaiter, parseHookStdin, readHookSessionState, writeHookSessionState } from '../../src/client/hooks.ts'
import { errno, spyFs } from '../fs-fault.ts'

const POSIX: readonly NodeJS.Platform[] = ['darwin', 'linux']
const dirs: string[] = []
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'sb-hookretry-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const scope = ['claude', 'file:///b.db', 'sess-1'] as const
const state = { fingerprint: 'fp', cursor: 'c1', updatedAt: '2026-01-01T00:00:00Z' }

describe('hook session state', () => {
  it('win32: a transient rename EPERM is retried and the fingerprint is saved', () => {
    const dir = tmp()
    let n = 0
    const fault = spyFs('renameSync', (real, ...args) => {
      if (++n <= 2) throw errno('EPERM')
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      writeHookSessionState(dir, scope, state, 'win32')
    } finally {
      fault.restore()
    }
    expect(n).toBe(3)
    expect(readHookSessionState(dir, scope, 'win32')).toEqual(state)
    expect(readdirSync(dir)).toHaveLength(1)
  })

  it('win32: a rename that never succeeds is swallowed and leaves no tmp file', () => {
    const dir = tmp()
    const fault = spyFs('renameSync', () => {
      throw errno('EPERM')
    })
    try {
      expect(() => writeHookSessionState(dir, scope, state, 'win32')).not.toThrow()
    } finally {
      fault.restore()
    }
    expect(readdirSync(dir)).toEqual([])
  })

  it.each(POSIX)('%s: one rename attempt, swallowed, tmp left as before', (platform) => {
    const dir = tmp()
    const fault = spyFs('renameSync', () => {
      throw errno('EPERM')
    })
    try {
      expect(() => writeHookSessionState(dir, scope, state, platform)).not.toThrow()
    } finally {
      fault.restore()
    }
    expect(fault.calls).toHaveLength(1)
    expect(readdirSync(dir).some((f) => f.includes('.tmp.'))).toBe(true)
  })

  it('reads: win32 retries a transient EPERM; darwin/linux return null from the first failure', () => {
    const dir = tmp()
    writeHookSessionState(dir, scope, state)
    const file = join(dir, readdirSync(dir)[0]!)
    for (const platform of ['win32', ...POSIX] as const) {
      let n = 0
      const fault = spyFs('readFileSync', (real, ...args) => {
        if (String(args[0]) === file && ++n <= 2) throw errno('EPERM', 'open')
        return (real as (...a: unknown[]) => unknown)(...args)
      })
      try {
        if (platform === 'win32') {
          expect(readHookSessionState(dir, scope, platform)).toEqual(state)
          expect(n).toBe(3)
        } else {
          expect(readHookSessionState(dir, scope, platform)).toBeNull()
          expect(n).toBe(1)
        }
      } finally {
        fault.restore()
      }
    }
  })
})

describe('rewake waiter token', () => {
  it('win32: a transient rename EPERM is retried, so a newer waiter really supersedes the older one', () => {
    const dir = tmp()
    const older = claimRewakeWaiter(dir, scope, 'win32')
    let n = 0
    const fault = spyFs('renameSync', (real, ...args) => {
      if (++n <= 2) throw errno('EPERM')
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      const newer = claimRewakeWaiter(dir, scope, 'win32')
      expect(newer.superseded()).toBe(false)
    } finally {
      fault.restore()
    }
    expect(older.superseded()).toBe(true)
    expect(n).toBe(3)
    expect(readdirSync(dir).filter((f) => f.includes('.tmp.'))).toEqual([])
  })

  it.each(POSIX)('%s: a failing rename is tried once; the waiter falls back to never-superseded and the tmp is removed (old behavior)', (platform) => {
    const dir = tmp()
    const fault = spyFs('renameSync', () => {
      throw errno('EPERM')
    })
    try {
      const w = claimRewakeWaiter(dir, scope, platform)
      expect(w.superseded()).toBe(false)
    } finally {
      fault.restore()
    }
    expect(fault.calls).toHaveLength(1)
    expect(readdirSync(dir)).toEqual([])
  })
})

describe('hook stdin BOM (Windows PowerShell 5.1 prepends U+FEFF to piped JSON)', () => {
  const payload = JSON.stringify({ session_id: 's-1', hook_event_name: 'Stop', cwd: 'C:\\repo' })
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(payload, 'utf8')])

  it('parses identically with and without a BOM (String.prototype.trim drops U+FEFF), on every platform', () => {
    const plain = parseHookStdin(payload)
    expect(plain.sessionId).toBe('s-1')
    expect(parseHookStdin(bytes.toString('utf8'))).toEqual(plain)
    expect(parseHookStdin(`${bytes.toString('utf8')}\r\n`)).toEqual(plain)
    expect(parseHookStdin(`\uFEFF\uFEFF${payload}`)).toEqual(plain)
  })

  it('still yields {} for non-object input with a BOM', () => {
    expect(parseHookStdin('\uFEFF[1,2]')).toEqual({})
    expect(parseHookStdin('\uFEFFnot json')).toEqual({})
  })
})
