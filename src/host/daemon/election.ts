// HOST-10 daemon election, probing, spawn backoff, and lifecycle control (Swarmboard v2 launch design §4.3).
//
// Election protocol (connect-first, lock-to-start, bind-is-truth):
// 1. Read endpoint.json -> probe GET /_swarm/v1/hello over UDS (2 s timeout) -> verify boardId,
//    db.dev:ino, sidecars, and overlapping protocol range.
// 2. If unreachable and backoff.json window is active -> refuse spawn (caller falls back per policy).
// 3. Atomic `mkdir start.lock`; steal if owner.json PID is dead (ESRCH) or lock age > 15 s.
// 4. Double-check probe under lock; unlink stale b.sock; spawn detached daemon with scrubbed env
//    (dropping SWARMBOARD_AGENT, BOARD_PROFILE, SWARMBOARD_TOKEN, BOARD_TOKEN, FUSION_*), stdio ->
//    daemon.log, windowsHide: true, .unref().
// 5. Wait <= 5 s for endpoint.json matching nonce + live hello; release start.lock; on failure
//    write backoff.json (30 s doubling to 10 min).
//
// Windows named pipe differences (all gated on `paths.transport === 'pipe'`; UDS behavior is unchanged):
// - A hello that times out means a listener holds the pipe but is not answering (typically blocked on a SQLite write
//   lock), not that it is dead: election waits for it instead of unlinking endpoint.json and spawning a second daemon,
//   and gives up with a clear error and no backoff. Only ENOENT/ECONNREFUSED counts as "no daemon".
// - The detached daemon runs with cwd = its run dir so it never pins the caller's working directory.
// - stopDaemon force-kills only a PID this call verified by hello and unlinks endpoint.json only once the pipe is gone.
import { spawn, type SpawnOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import { request as httpRequest } from 'node:http'
import * as nodePath from 'node:path'
import { fileURLToPath } from 'node:url'
import { clientError } from '../../client/errors.ts'
import { processContext, type Env } from '../../client/resolve.ts'
import { PROTOCOL_VERSION } from '../../client/version.ts'
import type { DaemonHelloPayload } from '../../server/types.ts'
import { renameWithRetry } from '../fs-retry.ts'
import { boardPaths, checkLocation, probeLocation } from '../layout.ts'
import { daemonPaths, ensureSecureRunDir, siblingPipePaths, type DaemonPaths, type DaemonPathsOptions } from './paths.ts'

export const DEFAULT_HELLO_TIMEOUT_MS = 2_000
export const DEFAULT_SPAWN_TIMEOUT_MS = 5_000
export const DEFAULT_LOCK_STALE_MS = 15_000
export const BACKOFF_BASE_S = 30
export const BACKOFF_MAX_S = 600
const LOG_ROTATE_BYTES = 1024 * 1024

export interface EndpointRecord {
  readonly protocol: readonly [number, number]
  readonly build: string
  readonly pid: number
  readonly nonce: string
  readonly socket: string
  readonly boardId: string | null
  readonly instanceId: string | null
  readonly schema: number
  readonly db: { readonly realpath: string; readonly dev: number; readonly ino: number }
  readonly tcp: { readonly host: string; readonly port: number } | null
  readonly startedAt: string
  readonly idleExitS: number
}

export interface BackoffRecord {
  readonly until: number
  readonly delayS: number
  readonly reason: string
  readonly updatedAt: string
}

/** Why a hello probe got no usable answer. */
export type HelloFailure = 'no_listener' | 'timeout' | 'error'

export type HelloProbeResult =
  | { readonly kind: 'ok'; readonly hello: DaemonHelloPayload }
  | { readonly kind: HelloFailure; readonly code: string | null }

export type DaemonProbeResult =
  | { readonly status: 'absent'; readonly paths: DaemonPaths | null }
  | {
      readonly status: 'stale'
      readonly paths: DaemonPaths
      readonly endpoint: EndpointRecord
      /**
       * Why the hello failed: `no_listener` (ENOENT/ECONNREFUSED: nothing serves the socket or pipe), `timeout` (a listener
       * accepted or held the connection but did not answer in time: on a pipe, a busy daemon) or `error` (anything else).
       */
      readonly unreachable?: HelloFailure
    }
  | {
      readonly status: 'live'
      readonly paths: DaemonPaths
      readonly endpoint: EndpointRecord
      readonly hello: DaemonHelloPayload
    }
  | {
      readonly status: 'incompatible_older' | 'incompatible_newer' | 'mismatch'
      readonly paths: DaemonPaths
      readonly endpoint: EndpointRecord
      readonly hello: DaemonHelloPayload
      readonly reason: string
    }

export interface EnsureDaemonOptions extends DaemonPathsOptions {
  readonly tcp?: { readonly host?: string; readonly port?: number } | boolean | null
  readonly idleExitS?: number
  readonly authEnforce?: boolean
  readonly allowUnsafeFs?: boolean
  readonly spawnTimeoutMs?: number
  readonly helloTimeoutMs?: number
  readonly ignoreBackoff?: boolean
  readonly daemonScript?: string
  /**
   * Bearer token for retiring an incompatible older daemon. Sent only on the Windows pipe transport, where the listener
   * rejects every unauthenticated request; the UDS retire stays unauthenticated as before.
   */
  readonly token?: string
}

export interface EnsureDaemonResult {
  readonly paths: DaemonPaths
  readonly endpoint: EndpointRecord
  readonly hello: DaemonHelloPayload
  readonly spawned: boolean
}

export interface StartDaemonOptions extends EnsureDaemonOptions {}

export interface DaemonStatusResult {
  readonly running: boolean
  readonly paths: DaemonPaths | null
  readonly endpoint: EndpointRecord | null
  readonly hello: DaemonHelloPayload | null
  readonly status: Record<string, unknown> | null
  readonly backoff: BackoffRecord | null
  readonly logFile: string | null
}

const codeOf = (e: unknown): string | undefined => (e as { code?: string } | null)?.code

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // Must stay ref'd so standalone CLI processes awaiting daemon election/stop do not exit early.
    setTimeout(resolve, ms)
  })
}

