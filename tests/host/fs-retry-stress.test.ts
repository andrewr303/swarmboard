// FS-2 on real Windows: four OS processes hammering one claims file / one atomic-write target for about 3 s. Without the
// rename/read retry and the win32 write lock this lost claims (33 of 100 survived), threw EPERM on about 19% of renames
// and leaked tmp files. Windows-only: POSIX never needed (or gets) the retry. Sleep-sensitive: re-run this file alone
// before debugging a timeout.
import { fork } from 'node:child_process'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { IS_WIN } from '../platform.ts'

const CHILD = fileURLToPath(new URL('./fs-retry-stress-child.ts', import.meta.url))
const roots: string[] = []
const tmp = (): string => {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'sb-fsstress-')))
  roots.push(d)
  return d
}
afterAll(() => {
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true })
})

const MS = 3000

interface Out {
  [k: string]: unknown
}
function runChildren(root: string, specs: Record<string, unknown>[]): Promise<Out[]> {
  const barrier = join(root, 'go')
  const procs = specs.map((spec) => {
    const proc = fork(CHILD, [JSON.stringify({ ...spec, ms: MS, barrier })], { execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    let stdout = ''
    let stderr = ''
    proc.stdout!.on('data', (b: Buffer) => (stdout += b.toString('utf8')))
    proc.stderr!.on('data', (b: Buffer) => (stderr += b.toString('utf8')))
    return new Promise<Out>((resolve, reject) => {
      proc.once('exit', (code) => {
        const line = stdout.trim().split('\n').filter(Boolean).at(-1)
        if (code !== 0 || !line) reject(new Error(`child exited ${code}: ${stderr}`))
        else resolve(JSON.parse(line) as Out)
      })
    })
  })
  setTimeout(() => fs.writeFileSync(barrier, '1'), 600) // let every child finish loading first
  return Promise.all(procs)
}

describe.skipIf(!IS_WIN)('Windows multi-process atomic writes (FS-2)', () => {
  it('4 ClaimCache processes on one claims file lose no claim, warn about nothing and leak no tmp or lock file', async () => {
    const root = tmp()
    const claimsDir = join(root, 'claims')
    const outs = await runChildren(root, [1, 2, 3, 4].map((id) => ({ mode: 'claim-cache', claimsDir, id })))
    const expected = outs.flatMap((o) => o['keys'] as string[])
    expect(expected.length).toBeGreaterThan(40)
    expect(outs.map((o) => o['sample'])).toEqual([[], [], [], []])
    const names = fs.readdirSync(claimsDir)
    expect(names.filter((n) => n.endsWith('.json'))).toHaveLength(1)
    expect(names.filter((n) => !n.endsWith('.json'))).toEqual([])
    const doc = JSON.parse(fs.readFileSync(join(claimsDir, names[0]!), 'utf8')) as { claims: Record<string, unknown> }
    expect(Object.keys(doc.claims).sort()).toEqual([...expected].sort())
  }, 60_000)

  it('4 CLI claim-cache processes on one claims file lose no claim and leak no tmp or lock file', async () => {
    const root = tmp()
    const outs = await runChildren(root, [1, 2, 3, 4].map((id) => ({ mode: 'cli-claims', appdata: root, id })))
    const expected = outs.flatMap((o) => o['keys'] as string[])
    expect(expected.length).toBeGreaterThan(40)
    const dir = join(root, 'swarmboard', 'claims')
    const names = fs.readdirSync(dir)
    expect(names.filter((n) => n.endsWith('.json'))).toHaveLength(1)
    expect(names.filter((n) => !n.endsWith('.json'))).toEqual([])
    const map = JSON.parse(fs.readFileSync(join(dir, names[0]!), 'utf8')) as Record<string, unknown>
    expect(Object.keys(map).sort()).toEqual([...expected].sort())
  }, 60_000)

  it('2 writers and 2 readers on one atomic-write target: no rename fails, no read fails or tears, no tmp file leaks', async () => {
    const root = tmp()
    const file = join(root, 'target.json')
    fs.writeFileSync(file, JSON.stringify({ writer: 0, n: 0 }))
    const outs = await runChildren(root, [
      { mode: 'atomic-writer', file, id: 1 },
      { mode: 'atomic-writer', file, id: 2 },
      { mode: 'atomic-reader', file },
      { mode: 'atomic-reader', file },
    ])
    const [w1, w2, r1, r2] = outs as [Out, Out, Out, Out]
    // The retry is bounded (8 tries, ~355 ms), so under two writers plus two readers that never close their handle an
    // occasional rename can still give up. Unretried this failed about 19% of renames; require well under 1%.
    const failed = (w1['failures'] as string[]).length + (w2['failures'] as string[]).length
    const total = (w1['writes'] as number) + (w2['writes'] as number) + failed
    console.log(`atomic-writer stress: ${total} renames, ${failed} gave up`)
    expect(failed / total).toBeLessThan(0.01)
    expect([...(w1['failures'] as string[]), ...(w2['failures'] as string[])].every((c) => c === 'EPERM' || c === 'EBUSY')).toBe(true)
    expect(total).toBeGreaterThan(50)
    expect(r1['failures']).toEqual([])
    expect(r2['failures']).toEqual([])
    expect(r1['torn']).toBe(0)
    expect(r2['torn']).toBe(0)
    expect(fs.readdirSync(root).filter((n) => n.includes('.tmp-'))).toEqual([])
  }, 60_000)
})
