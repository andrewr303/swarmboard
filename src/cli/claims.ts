// Per-board, per-actor task claim proof cache ($XDG_CONFIG_HOME/swarmboard/claims/<sha256(boardKey\0actor)>.json, mode 0600).
// Enables idempotent `swarmboard tasks claim <id>` and tokenless `renew`/`release`/`complete`/`fail`/`block`
// while strictly isolating claim bearer proofs across sibling agents on the same board.
import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { BoardClient } from '../client/client.ts'
import { readTextWithRetry, renameWithRetry, retryTransientSync, withFileLockSync } from '../client/fs-retry.ts'
import type { Env } from '../client/resolve.ts'
import { canonicalTaskKey } from './args.ts'

export interface CachedClaimProof {
  readonly epoch: number
  readonly token: string
  readonly until: string
  readonly taskId: string
  readonly thread?: string
  readonly actor: string
  readonly savedAt: string
}

type ClaimsFileMap = Record<string, CachedClaimProof>

const MEMORY_CLAIMS = new Map<string, ClaimsFileMap>()

/** Computes the canonical claim-cache board key: `file://<realpath>` for local boards, URL for remote boards. */
export function claimBoardKey(client: BoardClient): string {
  const target = client.resolution?.target
  if (target?.kind === 'file') {
    try {
      return `file://${fs.realpathSync(target.db)}`
    } catch {
      return `file://${path.resolve(target.db)}`
    }
  }
  if (target?.kind === 'url') {
    return target.url
  }
  if (client.caps.boardId) {
    return `board://${client.caps.boardId}`
  }
  return 'memory://local'
}

/** Resolves the authenticated actor ID used to partition claim proofs across sibling agents. */
export async function resolveClaimActor(client: BoardClient): Promise<string> {
  const me = await client.me()
  return me.actor
}

function claimNamespaceKey(boardKey: string, actor: string): string {
  return `${boardKey}\0${actor}`
}

function claimsDir(env: Env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  if (platform === 'win32') {
    const appData = env['APPDATA']?.trim()
    return path.join(appData ? appData : path.join(home, 'AppData', 'Roaming'), 'swarmboard', 'claims')
  }
  const xdg = env['XDG_CONFIG_HOME']?.trim()
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.config')
  return path.join(base, 'swarmboard', 'claims')
}

function claimsFilePath(boardKey: string, actor: string, env: Env): string {
  const hash = createHash('sha256').update(claimNamespaceKey(boardKey, actor), 'utf8').digest('hex').slice(0, 32)
  return path.join(claimsDir(env), `${hash}.json`)
}

/** win32 only: serializes the read-modify-write of one claims file across processes (MCP and CLI share the file). */
function withClaimsLock(boardKey: string, actor: string, env: Env, platform: NodeJS.Platform, fn: () => void): void {
  if (platform !== 'win32' || isMemoryKey(boardKey)) {
    fn()
    return
  }
  withFileLockSync(`${claimsFilePath(boardKey, actor, env)}.lock`, fn, { platform })
}

function isMemoryKey(boardKey: string): boolean {
  return boardKey.startsWith('memory://')
}

function isSafePath(p: string, expectDir: boolean, platform: NodeJS.Platform = process.platform): boolean {
  try {
    const st = retryTransientSync(() => fs.lstatSync(p), { platform })
    if (st.isSymbolicLink()) return false
    if (expectDir ? !st.isDirectory() : !st.isFile()) return false
    if (platform !== 'win32') {
      const uid = typeof process.getuid === 'function' ? process.getuid() : null
      if (uid !== null && st.uid !== uid) return false
      if ((st.mode & 0o022) !== 0) return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * The persisted map, `{}` when there is none. On win32 only, `null` means the file exists but could not be read even after
 * retrying (a sharing violation): callers must then skip their write instead of replacing the file with a partial map.
 */
function readClaimsMap(
  boardKey: string,
  actor: string,
  env: Env,
  platform: NodeJS.Platform = process.platform,
): ClaimsFileMap | null {
  const ns = claimNamespaceKey(boardKey, actor)
  if (isMemoryKey(boardKey)) {
    return { ...(MEMORY_CLAIMS.get(ns) ?? {}) }
  }
  const file = claimsFilePath(boardKey, actor, env)
  if (!isSafePath(file, false, platform)) return {}
  let raw: string
  try {
    raw = readTextWithRetry(file, { platform })
  } catch (e) {
    const code = (e as { code?: string } | null)?.code
    if (platform === 'win32' && code !== 'ENOENT' && code !== 'ENOTDIR') return null
    return {}
  }
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ...(parsed as ClaimsFileMap) }
    }
  } catch {
    // Missing or unreadable claim cache is treated as empty.
  }
  return {}
}