/** True when `pid` still exists according to `process.kill(pid, 0)`. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = codeOf(err)
    return code === 'EPERM'
  }
}

/**
 * Scrubs caller environment before spawning a detached daemon that outlives any single agent.
 * Drops `SWARMBOARD_AGENT`, `BOARD_PROFILE`, `SWARMBOARD_TOKEN`, `BOARD_TOKEN`, and all `FUSION_*`.
 */
export function scrubDaemonEnv(env: Env): Record<string, string> {
  const KEEP_EXACT: ReadonlySet<string> = new Set([
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'USERNAME',
    'USERPROFILE',
    'LOCALAPPDATA',
    'APPDATA',
    'TMPDIR',
    'TEMP',
    'TMP',
    'LANG',
    'TZ',
    'NODE_COMPILE_CACHE',
    'NODE_OPTIONS',
    'SYSTEMROOT',
    'COMSPEC',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_EXTRA_CA_CERTS',
  ])
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(env)) {
    if (val === undefined) continue
    if (
      key === 'SWARMBOARD_AGENT' ||
      key === 'BOARD_PROFILE' ||
      key === 'SWARMBOARD_TOKEN' ||
      key === 'BOARD_TOKEN' ||
      key === 'SWARMBOARD_PARENT' ||
      key === 'SWARMBOARD_SWARM' ||
      key.startsWith('FUSION_')
    ) {
      continue
    }
    if (KEEP_EXACT.has(key) || key.startsWith('XDG_') || key.startsWith('LC_')) {
      out[key] = val
    }
  }
  return out
}

/** Reads `<runDir>/endpoint.json`, returning null if missing or malformed. */
export function readEndpoint(paths: DaemonPaths): EndpointRecord | null {
  try {
    const text = fs.readFileSync(paths.endpointFile, 'utf8')
    const raw = JSON.parse(text) as Partial<EndpointRecord>
    if (
      typeof raw !== 'object' ||
      raw === null ||
      !Array.isArray(raw.protocol) ||
      typeof raw.pid !== 'number' ||
      typeof raw.nonce !== 'string' ||
      typeof raw.socket !== 'string'
    ) {
      return null
    }
    return raw as EndpointRecord
  } catch {
    return null
  }
}

/**
 * Atomically writes `endpoint.json` (temp file mode 0600 + rename). On win32 the rename is retried while a reader briefly
 * holds the target open (EPERM/EBUSY/EACCES); elsewhere it is a single `renameSync`.
 */
export function writeEndpointAtomic(paths: DaemonPaths, record: EndpointRecord): void {
  const tmp = `${paths.endpointFile}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  renameWithRetry(tmp, paths.endpointFile)
  try {
    fs.chmodSync(paths.endpointFile, 0o600)
  } catch {
    // best effort
  }
}

/** Reads `<runDir>/backoff.json`, returning null if absent or expired. */
export function readBackoff(paths: DaemonPaths, nowMs = Date.now()): BackoffRecord | null {
  try {
    const text = fs.readFileSync(paths.backoffFile, 'utf8')
    const raw = JSON.parse(text) as Partial<BackoffRecord>
    if (typeof raw?.until !== 'number' || typeof raw?.delayS !== 'number') return null
    if (raw.until <= nowMs) return null
    return {
      until: raw.until,
      delayS: raw.delayS,
      reason: typeof raw.reason === 'string' ? raw.reason : 'spawn_failed',
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(nowMs).toISOString(),
    }
  } catch {
    return null
  }
}

function writeBackoff(paths: DaemonPaths, reason: string, nowMs = Date.now()): BackoffRecord {
  let prevDelay = 0
  try {
    const raw = JSON.parse(fs.readFileSync(paths.backoffFile, 'utf8')) as { delayS?: number }
    if (typeof raw?.delayS === 'number' && Number.isFinite(raw.delayS)) prevDelay = raw.delayS
  } catch {
    // none
  }
  const delayS = prevDelay > 0 ? Math.min(BACKOFF_MAX_S, prevDelay * 2) : BACKOFF_BASE_S
  const record: BackoffRecord = {
    until: nowMs + delayS * 1000,
    delayS,
    reason,
    updatedAt: new Date(nowMs).toISOString(),
  }
  try {
    const tmp = `${paths.backoffFile}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
    renameWithRetry(tmp, paths.backoffFile)
  } catch {
    // best effort
  }
  return record
}

function clearBackoff(paths: DaemonPaths): void {
  try {
    fs.unlinkSync(paths.backoffFile)
  } catch {
    // ignore ENOENT
  }
}

/** Timeout errors raised by `udsControlRequest` (kept out of the error object itself so its shape is unchanged). */
const CONTROL_TIMEOUTS = new WeakSet<object>()

