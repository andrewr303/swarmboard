// Auto-wake background watcher (`swarmboard watch`):
// debounced burst coalescing, sliding-window hourly rate cap, ended-session resume detection,
// metadata-only child env vars (zero untrusted board text), and ANSI/OSC-safe output sanitization.
// Boundary: thin client helper — Node stdlib + `./errors.ts` + `./hooks.ts` + type-only `./client.ts` & `../core/public.ts`.
import { spawn } from 'node:child_process'
import type { NotificationView } from '../core/public.ts'
import type { BoardClient } from './client.ts'
import { clientError } from './errors.ts'
import { loadAllHookSessionLogs, type HookSessionLog } from './hooks.ts'

export const WATCH_REASONS = ['dm', 'mention', 'ask', 'answer', 'reply'] as const
export type WatchReason = (typeof WATCH_REASONS)[number]

export function isWatchReason(value: string | undefined): value is WatchReason {
  return value !== undefined && (WATCH_REASONS as readonly string[]).includes(value)
}

export interface WatchConfig {
  readonly on?: readonly WatchReason[]
  readonly channel?: string
  readonly delayS?: number
  readonly maxPerHour?: number
  readonly runCommand?: string
  readonly resumeCommand?: string
  readonly stateDir?: string
  readonly once?: boolean
  readonly dryRun?: boolean
  readonly waitS?: number
}

export interface WatchEvent {
  readonly notificationId: string
  readonly messageId: string
  readonly threadId: string
  readonly reason: WatchReason
  readonly from: string
  readonly channel: string
}

export interface WatchExecutionRequest {
  readonly command: string
  readonly runKind: 'new' | 'resume'
  readonly sessionId?: string
  readonly env: Readonly<Record<string, string>>
  readonly events: readonly WatchEvent[]
}

export interface WatchExecutionResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly timedOut?: boolean
}

export type WatchExecutor = (
  req: WatchExecutionRequest,
  signal?: AbortSignal,
) => Promise<WatchExecutionResult>

export interface WatchTriggerRecord {
  readonly at: number
  readonly runKind: 'new' | 'resume'
  readonly sessionId?: string
  readonly dryRun: boolean
  readonly rateLimited: boolean
  readonly command?: string
  readonly env: Readonly<Record<string, string>>
  readonly events: readonly WatchEvent[]
  readonly exitCode?: number
  readonly output?: string
}

export interface WatchRunSummary {
  readonly profile: string
  readonly cycles: number
  readonly matched: number
  readonly executed: number
  readonly dryRuns: number
  readonly rateLimited: number
  readonly cursor: string
  readonly triggers: readonly WatchTriggerRecord[]
}

const DEFAULT_WATCH_REASONS: readonly WatchReason[] = ['dm', 'mention', 'ask', 'answer']
const HOUR_MS = 3_600_000
const MAX_CHILD_CAPTURE_BYTES = 64 * 1024

/**
 * Strip ANSI CSI/OSC/DCS escape sequences (including OSC 52 clipboard injection)
 * and control characters other than `\n` and `\t`, keeping up to the last `maxChars`
 * characters starting cleanly at a line boundary when possible.
 */
export function sanitizeRunnerOutput(raw: string, maxChars = 2000): string {
  if (maxChars <= 0 || raw.length === 0) return ''

  let text = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  // Strip terminated 7-bit & 8-bit OSC sequences (e.g. OSC 52 clipboard writes, OSC 8 hyperlinks, OSC 0 titles).
  text = text.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
  text = text.replace(/\x9d[\s\S]*?(?:\x07|\x9c|\x1b\\)/g, '')
  // Strip unterminated OSC sequences to end of line.
  text = text.replace(/\x1b\][^\n]*/g, '')
  text = text.replace(/\x9d[^\n]*/g, '')
  // Strip DCS, SOS, PM, APC control strings.
  text = text.replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07|$)/g, '')
  // Strip 7-bit and 8-bit CSI sequences.
  text = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
  text = text.replace(/\x9b[0-?]*[ -/]*[@-~]/g, '')
  // Strip remaining 2-byte ESC sequences and stray ESC bytes.
  text = text.replace(/\x1b[@-Z\\-_]/g, '')
  text = text.replace(/\x1b/g, '')
  // Strip all remaining C0/C1 control characters except \n (\x0a) and \t (\x09).
  text = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')

  if (text.length <= maxChars) return text

  const start = text.length - maxChars
  const tail = text.slice(start)
  if (text[start - 1] === '\n') return tail

  const firstNewline = tail.indexOf('\n')
  if (firstNewline !== -1 && firstNewline + 1 < tail.length) {
    return tail.slice(firstNewline + 1)
  }
  return tail
}