function writeClaimsMap(
  boardKey: string,
  actor: string,
  env: Env,
  data: ClaimsFileMap,
  platform: NodeJS.Platform = process.platform,
): void {
  const ns = claimNamespaceKey(boardKey, actor)
  if (isMemoryKey(boardKey)) {
    MEMORY_CLAIMS.set(ns, { ...data })
    return
  }
  const dir = claimsDir(env)
  const file = claimsFilePath(boardKey, actor, env)
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!isSafePath(dir, true, platform)) return
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
    renameWithRetry(tmp, file, { platform })
    try {
      fs.chmodSync(file, 0o600)
    } catch {
      // Best effort on non-POSIX filesystems.
    }
  } catch {
    // Cache persistence failures must never break task operations.
    if (platform === 'win32') {
      try {
        fs.rmSync(tmp, { force: true })
      } catch {
        // best effort
      }
    }
  }
}

export function loadCachedClaim(
  boardKey: string,
  actor: string,
  taskRef: string,
  env: Env,
  platform: NodeJS.Platform = process.platform,
): CachedClaimProof | null {
  const key = canonicalTaskKey(taskRef)
  const map = readClaimsMap(boardKey, actor, env, platform) ?? {}
  const direct = map[key]
  if (direct && typeof direct.epoch === 'number' && typeof direct.token === 'string' && direct.actor === actor) {
    return direct
  }
  // Reverse lookup by thread UUID / `thr_...` alias
  for (const entry of Object.values(map)) {
    if (
      entry &&
      entry.actor === actor &&
      typeof entry.epoch === 'number' &&
      typeof entry.token === 'string' &&
      (entry.thread === taskRef || entry.thread === key)
    ) {
      return entry
    }
  }
  return null
}

export function saveCachedClaim(
  boardKey: string,
  actor: string,
  taskRef: string,
  proof: { readonly epoch: number; readonly token: string; readonly until: string; readonly thread?: string },
  env: Env,
  platform: NodeJS.Platform = process.platform,
): void {
  const key = canonicalTaskKey(taskRef)
  withClaimsLock(boardKey, actor, env, platform, () => {
    const map = readClaimsMap(boardKey, actor, env, platform)
    if (map === null) return
    map[key] = {
      epoch: proof.epoch,
      token: proof.token,
      until: proof.until,
      taskId: key,
      ...(proof.thread !== undefined ? { thread: proof.thread } : {}),
      actor,
      savedAt: new Date().toISOString(),
    }
    writeClaimsMap(boardKey, actor, env, map, platform)
  })
}

export function deleteCachedClaim(
  boardKey: string,
  actor: string,
  taskRef: string,
  env: Env,
  threadAlias?: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const key = canonicalTaskKey(taskRef)
  withClaimsLock(boardKey, actor, env, platform, () => {
    deleteLocked(boardKey, actor, taskRef, key, env, threadAlias, platform)
  })
}

function deleteLocked(
  boardKey: string,
  actor: string,
  taskRef: string,
  key: string,
  env: Env,
  threadAlias: string | undefined,
  platform: NodeJS.Platform,
): void {
  const map = readClaimsMap(boardKey, actor, env, platform)
  if (map === null) return
  let changed = false
  if (Object.hasOwn(map, key)) {
    delete map[key]
    changed = true
  }
  for (const [entryKey, entry] of Object.entries(map)) {
    if (
      entry &&
      entry.actor === actor &&
      (entry.thread === taskRef ||
        entry.thread === key ||
        (threadAlias !== undefined && entry.thread === threadAlias))
    ) {
      delete map[entryKey]
      changed = true
    }
  }
  if (changed) writeClaimsMap(boardKey, actor, env, map, platform)
}