/** Low-level UDS/pipe JSON request helper for `/_swarm/v1/*` control calls. */
export function udsControlRequest<T = unknown>(
  socketPath: string,
  method: 'GET' | 'POST',
  path: string,
  opts: { readonly body?: unknown; readonly timeoutMs?: number; readonly token?: string } = {},
): Promise<{ readonly status: number; readonly data: T | null }> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS
  return new Promise((resolve, reject) => {
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    const headers: Record<string, string> = {
      host: 'localhost',
      ...(opts.token !== undefined ? { authorization: `Bearer ${opts.token}` } : {}),
    }
    if (payload !== undefined) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = String(Buffer.byteLength(payload, 'utf8'))
    }

    let settled = false
    const done = (err: unknown, value?: { status: number; data: T | null }): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err !== null) reject(err)
      else resolve(value!)
    }

    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let data: T | null = null
          try {
            data = text === '' ? null : (JSON.parse(text) as T)
          } catch {
            data = null
          }
          done(null, { status: res.statusCode ?? 500, data })
        })
        res.on('error', (err) => done(err))
      },
    )

    const timer = setTimeout(() => {
      req.destroy()
      const timeoutErr = new Error(`control request timed out after ${timeoutMs}ms`)
      CONTROL_TIMEOUTS.add(timeoutErr)
      done(timeoutErr)
    }, timeoutMs)
    timer.unref()

    req.on('error', (err) => done(err))
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

/**
 * Probes `GET /_swarm/v1/hello` and says why it failed: `no_listener` (ENOENT/ECONNREFUSED, answered by the OS within
 * milliseconds), `timeout` (connected or queued on the listener but no reply in `timeoutMs`), or `error`.
 */
export async function probeUdsHelloDetailed(
  socketPath: string,
  timeoutMs = DEFAULT_HELLO_TIMEOUT_MS,
): Promise<HelloProbeResult> {
  try {
    const res = await udsControlRequest<DaemonHelloPayload>(socketPath, 'GET', '/_swarm/v1/hello', { timeoutMs })
    if (res.status !== 200 || res.data === null || !Array.isArray(res.data.protocol)) {
      return { kind: 'error', code: `http_${res.status}` }
    }
    return { kind: 'ok', hello: res.data }
  } catch (err) {
    const code = codeOf(err)
    if (code === 'ENOENT' || code === 'ECONNREFUSED') return { kind: 'no_listener', code }
    if (err !== null && typeof err === 'object' && CONTROL_TIMEOUTS.has(err)) return { kind: 'timeout', code: null }
    return { kind: 'error', code: code ?? null }
  }
}

/** Probes `GET /_swarm/v1/hello` on a daemon UDS/pipe with a 2 s default timeout. */
export async function probeUdsHello(
  socketPath: string,
  timeoutMs = DEFAULT_HELLO_TIMEOUT_MS,
): Promise<DaemonHelloPayload | null> {
  const res = await probeUdsHelloDetailed(socketPath, timeoutMs)
  return res.kind === 'ok' ? res.hello : null
}

function readManifestBoardId(dbPath: string): string | null {
  try {
    const text = fs.readFileSync(`${dbPath}.manifest.json`, 'utf8')
    const parsed = JSON.parse(text) as { boardId?: unknown }
    return typeof parsed?.boardId === 'string' ? parsed.boardId : null
  } catch {
    return null
  }
}

/**
 * Probes whether a compatible live daemon is currently serving `dbPath`.
 * Performs ZERO filesystem writes (safe in read-only / pre-open checks).
 */
export async function probeDaemon(
  dbPath: string,
  opts: DaemonPathsOptions & { readonly helloTimeoutMs?: number } = {},
): Promise<DaemonProbeResult> {
  if (!fs.existsSync(dbPath)) {
    return { status: 'absent', paths: null }
  }
  return probeDaemonAt(daemonPaths(dbPath, opts), opts)
}