function cleanEnvToken(raw: string): string {
  return raw.replace(/[\x00-\x1f\x7f-\x9f\s]+/g, '').trim()
}

function uniqueJoined(values: Iterable<string>): string {
  const seen = new Set<string>()
  const out: string[] = []
  for (const v of values) {
    const cleaned = cleanEnvToken(v)
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
  }
  return out.join(' ')
}

/**
 * Build strictly metadata-only environment variables for a wake runner child process.
 * Untrusted board message bodies and excerpts are NEVER passed into the environment.
 */
export function buildWatchEnv(
  events: ReadonlyArray<{
    readonly threadId: string
    readonly reason: WatchReason
    readonly from: string
    readonly channel: string
  }>,
  opts: {
    readonly runKind: 'new' | 'resume'
    readonly profile: string
    readonly sessionId?: string
  },
): Readonly<Record<string, string>> {
  const env: Record<string, string> = {
    SWARMBOARD_THREADS: uniqueJoined(events.map(e => e.threadId)),
    SWARMBOARD_REASONS: uniqueJoined(events.map(e => e.reason)),
    SWARMBOARD_CHANNELS: uniqueJoined(events.map(e => e.channel)),
    SWARMBOARD_SENDERS: uniqueJoined(events.map(e => e.from)),
    SWARMBOARD_RUN: opts.runKind,
    SWARMBOARD_PROFILE: cleanEnvToken(opts.profile),
  }
  const cleanSession = opts.sessionId ? cleanEnvToken(opts.sessionId) : ''
  if (cleanSession) {
    env['SWARMBOARD_SESSION'] = cleanSession
  }
  return env
}

/**
 * Map a board notification reason into a watch trigger reason and filter by the active `--on` set.
 */
export function matchWatchReason(
  notif: NotificationView,
  on: ReadonlySet<WatchReason>,
  startedThreads?: ReadonlySet<string>,
): WatchReason | null {
  let mapped: WatchReason | null = null
  switch (notif.reason) {
    case 'dm':
      mapped = 'dm'
      break
    case 'mention':
    case 'group_mention':
      mapped = 'mention'
      break
    case 'attention':
      mapped = 'ask'
      break
    case 'reply': {
      const isStarted =
        startedThreads !== undefined && (startedThreads.has(notif.rootId) || startedThreads.has(notif.thread))
      mapped = isStarted ? 'answer' : 'reply'
      break
    }
    default:
      mapped = null
  }
  return mapped !== null && on.has(mapped) ? mapped : null
}

/** Sliding 1-hour execution rate cap for background wake runners. */
export class HourlyRateCap {
  readonly maxPerHour: number
  readonly #nowMs: () => number
  readonly #runs: number[] = []

  constructor(maxPerHour = 6, nowMs: () => number = () => Date.now()) {
    if (!Number.isInteger(maxPerHour) || maxPerHour < 0) {
      throw clientError('invalid_request', 'maxPerHour must be a non-negative integer')
    }
    this.maxPerHour = maxPerHour
    this.#nowMs = nowMs
  }

