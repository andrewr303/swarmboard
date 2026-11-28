// WriteQueue contention counters (bench instrumentation): high-water depth, queue wait and run time.
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { localIdentity } from '../../src/client/identity.ts'
import { SharedFileTransport } from '../../src/client/transport-file.ts'
import { WriteQueue } from '../../src/server/write-queue.ts'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('WriteQueue stats counters', () => {
  it('starts at zero', () => {
    expect(new WriteQueue().stats()).toMatchObject({
      highWater: 0,
      waitCount: 0,
      waitMsTotal: 0,
      waitMsMax: 0,
      runMsTotal: 0,
      runMsMax: 0,
    })
  })

  it('records the deepest backlog, every dequeued write, and wait/run time', async () => {
    const q = new WriteQueue({ maxDepth: 8 })
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const first = q.enqueue(async () => {
      await gate
      return 0
    })
    const rest = [1, 2, 3].map((n) => q.enqueue(() => n))
    // first runs at once (depth 0); the other three wait behind it.
    expect(q.stats().highWater).toBe(3)
    await new Promise((r) => setTimeout(r, 15))
    release()
    expect(await Promise.all([first, ...rest])).toEqual([0, 1, 2, 3])
    const s = q.stats()
    expect(s.highWater).toBe(3)
    expect(s.waitCount).toBe(4)
    expect(s.processed).toBe(4)
    expect(s.runMsMax).toBeGreaterThanOrEqual(10)
    expect(s.runMsTotal).toBeGreaterThanOrEqual(s.runMsMax)
    expect(s.waitMsMax).toBeGreaterThanOrEqual(10)
    expect(s.waitMsTotal).toBeGreaterThanOrEqual(s.waitMsMax)
  })

  it('does not count a write that was aborted while waiting', async () => {
    const q = new WriteQueue()
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const first = q.enqueue(async () => {
      await gate
    })
    const ctrl = new AbortController()
    const dropped = q.enqueue(() => 'never', ctrl.signal)
    ctrl.abort()
    await expect(dropped).rejects.toBeDefined()
    release()
    await first
    expect(q.stats()).toMatchObject({ highWater: 1, waitCount: 1, processed: 1 })
  })
})

describe('SharedFileTransport busyBackoff option', () => {
  const ident = () => localIdentity({ userId: 'ada', profiles: [], member: true })
  const db = (): string => {
    const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'wq-backoff-')))
    dirs.push(dir)
    return join(dir, 'board.db')
  }

  it('accepts integer baseMs/capMs and rejects out-of-range values', () => {
    expect(() => new SharedFileTransport({ path: db(), identity: ident(), busyBackoff: { baseMs: 1, capMs: 5 } })).not.toThrow()
    expect(() => new SharedFileTransport({ path: db(), identity: ident(), busyBackoff: { capMs: -1 } })).toThrow(RangeError)
    expect(() => new SharedFileTransport({ path: db(), identity: ident(), busyBackoff: { baseMs: 1.5 } })).toThrow(RangeError)
  })
})