/** `probeDaemon` against already-computed run paths (the current key or, on win32, a sibling legacy key). */
async function probeDaemonAt(
  paths: DaemonPaths,
  opts: DaemonPathsOptions & { readonly helloTimeoutMs?: number } = {},
): Promise<DaemonProbeResult> {
  const endpoint = readEndpoint(paths)
  if (endpoint === null) {
    return { status: 'absent', paths }
  }

  const probed = await probeUdsHelloDetailed(paths.socketPath, opts.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS)
  if (probed.kind !== 'ok') {
    // `unreachable` is reported on the pipe transport only; the UDS result keeps its exact former shape.
    return { status: 'stale', paths, endpoint, ...(paths.transport === 'pipe' ? { unreachable: probed.kind } : {}) }
  }
  const hello = probed.hello

  // Verify DB inode/dev, sidecars, and manifest boardId.
  if (hello.db.dev !== paths.dbDev || hello.db.ino !== paths.dbIno) {
    return {
      status: 'mismatch',
      paths,
      endpoint,
      hello,
      reason: `daemon serves different db inode (${hello.db.dev}:${hello.db.ino} != ${paths.dbDev}:${paths.dbIno})`,
    }
  }
  const bp = boardPaths(paths.dbRealpath)
  // Windows paths are case-insensitive and may be spelled with 8.3 short names: a daemon started as `c:\x\board.db` (or
  // `C:\PROGRA~1\...`) serves the same sidecars as `C:\X\board.db`. Compare the native canonical forms (the sidecar files
  // may not exist yet, so fall back to canonicalizing their directory), then case-insensitively.
  const canonWin = (p: string): string => {
    try {
      return fs.realpathSync.native(p).toLowerCase()
    } catch {
      // not created yet
    }
    try {
      return nodePath.join(fs.realpathSync.native(nodePath.dirname(p)), nodePath.basename(p)).toLowerCase()
    } catch {
      return p.toLowerCase()
    }
  }
  const samePath =
    paths.transport === 'pipe'
      ? (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase() || canonWin(a) === canonWin(b)
      : (a: string, b: string): boolean => a === b
  if (!samePath(hello.sidecars.wakeup, bp.wakeup) || !samePath(hello.sidecars.jsonl, bp.jsonl)) {
    return {
      status: 'mismatch',
      paths,
      endpoint,
      hello,
      reason: 'daemon sidecar paths differ from expected board sidecars',
    }
  }
  const manifestBoardId = readManifestBoardId(paths.dbRealpath)
  if (manifestBoardId !== null && hello.boardId !== null && hello.boardId !== manifestBoardId) {
    return {
      status: 'mismatch',
      paths,
      endpoint,
      hello,
      reason: `daemon boardId ${hello.boardId} does not match manifest ${manifestBoardId}`,
    }
  }

  const [minProto, maxProto] = hello.protocol
  if (PROTOCOL_VERSION > maxProto) {
    return {
      status: 'incompatible_older',
      paths,
      endpoint,
      hello,
      reason: `daemon protocol max ${maxProto} < client ${PROTOCOL_VERSION}`,
    }
  }
  if (PROTOCOL_VERSION < minProto) {
    return {
      status: 'incompatible_newer',
      paths,
      endpoint,
      hello,
      reason: `daemon protocol min ${minProto} > client ${PROTOCOL_VERSION}`,
    }
  }

  return { status: 'live', paths, endpoint, hello }
}

/**
 * Spawn options for the detached daemon. On the Windows pipe transport the child runs in its run dir: a process holds its
 * cwd open, so inheriting the caller's cwd would block deleting or renaming that directory (a worktree, a temp dir) for
 * the daemon's whole life. The daemon resolves nothing from its cwd (it gets absolute --db/--run paths and keeps
 * daemon.log open). UDS keeps the inherited cwd and exactly the former options.
 */
export function daemonSpawnOptions(paths: DaemonPaths, env: Env, logFd: number): SpawnOptions {
  return {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
    env: scrubDaemonEnv(env),
    ...(paths.transport === 'pipe' ? { cwd: paths.runDir } : {}),
  }
}

/**
 * True when `probe` says a listener holds the Windows pipe but did not answer hello in time (a busy daemon). Always false
 * on UDS, where a timeout keeps meaning "stale" and election proceeds as before.
 */
export function isBusyPipeDaemon(probe: DaemonProbeResult): probe is Extract<DaemonProbeResult, { status: 'stale' }> {
  return probe.status === 'stale' && probe.paths.transport === 'pipe' && probe.unreachable === 'timeout'
}

/**
 * Pipe transport only: re-probes a busy daemon until it answers, its pipe disappears, or `deadline` passes. A blocked
 * daemon (its event loop waiting on a SQLite lock) still owns the pipe, so a second daemon could never bind it.
 */
async function waitOutBusyPipeDaemon(
  probe: DaemonProbeResult,
  opts: DaemonPathsOptions & { readonly helloTimeoutMs?: number },
  deadline: number,
): Promise<DaemonProbeResult> {
  let last = probe
  while (isBusyPipeDaemon(last) && Date.now() < deadline) {
    await sleepMs(100)
    const left = deadline - Date.now()
    if (left <= 0) break
    last = await probeDaemonAt(last.paths, {
      helloTimeoutMs: Math.max(100, Math.min(opts.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS, 1_000, left)),
    })
  }
  return last
}

function busyPipeDaemonError(probe: DaemonProbeResult, waitedMs: number): Error {
  const pid = probe.status === 'stale' ? probe.endpoint.pid : null
  const logFile = probe.paths?.logFile ?? null
  return clientError(
    'daemon_unavailable',
    `the Swarmboard daemon for this board${pid !== null ? ` (pid ${pid})` : ''} holds its pipe but did not answer for ${Math.round(waitedMs / 1000)} s; it is probably waiting on a SQLite write lock held by another process. Not starting a second daemon.`,
    {
      hint: `retry shortly; if it stays unresponsive run \`swarmboard daemon stop\`${logFile !== null ? ` and inspect ${logFile}` : ''}`,
      details: { reason: 'daemon_busy', pid, logFile },
    },
  )
}

/** Resolves the daemon entrypoint script (works both in `src/` dev/test and bundled `dist/`). */
export function resolveDaemonEntrypoint(override?: string): string {
  if (override !== undefined) return override
  const here = fileURLToPath(import.meta.url)
  const dir = nodePath.dirname(here)
  if (here.endsWith('.mjs') || here.endsWith('.js')) {
    const builtSibling = nodePath.resolve(dir, 'bin', 'swarmboard-daemon.mjs')
    if (fs.existsSync(builtSibling)) return builtSibling
    const builtUp = nodePath.resolve(dir, '..', 'bin', 'swarmboard-daemon.mjs')
    if (fs.existsSync(builtUp)) return builtUp
  }
  const srcBin = nodePath.resolve(dir, '..', 'bin', 'swarmboard-daemon.ts')
  if (fs.existsSync(srcBin)) return srcBin
  const repoDist = nodePath.resolve(dir, '..', '..', '..', 'dist', 'bin', 'swarmboard-daemon.mjs')
  if (fs.existsSync(repoDist)) return repoDist
  return srcBin
}

function ensureDbFileForElection(
  dbPath: string,
  opts: { readonly allowUnsafeFs?: boolean; readonly platform?: NodeJS.Platform; readonly home?: string; readonly env?: Env; readonly uid?: number | null },
): void {
  const proc = processContext()
  const bp = boardPaths(dbPath)
  const facts = probeLocation(bp, {
    platform: opts.platform ?? proc.platform,
    home: opts.home ?? proc.home,
    env: opts.env ?? proc.env,
    uid: opts.uid !== undefined ? opts.uid : proc.uid,
  })
  const verdict = checkLocation(facts, { allowUnsafeFs: opts.allowUnsafeFs ?? false })
  if (verdict.refusals.length > 0) {
    const reasons = [...new Set(verdict.refusals.map((r) => r.reason))]
    const list = verdict.refusals.map((r) => `${r.reason} (${r.path})`).join(', ')
    throw clientError('unsafe_location', `Swarmboard will not start a daemon here: ${list}`, {
      details: { reasons, kind: verdict.kind },
    })
  }
  const canonicalPaths = boardPaths(facts.canonical)
  if (fs.existsSync(canonicalPaths.db)) return
  if (fs.existsSync(canonicalPaths.manifest)) {
    throw clientError(
      'no_board',
      `the manifest says a board lived at ${canonicalPaths.db}, but the file is gone`,
      { details: { path: canonicalPaths.db, manifest: canonicalPaths.manifest } },
    )
  }
  fs.mkdirSync(canonicalPaths.dir, { recursive: true, mode: 0o700 })
  try {
    const fd = fs.openSync(canonicalPaths.db, 'wx', 0o600)
    fs.closeSync(fd)
  } catch (err) {
    if (codeOf(err) !== 'EEXIST') throw err
  }
}

function openDaemonLogFd(logFile: string): number {
  try {
    const st = fs.statSync(logFile)
    if (st.size > LOG_ROTATE_BYTES) {
      const backup = `${logFile}.1`
      try {
        fs.copyFileSync(logFile, backup)
        fs.truncateSync(logFile, 0)
      } catch {
        // best effort rotation
      }
    }
  } catch {
    // file doesn't exist yet
  }
  return fs.openSync(logFile, 'a', 0o600)
}

function isLockStale(paths: DaemonPaths, staleMs = DEFAULT_LOCK_STALE_MS): boolean {
  try {
    const ownerText = fs.readFileSync(paths.lockOwnerFile, 'utf8')
    const owner = JSON.parse(ownerText) as { pid?: number; at?: number }
    if (typeof owner.pid === 'number' && !isPidAlive(owner.pid)) return true
    if (typeof owner.at === 'number' && Date.now() - owner.at > staleMs) return true
    return false
  } catch {
    // owner.json not yet written (brief race) or corrupted: check lockDir mtime
    try {
      const st = fs.statSync(paths.lockDir)
      return Date.now() - st.mtimeMs > staleMs
    } catch {
      return false
    }
  }
}

function releaseLock(paths: DaemonPaths): void {
  try {
    fs.rmSync(paths.lockDir, { recursive: true, force: true })
  } catch {
    // best effort
  }
}

/**
 * Ensures a live, compatible daemon is serving `dbPath`, running atomic `start.lock` election
 * and detached spawn if needed. Safe under heavy concurrent thundering-herd contention.
 */
export async function ensureDaemon(
  dbPath: string,
  opts: EnsureDaemonOptions = {},
): Promise<EnsureDaemonResult> {
  ensureDbFileForElection(dbPath, opts)
  const paths = daemonPaths(dbPath, opts)
  ensureSecureRunDir(paths, opts)

  // Step 1: fast connect-first probe
  let initial = await probeDaemon(paths.dbRealpath, opts)
  if (isBusyPipeDaemon(initial)) {
    // Windows pipe: a listener that does not answer is busy, not dead. Wait for it; never steal its endpoint.
    const busySince = Date.now()
    initial = await waitOutBusyPipeDaemon(
      initial,
      opts,
      busySince + Math.max(opts.spawnTimeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS, 5_000) + 2_000,
    )
    if (isBusyPipeDaemon(initial)) throw busyPipeDaemonError(initial, Date.now() - busySince)
  }
  if (initial.status === 'live') {
    return { paths: initial.paths, endpoint: initial.endpoint, hello: initial.hello, spawned: false }
  }
  if (initial.status === 'incompatible_newer' || initial.status === 'mismatch') {
    throw clientError('daemon_unavailable', `incompatible daemon running: ${initial.reason}`)
  }
  if (initial.status === 'incompatible_older') {
    await udsControlRequest(paths.socketPath, 'POST', '/_swarm/v1/retire', {
      body: { reason: 'protocol-upgrade' },
      timeoutMs: 1_500,
      ...(paths.transport === 'pipe' && opts.token !== undefined ? { token: opts.token } : {}),
    }).catch(() => {})
    const retireWait = Date.now() + 2_000
    while (Date.now() < retireWait) {
      if ((await probeUdsHello(paths.socketPath, 300)) === null) break
      await sleepMs(50)
    }
  }

  // Step 2: check backoff window
  if (opts.ignoreBackoff !== true) {
    const backoff = readBackoff(paths)
    if (backoff !== null) {
      throw clientError(
        'daemon_unavailable',
        `daemon spawn backoff active until ${new Date(backoff.until).toISOString()} (${backoff.reason})`,
        { details: { backoff } },
      )
    }
  }

  const spawnTimeoutMs = opts.spawnTimeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS
  const overallDeadline = Date.now() + Math.max(spawnTimeoutMs, 5_000) + 2_000

  // Step 3: atomic mkdir start.lock election loop
  while (Date.now() < overallDeadline) {
    let acquired = false
    try {
      fs.mkdirSync(paths.lockDir, { mode: 0o700 })
      acquired = true
    } catch (err) {
      if (codeOf(err) !== 'EEXIST') throw err
    }

    if (!acquired) {
      if (isLockStale(paths)) {
        releaseLock(paths)
        continue
      }
      // Wait briefly for the lock holder to finish publishing endpoint.json, then re-probe.
      await sleepMs(35)
      const again = await probeDaemon(paths.dbRealpath, {
        ...opts,
        helloTimeoutMs: Math.min(opts.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS, 1_000),
      })
      if (again.status === 'live') {
        return { paths: again.paths, endpoint: again.endpoint, hello: again.hello, spawned: false }
      }
      continue
    }

    // Lock holder!
    try {
      fs.writeFileSync(
        paths.lockOwnerFile,
        JSON.stringify({ pid: process.pid, at: Date.now() }),
        { mode: 0o600 },
      )

      // Step 4: double-check probe under lock
      let recheck = await probeDaemon(paths.dbRealpath, {
        ...opts,
        helloTimeoutMs: Math.min(opts.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS, 1_000),
      })
      if (isBusyPipeDaemon(recheck)) {
        // Windows pipe: keep the busy daemon's endpoint.json and do not spawn a rival that could never bind its pipe.
        const busySince = Date.now()
        recheck = await waitOutBusyPipeDaemon(recheck, opts, overallDeadline)
        if (isBusyPipeDaemon(recheck)) throw busyPipeDaemonError(recheck, Date.now() - busySince)
      }
      if (recheck.status === 'live') {
        return { paths: recheck.paths, endpoint: recheck.endpoint, hello: recheck.hello, spawned: false }
      }

      // Safe to unlink stale socket & endpoint files while holding start.lock
      if (paths.transport === 'uds') {
        try {
          fs.unlinkSync(paths.socketPath)
        } catch {
          // ignore ENOENT
        }
      }
      try {
        fs.unlinkSync(paths.endpointFile)
      } catch {
        // ignore ENOENT
      }

      // Step 5: spawn detached daemon with scrubbed env
      const nonce = randomBytes(16).toString('hex')
      // The pipe daemon runs in its run dir (see daemonSpawnOptions), so a relative script override must be made
      // absolute against the caller's cwd first.
      const script =
        paths.transport === 'pipe'
          ? nodePath.resolve(resolveDaemonEntrypoint(opts.daemonScript))
          : resolveDaemonEntrypoint(opts.daemonScript)
      const idleExitS = opts.idleExitS ?? 600
      const childArgs: string[] = [
        '--no-warnings',
        script,
        '--db',
        paths.dbRealpath,
        '--run',
        paths.runDir,
        '--nonce',
        nonce,
      ]
      if (idleExitS <= 0) {
        childArgs.push('--no-idle-exit')
      } else {
        childArgs.push('--idle-exit', String(idleExitS))
      }
      if (opts.tcp !== undefined && opts.tcp !== null && opts.tcp !== false) {
        const tcpCfg = opts.tcp === true ? { host: '127.0.0.1', port: 4180 } : opts.tcp
        childArgs.push('--tcp', `${tcpCfg.host ?? '127.0.0.1'}:${tcpCfg.port ?? 4180}`)
      }
      if (opts.authEnforce === true) {
        childArgs.push('--auth-enforce')
      }
      if (opts.allowUnsafeFs === true) {
        childArgs.push('--allow-unsafe-fs')
      }

      const logFd = openDaemonLogFd(paths.logFile)
      let childExitCode: number | null = null
      let childSpawnErr: Error | null = null
      let childExited = false

      const child = spawn(process.execPath, childArgs, daemonSpawnOptions(paths, opts.env ?? process.env, logFd))
      fs.closeSync(logFd)

      child.once('error', (err) => {
        childSpawnErr = err
        childExited = true
      })
      child.once('exit', (code) => {
        childExitCode = code
        childExited = true
      })
      child.unref()

      // Step 6: wait <= spawnTimeoutMs for endpoint.json matching nonce + live hello
      const waitDeadline = Date.now() + spawnTimeoutMs
      while (Date.now() < waitDeadline) {
        if (childSpawnErr !== null) break
        const ep = readEndpoint(paths)
        if (ep !== null && ep.nonce === nonce) {
          const hello = await probeUdsHello(paths.socketPath, 1_500)
          if (hello !== null && hello.nonce === nonce) {
            clearBackoff(paths)
            return { paths, endpoint: ep, hello, spawned: true }
          }
        }
        if (childExited) {
          if (childExitCode === 0) {
            // Another daemon may have won the socket bind race.
            const raced = await probeDaemon(paths.dbRealpath, opts)
            if (raced.status === 'live') {
              clearBackoff(paths)
              return { paths: raced.paths, endpoint: raced.endpoint, hello: raced.hello, spawned: false }
            }
          }
          break
        }
        await sleepMs(25)
      }

      const reason =
        childSpawnErr !== null
          ? `spawn error: ${(childSpawnErr as Error).message}`
          : childExited
            ? `daemon exited prematurely with code ${String(childExitCode)}`
            : `daemon did not publish endpoint within ${spawnTimeoutMs}ms`
      writeBackoff(paths, reason)
      throw clientError('daemon_unavailable', `failed to start Swarmboard daemon: ${reason}`, {
        hint: `inspect ${paths.logFile} for daemon startup logs`,
        details: { logFile: paths.logFile, reason },
      })
    } finally {
      releaseLock(paths)
    }
  }

  // Final probe if we waited out another starter
  const finalProbe = await probeDaemon(paths.dbRealpath, opts)
  if (finalProbe.status === 'live') {
    return { paths: finalProbe.paths, endpoint: finalProbe.endpoint, hello: finalProbe.hello, spawned: false }
  }
  throw clientError('daemon_unavailable', `timed out waiting for Swarmboard daemon election on ${paths.dbRealpath}`)
}

/**
 * Starts (or ensures) the background daemon for `dbPath`, ignoring any prior backoff window.
 * If `opts.tcp` is requested and an existing daemon does not have TCP enabled yet, calls
 * `POST /_swarm/v1/listen-tcp` to activate it lazily.
 */
export async function startDaemon(
  dbPath: string,
  opts: StartDaemonOptions = {},
): Promise<EnsureDaemonResult> {
  const res = await ensureDaemon(dbPath, { ...opts, ignoreBackoff: true })
  if (opts.tcp !== undefined && opts.tcp !== null && opts.tcp !== false && res.hello.tcp === null) {
    const tcpCfg = opts.tcp === true ? { host: '127.0.0.1', port: 4180 } : opts.tcp
    await udsControlRequest(res.paths.socketPath, 'POST', '/_swarm/v1/listen-tcp', {
      body: {
        ...(tcpCfg.host !== undefined ? { host: tcpCfg.host } : {}),
        ...(tcpCfg.port !== undefined ? { port: tcpCfg.port } : {}),
      },
      timeoutMs: 3_000,
    })
    const refreshed = await probeDaemon(res.paths.dbRealpath, opts)
    if (refreshed.status === 'live') {
      return { paths: refreshed.paths, endpoint: refreshed.endpoint, hello: refreshed.hello, spawned: res.spawned }
    }
  }
  return res
}

export interface StopDaemonOptions extends DaemonPathsOptions {
  readonly timeoutMs?: number
  readonly force?: boolean
  readonly token?: string
  /**
   * Windows pipe only, consulted when `token` is absent: called at most once, and only when a daemon is actually there
   * to retire, for a bearer token (the pipe listener rejects every unauthenticated request, so a tokenless retire is
   * refused and the daemon would only be stopped by a hard kill). Resolve undefined to go on without one.
   */
  readonly mintToken?: () => Promise<string | undefined>
}

export interface StopDaemonResult {
  readonly stopped: boolean
  readonly pid: number | null
  /** Windows pipe only: a daemon holds the pipe but never answered, so it was left running (it is never killed unverified). */
  readonly unresponsive?: boolean
}

/** Unlinks endpoint.json only if it still describes `endpoint` (a newer daemon may have replaced it meanwhile). */
function unlinkEndpointIfUnchanged(paths: DaemonPaths, endpoint: EndpointRecord): void {
  const current = readEndpoint(paths)
  if (current === null || current.nonce !== endpoint.nonce || current.pid !== endpoint.pid) return
  try {
    fs.unlinkSync(paths.endpointFile)
  } catch {
    // best effort
  }
}

/**
 * win32: run dirs under the same run root whose endpoint.json names this very db file (same dev:ino) under ANOTHER
 * boardKey. Older builds keyed the run dir by the caller's path casing, so a daemon they started is invisible to the
 * case-canonical key; this lets `daemon stop`/`status` still reach it. Empty off the pipe transport or with a run dir
 * override (one run dir, one endpoint.json).
 */
function legacyPipeSiblings(paths: DaemonPaths, opts: { readonly runDirOverride?: string }): DaemonPaths[] {
  if (paths.transport !== 'pipe' || opts.runDirOverride !== undefined) return []
  let names: string[]
  try {
    names = fs.readdirSync(nodePath.win32.dirname(paths.runDir))
  } catch {
    return []
  }
  const out: DaemonPaths[] = []
  for (const name of names) {
    if (name === paths.boardKey || !/^[0-9a-f]{20}$/.test(name)) continue
    const candidate = siblingPipePaths(paths, name, paths.dbRealpath)
    if (candidate === null) continue
    const ep = readEndpoint(candidate)
    if (ep === null || ep.db?.dev !== paths.dbDev || ep.db?.ino !== paths.dbIno) continue
    const realpath = typeof ep.db.realpath === 'string' ? ep.db.realpath : paths.dbRealpath
    out.push(siblingPipePaths(paths, name, realpath) ?? candidate)
  }
  return out
}

/** Windows pipe transport: retire every daemon serving this board (current key first, then legacy-keyed ones). */
async function stopPipeDaemons(
  probe: DaemonProbeResult,
  paths: DaemonPaths,
  opts: StopDaemonOptions,
): Promise<StopDaemonResult> {
  let token = opts.token
  let minted = false
  const getToken = async (): Promise<string | undefined> => {
    if (token === undefined && !minted && opts.mintToken !== undefined) {
      minted = true
      token = await opts.mintToken().catch(() => undefined)
    }
    return token
  }
  const results: StopDaemonResult[] = [await stopPipeDaemonAt(probe, opts, getToken)]
  for (const sibling of legacyPipeSiblings(paths, opts)) {
    results.push(await stopPipeDaemonAt(await probeDaemonAt(sibling, opts), opts, getToken))
  }
  return results.find((r) => r.stopped) ?? results.find((r) => r.unresponsive === true) ?? results[0]!
}

async function stopPipeDaemonAt(
  probe: DaemonProbeResult,
  opts: StopDaemonOptions,
  getToken: () => Promise<string | undefined>,
): Promise<StopDaemonResult> {
  if (probe.status === 'absent') return { stopped: false, pid: null }
  const { paths, endpoint } = probe
  const pid = endpoint.pid
  if (probe.status === 'stale') {
    if (probe.unreachable === 'no_listener') {
      // Nothing serves the pipe, so the record is stale whatever process owns its PID now (Windows reuses PIDs fast).
      unlinkEndpointIfUnchanged(paths, endpoint)
      return { stopped: false, pid: null }
    }
    if (!isPidAlive(pid)) {
      // The recorded daemon is gone; whatever holds its pipe now is not ours to stop.
      return { stopped: false, pid: null }
    }
  }

  // Only a hello obtained by this call that names the recorded PID licenses a force-kill. A busy daemon (hello timed
  // out) is asked to retire and given time, but never killed: its PID is unverified.
  const verified = probe.status !== 'stale' && probe.hello.pid === pid
  const token = await getToken()
  await udsControlRequest(paths.socketPath, 'POST', '/_swarm/v1/retire', {
    body: { reason: 'cli-stop' },
    timeoutMs: 2_000,
    ...(token !== undefined ? { token } : {}),
  }).catch(() => {})

  const deadline = Date.now() + (opts.timeoutMs ?? 5_000)
  while (Date.now() < deadline) {
    const h = await probeUdsHelloDetailed(paths.socketPath, 300)
    if (h.kind === 'no_listener' && (!verified || !isPidAlive(pid))) {
      unlinkEndpointIfUnchanged(paths, endpoint)
      return { stopped: true, pid }
    }
    await sleepMs(40)
  }

  if (verified && opts.force !== false && isPidAlive(pid)) {
    // Never kill a PID that a different daemon now answers for.
    const h = await probeUdsHelloDetailed(paths.socketPath, 300)
    if (h.kind !== 'ok' || h.hello.pid === pid) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // ignore ESRCH
      }
      const termDeadline = Date.now() + 2_000
      while (Date.now() < termDeadline && isPidAlive(pid)) {
        await sleepMs(40)
      }
    }
  }

  if (!isPidAlive(pid)) {
    if ((await probeUdsHelloDetailed(paths.socketPath, 300)).kind === 'no_listener') {
      unlinkEndpointIfUnchanged(paths, endpoint)
    }
    return { stopped: true, pid }
  }
  return verified ? { stopped: false, pid } : { stopped: false, pid, unresponsive: true }
}

