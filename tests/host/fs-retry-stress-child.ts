// One process hammering a shared target for tests/host/fs-retry-stress.test.ts. The parent forks this file with one JSON
// argument and reads one JSON line from stdout.
//   {mode: 'claim-cache' | 'cli-claims' | 'atomic-writer' | 'atomic-reader', ...}
// claim-cache / cli-claims: {claimsDir|appdata, id, ms, barrier} set a fresh task key in a loop for `ms` ms.
//   Prints {id, keys: [...], warnings: n}.
// atomic-writer: {file, id, ms, barrier} writes a self-describing JSON doc through tmp+renameWithRetry.
//   Prints {id, writes, failures: [code...]}.
// atomic-reader: {file, ms, barrier} reads and parses the target in a loop. Prints {reads, failures: [code...], torn: n}.
import * as fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import { saveCachedClaim } from '../../src/cli/claims.ts'
import { readTextWithRetry, renameWithRetry } from '../../src/host/fs-retry.ts'
import { ClaimCache } from '../../src/mcp/claim-cache.ts'

const args = JSON.parse(process.argv[2] ?? '{}') as {
  mode: string
  claimsDir?: string
  appdata?: string
  file?: string
  id?: number
  ms: number
  barrier: string
}
const sleeper = new Int32Array(new SharedArrayBuffer(4))
const deadline = Date.now() + 60_000
while (!fs.existsSync(args.barrier)) {
  if (Date.now() > deadline) throw new Error('barrier never opened')
  Atomics.wait(sleeper, 0, 0, 2)
}
const end = Date.now() + args.ms
const token = (n: number): string => `tok-${n}-${'x'.repeat(40)}`
const boardKey = 'file:///stress/board.db'
const actor = 'local:user:alice+claude'

if (args.mode === 'claim-cache') {
  const warnings: string[] = []
  const cache = new ClaimCache({ boardKey, actorKey: actor, claimsDir: args.claimsDir!, log: (l) => warnings.push(l) })
  const keys: string[] = []
  for (let i = 1; Date.now() < end; i++) {
    const key = String(args.id! * 100_000 + i)
    cache.set(key, { epoch: i, token: token(i) })
    keys.push(key)
    cache.get(String(args.id! * 100_000 + Math.max(1, i - 1))) // keep readers racing the other writers' renames
  }
  process.stdout.write(`${JSON.stringify({ id: args.id, keys, warnings: warnings.length, sample: warnings.slice(0, 3) })}\n`)
} else if (args.mode === 'cli-claims') {
  const env = { APPDATA: args.appdata!, XDG_CONFIG_HOME: args.appdata! }
  const keys: string[] = []
  for (let i = 1; Date.now() < end; i++) {
    const key = String(args.id! * 100_000 + i)
    saveCachedClaim(boardKey, actor, key, { epoch: i, token: token(i), until: new Date(Date.now() + 600_000).toISOString() }, env)
    keys.push(key)
  }
  process.stdout.write(`${JSON.stringify({ id: args.id, keys })}\n`)
} else if (args.mode === 'atomic-writer') {
  const failures: string[] = []
  let writes = 0
  while (Date.now() < end) {
    const tmp = `${args.file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    try {
      fs.writeFileSync(tmp, JSON.stringify({ writer: args.id, n: writes, pad: 'y'.repeat(2000) }))
      renameWithRetry(tmp, args.file!)
      writes++
    } catch (e) {
      failures.push((e as { code?: string }).code ?? 'unknown')
    }
  }
  process.stdout.write(`${JSON.stringify({ id: args.id, writes, failures })}\n`)
} else {
  const failures: string[] = []
  let reads = 0
  let torn = 0
  while (Date.now() < end) {
    try {
      JSON.parse(readTextWithRetry(args.file!))
      reads++
    } catch (e) {
      const code = (e as { code?: string }).code
      if (code === undefined) torn++
      else if (code !== 'ENOENT') failures.push(code)
    }
  }
  process.stdout.write(`${JSON.stringify({ reads, failures, torn })}\n`)
}