  #prune(now: number): void {
    const cutoff = now - HOUR_MS
    while (this.#runs.length > 0 && this.#runs[0]! <= cutoff) {
      this.#runs.shift()
    }
  }

  canRun(): boolean {
    if (this.maxPerHour === 0) return false
    const now = this.#nowMs()
    this.#prune(now)
    return this.#runs.length < this.maxPerHour
  }

  recordRun(at?: number): void {
    const now = at ?? this.#nowMs()
    this.#prune(now)
    this.#runs.push(now)
  }

  remaining(): number {
    if (this.maxPerHour === 0) return 0
    const now = this.#nowMs()
    this.#prune(now)
    return Math.max(0, this.maxPerHour - this.#runs.length)
  }

  nextAvailableMs(): number {
    if (this.maxPerHour === 0) return Number.POSITIVE_INFINITY
    const now = this.#nowMs()
    this.#prune(now)
    if (this.#runs.length < this.maxPerHour) return 0
    const oldest = this.#runs[0]!
    return Math.max(0, oldest + HOUR_MS - now)
  }
}

function formatSenderMeta(byActor: string, byHandle: string | null): string {
  const handle = byHandle ? cleanEnvToken(byHandle) : ''
  if (handle) {
    const slash = handle.lastIndexOf('/')
    const short = slash !== -1 && slash + 1 < handle.length ? handle.slice(slash + 1) : handle
    return `@${short.replace(/^@+/, '')}`
  }
  const actor = cleanEnvToken(byActor)
  if (!actor) return '@peer'
  const plus = actor.lastIndexOf('+')
  if (plus !== -1 && plus + 1 < actor.length) return `@${actor.slice(plus + 1)}`
  const colon = actor.lastIndexOf(':')
  if (colon !== -1 && colon + 1 < actor.length) return `@${actor.slice(colon + 1)}`
  return `@${actor}`
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise<void>(resolve => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function defaultSpawnExecutor(
  req: WatchExecutionRequest,
  signal?: AbortSignal,
): Promise<WatchExecutionResult> {
  return new Promise<WatchExecutionResult>((resolve, reject) => {
    const child = spawn(req.command, {
      shell: true,
      env: { ...process.env, ...req.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false

    const appendChunk = (chunks: Buffer[], currentBytes: number, chunk: Buffer): number => {
      if (currentBytes >= MAX_CHILD_CAPTURE_BYTES) return currentBytes
      const remaining = MAX_CHILD_CAPTURE_BYTES - currentBytes
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      chunks.push(slice)
      return currentBytes + slice.length
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes = appendChunk(stdoutChunks, stdoutBytes, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes = appendChunk(stderrChunks, stderrBytes, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })

    const onAbort = (): void => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore if already exited
      }
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort)
    }

    child.once('error', err => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    })

    child.once('close', code => {
      if (settled) return
      settled = true
      cleanup()
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      })
    })
  })
}

function collectStartedThreads(logs: readonly HookSessionLog[]): Set<string> {
  const out = new Set<string>()
  for (const log of logs) {
    for (const threadId of log.threads) out.add(threadId)
  }
  return out
}

function findResumableSession(
  logs: readonly HookSessionLog[],
  events: readonly WatchEvent[],
): HookSessionLog | null {
  const waitingThreads = new Set(events.map(e => e.threadId))
  let best: HookSessionLog | null = null
  for (const log of logs) {
    if (!log.ended || !log.sessionId) continue
    if (!log.threads.some(t => waitingThreads.has(t))) continue
    if (best === null || log.lastCheckedMs > best.lastCheckedMs) {
      best = log
    }
  }
  return best
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const rec = err as { name?: unknown; code?: unknown }
  return rec.name === 'AbortError' || rec.code === 'ABORT_ERR' || rec.code === 'aborted'
}

/**
 * Run the auto-wake notification watch loop (or a single cycle when `config.once === true`).
 */
export async function runWatchCycle(
  client: BoardClient,
  config: WatchConfig,
  opts?: {
    readonly executor?: WatchExecutor
    readonly now?: () => number
    readonly sleep?: (ms: number) => Promise<void>
    readonly signal?: AbortSignal
    readonly log?: (line: string) => void
  },
): Promise<WatchRunSummary> {
  const onReasons = config.on && config.on.length > 0 ? config.on : DEFAULT_WATCH_REASONS
  const onSet = new Set<WatchReason>(onReasons)
  const delayS = config.delayS ?? 20
  const maxPerHour = config.maxPerHour ?? 6
  const waitS = config.waitS ?? (config.once ? 0 : 25)
  const dryRun = config.dryRun === true
  const now = opts?.now ?? (() => Date.now())
  const sleep = opts?.sleep ?? ((ms: number) => abortableSleep(ms, opts?.signal))
  const signal = opts?.signal
  const log = opts?.log
  const callOpts = signal ? { signal } : undefined

  if (!Number.isFinite(delayS) || delayS < 0) {
    throw clientError('invalid_request', 'delayS must be a non-negative number')
  }
  if (!Number.isFinite(waitS) || waitS < 0) {
    throw clientError('invalid_request', 'waitS must be a non-negative number')
  }

  const cap = new HourlyRateCap(maxPerHour, now)
  const me = await client.me(callOpts)
  const profile = me.profile ?? me.handle ?? me.actor

  let cycles = 0
  let matchedTotal = 0
  let executedTotal = 0
  let dryRunsTotal = 0
  let rateLimitedTotal = 0
  let cursor = ''
  const seenNotifIds = new Set<string>()
  const triggers: WatchTriggerRecord[] = []

  const extractMatchingEvents = (
    notifications: readonly NotificationView[],
    startedThreads: ReadonlySet<string>,
  ): WatchEvent[] => {
    const out: WatchEvent[] = []
    for (const n of notifications) {
      if (n.ackedAt !== null || seenNotifIds.has(n.id)) continue
      const reason = matchWatchReason(n, onSet, startedThreads)
      if (!reason) continue
      seenNotifIds.add(n.id)
      out.push({
        notificationId: n.id,
        messageId: n.messageId,
        threadId: n.rootId || n.messageId,
        reason,
        from: formatSenderMeta(n.byActor, n.byHandle),
        channel: n.channel,
      })
    }
    return out
  }

  while (!signal?.aborted) {
    cycles += 1
    const sessionLogs = config.stateDir ? loadAllHookSessionLogs(config.stateDir, now(), { profile }) : []
    const startedThreads = collectStartedThreads(sessionLogs)

    let page
    try {
      page = await client.notifications.wait(
        {
          unreadOnly: true,
          ...(config.channel !== undefined ? { channel: config.channel } : {}),
          ...(cursor ? { after: cursor } : {}),
          wait: waitS,
        },
        callOpts,
      )
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) break
      throw err
    }

    if (page.cursor) cursor = page.cursor
    const burstEvents = extractMatchingEvents(page.notifications, startedThreads)

    if (burstEvents.length === 0) {
      if (config.once) break
      continue
    }

    // Debounce burst arrivals and drain any notifications received during the delay window.
    if (delayS > 0 && !signal?.aborted) {
      await sleep(Math.round(delayS * 1000))
      if (!signal?.aborted) {
        try {
          const drain = await client.notifications.wait(
            {
              unreadOnly: true,
              ...(config.channel !== undefined ? { channel: config.channel } : {}),
              ...(cursor ? { after: cursor } : {}),
              wait: 0,
            },
            callOpts,
          )
          if (drain.cursor) cursor = drain.cursor
          const refreshedLogs = config.stateDir
            ? loadAllHookSessionLogs(config.stateDir, now(), { profile })
            : sessionLogs
          const extra = extractMatchingEvents(drain.notifications, collectStartedThreads(refreshedLogs))
          burstEvents.push(...extra)
        } catch (err) {
          if (signal?.aborted || isAbortError(err)) break
          throw err
        }
      }
    }

    matchedTotal += burstEvents.length

    const latestLogs = config.stateDir
      ? loadAllHookSessionLogs(config.stateDir, now(), { profile })
      : sessionLogs
    const resumable = findResumableSession(latestLogs, burstEvents)
    const runKind: 'new' | 'resume' = resumable ? 'resume' : 'new'
    const sessionId = resumable?.sessionId
    const command =
      runKind === 'resume' ? (config.resumeCommand ?? config.runCommand) : config.runCommand
    const env = buildWatchEnv(burstEvents, {
      runKind,
      profile,
      ...(sessionId !== undefined ? { sessionId } : {}),
    })

    const triggerAt = now()

    if (!cap.canRun()) {
      rateLimitedTotal += 1
      triggers.push({
        at: triggerAt,
        runKind,
        ...(sessionId !== undefined ? { sessionId } : {}),
        dryRun,
        rateLimited: true,
        ...(command !== undefined ? { command } : {}),
        env,
        events: burstEvents,
      })
      log?.(
        `[watch] rate-limited (${maxPerHour}/hr cap; next in ${Math.ceil(cap.nextAvailableMs() / 1000)}s) threads=${env['SWARMBOARD_THREADS']} reasons=${env['SWARMBOARD_REASONS']}`,
      )
      if (config.once) break
      continue
    }

    if (dryRun) {
      dryRunsTotal += 1
      triggers.push({
        at: triggerAt,
        runKind,
        ...(sessionId !== undefined ? { sessionId } : {}),
        dryRun: true,
        rateLimited: false,
        ...(command !== undefined ? { command } : {}),
        env,
        events: burstEvents,
      })
      log?.(
        `[watch] dry-run kind=${runKind}${sessionId ? ` session=${sessionId}` : ''} threads=${env['SWARMBOARD_THREADS']} reasons=${env['SWARMBOARD_REASONS']} senders=${env['SWARMBOARD_SENDERS']}`,
      )
      if (config.once) break
      continue
    }

    const runner = opts?.executor ?? (command !== undefined ? defaultSpawnExecutor : null)
    if (runner) {
      const execResult = await runner(
        {
          command: command ?? '',
          runKind,
          ...(sessionId !== undefined ? { sessionId } : {}),
          env,
          events: burstEvents,
        },
        signal,
      )
      cap.recordRun(now())
      executedTotal += 1
      const combined = [execResult.stdout, execResult.stderr].filter(s => s.length > 0).join('\n')
      const sanitized = sanitizeRunnerOutput(combined)
      triggers.push({
        at: triggerAt,
        runKind,
        ...(sessionId !== undefined ? { sessionId } : {}),
        dryRun: false,
        rateLimited: false,
        ...(command !== undefined ? { command } : {}),
        env,
        events: burstEvents,
        exitCode: execResult.exitCode,
        output: sanitized,
      })
      log?.(
        `[watch] ran kind=${runKind}${sessionId ? ` session=${sessionId}` : ''} exit=${execResult.exitCode} threads=${env['SWARMBOARD_THREADS']} reasons=${env['SWARMBOARD_REASONS']}`,
      )
      if (sanitized.length > 0) log?.(sanitized)
    } else {
      triggers.push({
        at: triggerAt,
        runKind,
        ...(sessionId !== undefined ? { sessionId } : {}),
        dryRun: false,
        rateLimited: false,
        env,
        events: burstEvents,
      })
      log?.(
        `[watch] matched kind=${runKind}${sessionId ? ` session=${sessionId}` : ''} threads=${env['SWARMBOARD_THREADS']} reasons=${env['SWARMBOARD_REASONS']} senders=${env['SWARMBOARD_SENDERS']}`,
      )
    }

    if (config.once) break
  }

  return {
    profile,
    cycles,
    matched: matchedTotal,
    executed: executedTotal,
    dryRuns: dryRunsTotal,
    rateLimited: rateLimitedTotal,
    cursor,
    triggers,
  }
}