/**
 * Gracefully retires a running daemon via `POST /_swarm/v1/retire` and waits for exit.
 * On the Windows pipe transport it also retires daemons registered under a legacy (caller-cased) boardKey, force-kills
 * only a PID verified by hello in this call, and unlinks endpoint.json only once the pipe is gone.
 */
export async function stopDaemon(dbPath: string, opts: StopDaemonOptions = {}): Promise<StopDaemonResult> {
  const probe = await probeDaemon(dbPath, opts)
  if (probe.paths !== null && probe.paths.transport === 'pipe') {
    return stopPipeDaemons(probe, probe.paths, opts)
  }
  if (probe.status === 'absent') {
    return { stopped: false, pid: null }
  }
  const pid = probe.endpoint.pid
  if (probe.status === 'stale') {
    // Clean up stale endpoint/socket artifacts if process is dead
    if (!isPidAlive(pid)) {
      try {
        fs.unlinkSync(probe.paths.endpointFile)
      } catch {
        // ignore
      }
      if (probe.paths.transport === 'uds') {
        try {
          fs.unlinkSync(probe.paths.socketPath)
        } catch {
          // ignore
        }
      }
      return { stopped: false, pid: null }
    }
  }

  await udsControlRequest(probe.paths.socketPath, 'POST', '/_swarm/v1/retire', {
    body: { reason: 'cli-stop' },
    timeoutMs: 2_000,
    ...(opts.token !== undefined ? { token: opts.token } : {}),
  }).catch(() => {})

  const deadline = Date.now() + (opts.timeoutMs ?? 5_000)
  while (Date.now() < deadline) {
    if (!isPidAlive(pid) && (await probeUdsHello(probe.paths.socketPath, 300)) === null) {
      return { stopped: true, pid }
    }
    await sleepMs(40)
  }

  if (opts.force !== false && isPidAlive(pid)) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // ignore ESRCH
    }
    const termDeadline = Date.now() + 2_000
    while (Date.now() < termDeadline) {
      if (!isPidAlive(pid)) return { stopped: true, pid }
      await sleepMs(40)
    }
  }

  return { stopped: !isPidAlive(pid), pid }
}

