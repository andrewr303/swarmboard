// ClaimCache and the Windows rename/read races (FS-2). Platform is injected so every case runs on every OS:
// win32 retries, locks, never clobbers the file after a failed read and never leaks a tmp file;
// darwin/linux keep the old single-attempt behavior byte for byte.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ClaimCache } from '../../src/mcp/claim-cache.ts'
import { errno, posixModesOnWindows, spyFs } from '../fs-fault.ts'

const POSIX: readonly NodeJS.Platform[] = ['darwin', 'linux']
const dirs: string[] = []
let posixHygiene: { restore(): void } | null = null
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'sb-claimretry-'))
  dirs.push(d)
  return d
}
afterEach(() => {
  posixHygiene?.restore()
  posixHygiene = null
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const boardKey = 'file:///tmp/example/board.db'
const actorKey = 'local:user:alice+claude'
const proof = (n: number) => ({ epoch: n, token: `tok-${n}-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx` })

function make(claimsDir: string, platform: NodeJS.Platform, lines: string[] = []): ClaimCache {
  return new ClaimCache({ boardKey, actorKey, claimsDir, platform, log: (l) => lines.push(l), uid: null })
}
const onDisk = (c: ClaimCache): Record<string, unknown> =>
  (JSON.parse(readFileSync(c.filePath!, 'utf8')) as { claims: Record<string, unknown> }).claims

describe('ClaimCache atomic persist', () => {
  it('win32: transient rename EPERM is retried, the claim lands, and no tmp file or lock is left', () => {
    const dir = join(tmp(), 'claims')
    const cache = make(dir, 'win32')
    let n = 0
    const fault = spyFs('renameSync', (real, ...args) => {
      if (++n <= 3) throw errno('EPERM')
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      cache.set('7', proof(1))
    } finally {
      fault.restore()
    }
    expect(n).toBe(4)
    expect(Object.keys(onDisk(cache))).toEqual(['7'])
    expect(readdirSync(dir).filter((f) => !f.endsWith('.json'))).toEqual([])
  })

  it('win32: a rename that never succeeds logs persist-failed, keeps memory, and removes the tmp file and the lock', () => {
    const dir = join(tmp(), 'claims')
    const lines: string[] = []
    const cache = make(dir, 'win32', lines)
    const fault = spyFs('renameSync', () => {
      throw errno('EPERM')
    })
    try {
      cache.set('7', proof(1))
    } finally {
      fault.restore()
    }
    expect(lines.some((l) => l.includes('persist failed (EPERM)'))).toBe(true)
    expect(cache.get('7')?.epoch).toBe(1)
    expect(readdirSync(dir)).toEqual([])
  })

  it.each(POSIX)('%s: one rename attempt, the failure is logged, and the tmp file is left exactly as before', (platform) => {
    posixHygiene = posixModesOnWindows()
    const dir = join(tmp(), 'claims')
    const lines: string[] = []
    const cache = make(dir, platform, lines)
    const fault = spyFs('renameSync', () => {
      throw errno('EPERM')
    })
    try {
      cache.set('7', proof(1))
    } finally {
      fault.restore()
    }
    expect(fault.calls).toHaveLength(1)
    expect(lines.some((l) => l.includes('persist failed (EPERM)'))).toBe(true)
    expect(readdirSync(dir).some((f) => f.includes('.tmp-'))).toBe(true)
    expect(readdirSync(dir).some((f) => f.endsWith('.lock'))).toBe(false)
  })
})

describe('ClaimCache read racing a rename', () => {
  it('win32: a transient read EPERM is retried and the persisted claim is found', () => {
    const dir = join(tmp(), 'claims')
    make(dir, 'win32').set('7', proof(1))
    const reader = make(dir, 'win32')
    let n = 0
    const fault = spyFs('readFileSync', (real, ...args) => {
      if (String(args[0]) === reader.filePath && ++n <= 2) throw errno('EPERM', 'open')
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      expect(reader.get('7')?.epoch).toBe(1)
    } finally {
      fault.restore()
    }
    expect(n).toBe(3)
  })

  it('win32: when the read keeps failing, set() skips the write instead of dropping every other claim', () => {
    const dir = join(tmp(), 'claims')
    const seed = make(dir, 'win32')
    seed.set('1', proof(1))
    seed.set('2', proof(2))
    const writer = make(dir, 'win32')
    const fault = spyFs('readFileSync', (real, ...args) => {
      if (String(args[0]) === writer.filePath) throw errno('EPERM', 'open')
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      writer.set('3', proof(3))
    } finally {
      fault.restore()
    }
    expect(Object.keys(onDisk(seed)).sort()).toEqual(['1', '2'])
    expect(readdirSync(dir).filter((f) => !f.endsWith('.json'))).toEqual([])
  })

  it.each(POSIX)('%s: one read attempt, and a failed read is rewritten as {} plus the new claim (old behavior)', (platform) => {
    posixHygiene = posixModesOnWindows()
    const dir = join(tmp(), 'claims')
    const seed = make(dir, platform)
    seed.set('1', proof(1))
    const writer = make(dir, platform)
    let reads = 0
    const fault = spyFs('readFileSync', (real, ...args) => {
      if (String(args[0]) === writer.filePath) {
        reads++
        throw errno('EPERM', 'open')
      }
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      writer.set('3', proof(3))
    } finally {
      fault.restore()
    }
    expect(reads).toBe(1)
    expect(Object.keys(onDisk(seed))).toEqual(['3'])
  })

  it('win32: a missing claims file is {} after the short ENOENT window, not an error', () => {
    const dir = join(tmp(), 'claims')
    const cache = make(dir, 'win32')
    expect(cache.get('9')).toBeNull()
    cache.set('9', proof(1))
    expect(cache.get('9')?.epoch).toBe(1)
  })
})

describe('ClaimCache win32 lock', () => {
  it('serializes read-modify-write so interleaved writers keep every claim', () => {
    const dir = join(tmp(), 'claims')
    const a = make(dir, 'win32')
    const b = make(dir, 'win32')
    for (let i = 1; i <= 10; i++) {
      a.set(`${i}`, proof(i))
      b.set(`${100 + i}`, proof(100 + i))
    }
    expect(Object.keys(onDisk(a))).toHaveLength(20)
    expect(readdirSync(dir)).toHaveLength(1)
  })

  it.each(POSIX)('%s: no lock file is ever created', (platform) => {
    posixHygiene = posixModesOnWindows()
    const dir = join(tmp(), 'claims')
    let sawLock = false
    const fault = spyFs('openSync', (real, ...args) => {
      if (String(args[0]).endsWith('.lock')) sawLock = true
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      make(dir, platform).set('7', proof(1))
    } finally {
      fault.restore()
    }
    expect(sawLock).toBe(false)
  })
})
