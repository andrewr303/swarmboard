// CLI claim cache (src/cli/claims.ts) and the Windows rename/read races (FS-2). Platform is injected.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { deleteCachedClaim, loadCachedClaim, saveCachedClaim } from '../../src/cli/claims.ts'
import { errno, posixModesOnWindows, spyFs } from '../fs-fault.ts'

const POSIX: readonly NodeJS.Platform[] = ['darwin', 'linux']
const dirs: string[] = []
let hygiene: { restore(): void } | null = null
afterEach(() => {
  hygiene?.restore()
  hygiene = null
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const boardKey = 'file:///tmp/example/board.db'
const actor = 'local:user:alice+claude'
function envFor(): { env: Record<string, string>; dir: string } {
  const root = mkdtempSync(join(tmpdir(), 'sb-cliclaims-'))
  dirs.push(root)
  // both variables: claimsDir() reads APPDATA on win32 and XDG_CONFIG_HOME elsewhere
  return { env: { APPDATA: root, XDG_CONFIG_HOME: root }, dir: join(root, 'swarmboard', 'claims') }
}
const until = (): string => new Date(Date.now() + 300_000).toISOString()
const proof = (n: number) => ({ epoch: n, token: `tok-${n}-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`, until: until() })
const files = (dir: string): string[] => readdirSync(dir)
const onDisk = (dir: string): Record<string, unknown> => {
  const f = files(dir).find((n) => n.endsWith('.json'))!
  return JSON.parse(readFileSync(join(dir, f), 'utf8')) as Record<string, unknown>
}

describe('CLI claim cache atomic persist', () => {
  it('win32: transient rename EPERM is retried; the claim is stored; no tmp or lock file is left', () => {
    const { env, dir } = envFor()
    let n = 0
    const fault = spyFs('renameSync', (real, ...args) => {
      if (++n <= 3) throw errno('EBUSY')
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      saveCachedClaim(boardKey, actor, '12', proof(1), env, 'win32')
    } finally {
      fault.restore()
    }
    expect(n).toBe(4)
    expect(Object.keys(onDisk(dir))).toEqual(['12'])
    expect(files(dir).filter((f) => !f.endsWith('.json'))).toEqual([])
    expect(loadCachedClaim(boardKey, actor, '12', env, 'win32')?.epoch).toBe(1)
  })

  it('win32: a rename that never succeeds leaves no tmp file (the failure stays silent like before)', () => {
    const { env, dir } = envFor()
    const fault = spyFs('renameSync', () => {
      throw errno('EPERM')
    })
    try {
      expect(() => saveCachedClaim(boardKey, actor, '12', proof(1), env, 'win32')).not.toThrow()
    } finally {
      fault.restore()
    }
    expect(files(dir)).toEqual([])
  })

  it.each(POSIX)('%s: one rename attempt, silent failure, tmp file left as before, no lock file', (platform) => {
    hygiene = posixModesOnWindows()
    const { env, dir } = envFor()
    const fault = spyFs('renameSync', () => {
      throw errno('EPERM')
    })
    try {
      expect(() => saveCachedClaim(boardKey, actor, '12', proof(1), env, platform)).not.toThrow()
    } finally {
      fault.restore()
    }
    expect(fault.calls).toHaveLength(1)
    expect(files(dir).some((f) => f.endsWith('.tmp'))).toBe(true)
    expect(files(dir).some((f) => f.endsWith('.lock'))).toBe(false)
  })
})

describe('CLI claim cache read racing a rename', () => {
  it('win32: a transient read EPERM is retried; a persistent one skips save and delete instead of clobbering the file', () => {
    const { env, dir } = envFor()
    saveCachedClaim(boardKey, actor, '1', proof(1), env, 'win32')
    saveCachedClaim(boardKey, actor, '2', proof(2), env, 'win32')
    const file = join(dir, files(dir).find((f) => f.endsWith('.json'))!)

    let n = 0
    let fault = spyFs('readFileSync', (real, ...args) => {
      if (String(args[0]) === file && ++n <= 2) throw errno('EPERM', 'open')
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      expect(loadCachedClaim(boardKey, actor, '2', env, 'win32')?.epoch).toBe(2)
    } finally {
      fault.restore()
    }
    expect(n).toBe(3)

    fault = spyFs('readFileSync', (real, ...args) => {
      if (String(args[0]) === file) throw errno('EPERM', 'open')
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      saveCachedClaim(boardKey, actor, '3', proof(3), env, 'win32')
      deleteCachedClaim(boardKey, actor, '1', env, undefined, 'win32')
    } finally {
      fault.restore()
    }
    expect(Object.keys(onDisk(dir)).sort()).toEqual(['1', '2'])
  })

  it.each(POSIX)('%s: one read, and a failed read is treated as an empty map (old behavior)', (platform) => {
    hygiene = posixModesOnWindows()
    const { env, dir } = envFor()
    saveCachedClaim(boardKey, actor, '1', proof(1), env, platform)
    const file = join(dir, files(dir).find((f) => f.endsWith('.json'))!)
    let reads = 0
    const fault = spyFs('readFileSync', (real, ...args) => {
      if (String(args[0]) === file) {
        reads++
        throw errno('EPERM', 'open')
      }
      return (real as (...a: unknown[]) => unknown)(...args)
    })
    try {
      saveCachedClaim(boardKey, actor, '3', proof(3), env, platform)
    } finally {
      fault.restore()
    }
    expect(reads).toBe(1)
    expect(Object.keys(onDisk(dir))).toEqual(['3'])
  })
})

describe('CLI claim cache memory boards', () => {
  it('memory:// keys never touch the disk on any platform value', () => {
    const { env } = envFor()
    for (const p of ['win32', ...POSIX] as const) {
      saveCachedClaim('memory://local', actor, '5', proof(1), env, p)
      expect(loadCachedClaim('memory://local', actor, '5', env, p)?.epoch).toBe(1)
      deleteCachedClaim('memory://local', actor, '5', env, undefined, p)
      expect(loadCachedClaim('memory://local', actor, '5', env, p)).toBeNull()
    }
  })
})