/**
 * Inspects the running daemon status, endpoint metadata, backoff state, and log path.
 */
export async function daemonStatus(
  dbPath: string,
  opts: DaemonPathsOptions & { readonly token?: string } = {},
): Promise<DaemonStatusResult> {
  let probe = await probeDaemon(dbPath, opts)
  if (probe.status !== 'live' && probe.paths !== null && probe.paths.transport === 'pipe') {
    // win32: a daemon an older build keyed by the caller's path casing still serves this board; report it.
    for (const sibling of legacyPipeSiblings(probe.paths, opts)) {
      const siblingProbe = await probeDaemonAt(sibling, opts)
      if (siblingProbe.status === 'live') {
        probe = siblingProbe
        break
      }
    }
  }
  if (probe.status === 'absent') {
    const paths = probe.paths
    return {
      running: false,
      paths,
      endpoint: null,
      hello: null,
      status: null,
      backoff: paths !== null ? readBackoff(paths) : null,
      logFile: paths?.logFile ?? null,
    }
  }
  if (probe.status !== 'live') {
    return {
      running: false,
      paths: probe.paths,
      endpoint: probe.endpoint,
      hello: probe.status === 'stale' ? null : probe.hello,
      status: null,
      backoff: readBackoff(probe.paths),
      logFile: probe.paths.logFile,
    }
  }
  let statusObj: Record<string, unknown> | null = null
  try {
    const res = await udsControlRequest<Record<string, unknown>>(probe.paths.socketPath, 'GET', '/_swarm/v1/status', {
      timeoutMs: 1_500,
      ...(opts.token !== undefined ? { token: opts.token } : {}),
    })
    if (res.status === 200) statusObj = res.data
  } catch {
    // status may require bearer token under authEnforce; hello still confirms live daemon
  }
  return {
    running: true,
    paths: probe.paths,
    endpoint: probe.endpoint,
    hello: probe.hello,
    status: statusObj,
    backoff: readBackoff(probe.paths),
    logFile: probe.paths.logFile,
  }
}
