// Multi-harness lifecycle hook CLI commands: `swarmboard hook <brief|rewake|post-tool|session-end|snippet>`.
// Boundary: thin CLI layer — imports only `../../client/**`, `../args.ts`, `../bridge.ts`, `../output.ts`, Node stdlib.
import type { BoardClient } from '../../client/client.ts'
import { clientError, isBoardError } from '../../client/errors.ts'
import {
  appendHookSessionEvent,
  buildHookBriefSummary,
  buildHookSnippet,
  buildRewakeNotificationsMessage,
  buildRewakeReadyTasksMessage,
  buildSessionScopedHookLines,
  buildSubagentStartContext,
  claimRewakeWaiter,
  extractCliProfileFromToolHook,
  extractEngagedThreadFromToolHook,
  formatHookProtocolOutput,
  HOOK_SNIPPET_HARNESSES,
  isHookSnippetHarness,
  loadHookSessionLog,
  parseHookStdin,
  readHookSessionState,
  resolveHookSessionKey,
  resolveHookStateDir,
  shouldSkipHook,
  suggestSubagentProfile,
  writeHookSessionState,
  type HookSessionLog,
  type HookStdinPayload,
} from '../../client/hooks.ts'
import type { Env } from '../../client/resolve.ts'
import {
  getBoolFlag,
  getStringFlag,
  parseCommandArgs,
  parseDurationSeconds,
} from '../args.ts'
import type { CliBridgeContext, CliHostBridge, CliIo } from '../bridge.ts'
import { EXIT_HOOK_WAKE, EXIT_OK, type Formatter } from '../output.ts'

export interface HookCommandEnv {
  readonly bridge: CliHostBridge
  readonly bridgeCtx: CliBridgeContext
  readonly fmt: Formatter
  readonly io: CliIo
  readonly env: Env
}

async function readOptionalHookStdin(io: CliIo, noStdin: boolean): Promise<HookStdinPayload> {
  if (noStdin || io.stdinIsTTY) return {}
  try {
    const raw = await io.readStdin()
    return parseHookStdin(raw)
  } catch {
    return {}
  }
}

async function withHookClient(
  ctx: HookCommandEnv,
  strict: boolean,
  outcome: 'emitted' | 'woke',
  run: (client: BoardClient) => Promise<number>,
  bridgeCtx: CliBridgeContext = ctx.bridgeCtx,
): Promise<number> {
  let client: BoardClient | undefined
  try {
    client = await ctx.bridge.connect(bridgeCtx)
    return await run(client)
  } catch (err) {
    if (strict || (client && !(isBoardError(err) && err.status === 503))) throw err
    if (ctx.fmt.mode === 'json') ctx.fmt.json({ [outcome]: false, skipped: 'unavailable' })
    return EXIT_OK
  } finally {
    await client?.close()
  }
}

export async function cmdHook(ctx: HookCommandEnv, args: readonly string[]): Promise<number> {
  const sub = args[0]
  if (!sub || sub.startsWith('-')) {
    throw clientError('invalid_request', 'usage: swarmboard hook <brief|rewake|post-tool|subagent-start|session-end|snippet> [options]')
  }
  const subArgs = args.slice(1)

  switch (sub) {
    case 'brief':
      return cmdHookBrief(ctx, subArgs)
    case 'rewake':
    case 'stop':
    case 'idle':
      return cmdHookRewake(ctx, subArgs)
    case 'post-tool':
      return cmdHookPostTool(ctx, subArgs)
    case 'subagent-start':
      return cmdHookSubagentStart(ctx, subArgs)
    case 'session-end':
      return cmdHookSessionEnd(ctx, subArgs)
    case 'snippet':
    case 'config':
      return cmdHookSnippet(ctx, subArgs)
    default:
      throw clientError(
        'invalid_request',
        `unknown hook subcommand "${sub}" (expected brief, rewake, post-tool, subagent-start, session-end, or snippet)`,
      )
  }
}

async function cmdHookBrief(ctx: HookCommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    seed: { kind: 'boolean' },
    session: { kind: 'string' },
    channel: { kind: 'string' },
    urgent: { kind: 'boolean' },
    'default-as': { kind: 'string' },
    antigravity: { kind: 'boolean' },
    'state-dir': { kind: 'string' },
    'include-subagents': { kind: 'boolean' },
    'no-stdin': { kind: 'boolean' },
    strict: { kind: 'boolean' },
  })
  const seed = getBoolFlag(parsed.flags, 'seed') === true
  const explicitSession = getStringFlag(parsed.flags, 'session')
  const channel = getStringFlag(parsed.flags, 'channel')
  const urgent = getBoolFlag(parsed.flags, 'urgent') === true
  const defaultAs = getStringFlag(parsed.flags, 'default-as')
  const stateDir = resolveHookStateDir(ctx.env, getStringFlag(parsed.flags, 'state-dir'))
  const includeSubagents = getBoolFlag(parsed.flags, 'include-subagents') === true
  const noStdin = getBoolFlag(parsed.flags, 'no-stdin') === true
  const strict = getBoolFlag(parsed.flags, 'strict') === true
  const antigravity = getBoolFlag(parsed.flags, 'antigravity') === true

  const payload = await readOptionalHookStdin(ctx.io, noStdin)
  // shortcut: PreInvocation fires before every model call, so check the board on every tenth. Use a daemon push if that is too slow.
  if (antigravity && (payload.invocationNum ?? 0) % 10 !== 0) return EXIT_OK
  const identity = resolveHookIdentity(ctx, defaultAs)
  const skipReason = shouldSkipHook(ctx.env, payload, {
    isStopHook: false,
    includeSubagents,
  })
  if (skipReason !== null) {
    if (ctx.fmt.mode === 'json') ctx.fmt.json({ emitted: false, skipped: skipReason })
    return EXIT_OK
  }

  return withHookClient(ctx, strict, 'emitted', async client => {
    const inbox = await client.agentInbox({
      notificationsLimit: 20,
      tasksLimit: 10,
      includeReadyPool: false,
      ...(urgent ? { urgentOnly: true } : {}),
      ...(channel !== undefined ? { channel } : {}),
    })
    const brief = buildHookBriefSummary(inbox)
    const sessionKey = resolveHookSessionKey(explicitSession, payload, ctx.bridgeCtx.cwd)
    const scopeParts = [client.caps.boardId ?? 'local', inbox.actor, channel ?? '*', urgent ? 'urgent' : 'all', sessionKey]
    const prev = readHookSessionState(stateDir, scopeParts)

    writeHookSessionState(stateDir, scopeParts, {
      fingerprint: brief.fingerprint,
      cursor: brief.cursor,
      updatedAt: new Date().toISOString(),
    })

    if (seed) {
      if (ctx.fmt.mode === 'json') {
        ctx.fmt.json({ seeded: true, emitted: false, ...brief })
      }
      return EXIT_OK
    }

    const unchanged = prev !== null && prev.fingerprint === brief.fingerprint
    if (!brief.hasItems || unchanged || brief.summary === null) {
      if (ctx.fmt.mode === 'json') {
        ctx.fmt.json({
          emitted: false,
          unchanged,
          ...brief,
        })
      }
      return EXIT_OK
    }

    if (antigravity) {
      ctx.io.stdout(`${formatHookProtocolOutput(brief.summary, { antigravity })}\n`)
    } else if (ctx.fmt.mode === 'json') {
      ctx.fmt.json({ emitted: true, unchanged: false, ...brief })
    } else {
      ctx.fmt.line(brief.summary)
    }
    return EXIT_OK
  }, identity.bridgeCtx)
}

async function cmdHookRewake(ctx: HookCommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    timeout: { kind: 'string' },
    channel: { kind: 'string' },
    'ready-channel': { kind: 'string' },
    urgent: { kind: 'boolean' },
    session: { kind: 'string' },
    'default-as': { kind: 'string' },
    'state-dir': { kind: 'string' },
    'allow-reentry': { kind: 'boolean' },
    'include-subagents': { kind: 'boolean' },
    'no-stdin': { kind: 'boolean' },
    strict: { kind: 'boolean' },
  })

  const timeoutS = parseDurationSeconds(getStringFlag(parsed.flags, 'timeout'), 'timeout') ?? 0
  const channel = getStringFlag(parsed.flags, 'channel')
  const readyChannel = getStringFlag(parsed.flags, 'ready-channel')
  const urgent = getBoolFlag(parsed.flags, 'urgent') === true
  const explicitSession = getStringFlag(parsed.flags, 'session')
  const defaultAs = getStringFlag(parsed.flags, 'default-as')
  const stateDir = resolveHookStateDir(ctx.env, getStringFlag(parsed.flags, 'state-dir'))
  const allowReentry = getBoolFlag(parsed.flags, 'allow-reentry') === true
  const includeSubagents = getBoolFlag(parsed.flags, 'include-subagents') === true
  const noStdin = getBoolFlag(parsed.flags, 'no-stdin') === true
  const strict = getBoolFlag(parsed.flags, 'strict') === true

  const payload = await readOptionalHookStdin(ctx.io, noStdin)
  const identity = resolveHookIdentity(ctx, defaultAs)
  const skipReason = shouldSkipHook(ctx.env, payload, {
    isStopHook: true,
    allowReentry,
    includeSubagents,
  })
  if (skipReason !== null) {
    if (ctx.fmt.mode === 'json') ctx.fmt.json({ woke: false, skipped: skipReason })
    return EXIT_OK
  }

  return withHookClient(ctx, strict, 'woke', async client => {
    const me = await client.me()
    const sessionKey = resolveHookSessionKey(explicitSession, payload, ctx.bridgeCtx.cwd)
    const waiterScope = [client.caps.boardId ?? 'local', me.actor, sessionKey]
    // Always claim the waiter slot (even for timeoutS === 0) so a newer hook invocation
    // immediately supersedes any older long-polling waiter for the same session scope.
    const waiter = claimRewakeWaiter(stateDir, waiterScope)

    const abortController = new AbortController()
    const onOuterAbort = () => abortController.abort()
    if (ctx.io.signal) {
      if (ctx.io.signal.aborted) abortController.abort()
      else ctx.io.signal.addEventListener('abort', onOuterAbort, { once: true })
    }

    let superseded = false
    let pollTimer: ReturnType<typeof setInterval> | null = null
    if (timeoutS > 0) {
      pollTimer = setInterval(() => {
        if (waiter.superseded()) {
          superseded = true
          abortController.abort()
        }
      }, 200)
      pollTimer.unref()
    }

    const emitSuperseded = (): number => {
      if (ctx.fmt.mode === 'json') ctx.fmt.json({ woke: false, reason: 'superseded' })
      return EXIT_OK
    }

    const emitNotificationsWake = (page: Awaited<ReturnType<typeof client.notifications.wait>>): number => {
      const wake = buildRewakeNotificationsMessage(page, me.profile)
      if (ctx.fmt.mode === 'json') {
        ctx.fmt.json({
          woke: true,
          reason: 'notifications',
          count: page.notifications.length,
          unread: page.unread,
          urgent: page.urgent,
          cursor: page.cursor,
          senders: wake.senders,
          channels: wake.channels,
          messageIds: wake.messageIds,
          message: wake.message,
        })
      } else {
        ctx.io.stderr(`${wake.message}\n`)
      }
      return EXIT_HOOK_WAKE
    }

    const checkReadyChannel = async (): Promise<number | null> => {
      if (readyChannel === undefined) return null
      // claim --next considers this worker's assignments and its principal's unassigned pool.
      const callOpts = { signal: abortController.signal }
      const [assigned, inbox] = await Promise.all([
        client.tasks.list({ channel: readyChannel, state: 'ready', for: me.actor, owner: me.principal, limit: 10 }, callOpts),
        client.agentInbox({ channel: readyChannel, includeReadyPool: true, tasksLimit: 10, notificationsLimit: 1 }, callOpts),
      ])
      if (superseded || waiter.superseded()) return emitSuperseded()
      const taskIds = [...new Set([...assigned.tasks.map(t => t.message.id), ...inbox.tasks.ready.map(t => t.id)])].slice(0, 10)
      if (taskIds.length === 0) return null
      const msg = buildRewakeReadyTasksMessage(readyChannel, taskIds, me.profile)
      if (ctx.fmt.mode === 'json') {
        ctx.fmt.json({
          woke: true,
          reason: 'ready_tasks',
          channel: readyChannel,
          count: taskIds.length,
          taskIds,
          cursor: inbox.cursor,
          message: msg,
        })
      } else {
        ctx.io.stderr(`${msg}\n`)
      }
      return EXIT_HOOK_WAKE
    }

    const waitQueryBase = {
      unreadOnly: true,
      ...(channel !== undefined ? { channel } : {}),
      ...(urgent ? { priority: 'urgent' as const } : {}),
    }

    try {
      // Check both sources before a long wait. A notification-only wait already returns immediately on unread mail.
      const waits = readyChannel !== undefined && timeoutS > 0 ? [0, timeoutS] : [timeoutS]
      let cursor: string = ''
      for (const wait of waits) {
        const page = await client.notifications.wait({ ...waitQueryBase, wait }, { signal: abortController.signal })
        cursor = page.cursor
        if (superseded || waiter.superseded()) return emitSuperseded()
        if (page.notifications.length > 0) return emitNotificationsWake(page)
        const ready = await checkReadyChannel()
        if (ready !== null) return ready
      }
      if (ctx.fmt.mode === 'json') {
        ctx.fmt.json({ woke: false, reason: 'quiet', cursor })
      }
      return EXIT_OK
    } catch (err) {
      if (superseded || waiter.superseded()) return emitSuperseded()
      throw err
    } finally {
      if (pollTimer !== null) clearInterval(pollTimer)
      if (ctx.io.signal) ctx.io.signal.removeEventListener('abort', onOuterAbort)
    }
  }, identity.bridgeCtx)
}

function resolveHookIdentity(
  ctx: HookCommandEnv,
  defaultAs: string | undefined,
): {
  readonly bridgeCtx: CliBridgeContext
  readonly profile: string
  readonly isWorker: boolean
} {
  const flagAs = typeof ctx.bridgeCtx.flags.as === 'string' ? ctx.bridgeCtx.flags.as.trim() : ''
  const envAgent =
    ctx.env['SWARMBOARD_AGENT']?.trim() ||
    ctx.env['BOARD_PROFILE']?.trim() ||
    ctx.env['FUSION_AGENT_ID']?.trim() ||
    ctx.env['SWARMBOARD_PROFILE']?.trim() ||
    ''
  const fallback = defaultAs?.trim() || ''

  if (flagAs) {
    return {
      bridgeCtx: ctx.bridgeCtx,
      profile: flagAs,
      isWorker: false,
    }
  }
  // Worker profiles are `<agent>-<run>-<n>`. A bare name in the shell, such as `claude`, must not rename another host's lead.
  const envIsWorker = envAgent.includes('-')
  if (envAgent && (envIsWorker || fallback === '')) {
    return {
      bridgeCtx: {
        ...ctx.bridgeCtx,
        flags: { ...ctx.bridgeCtx.flags, as: envAgent },
      },
      profile: envAgent,
      isWorker: envIsWorker,
    }
  }
  if (fallback) {
    return {
      bridgeCtx: {
        ...ctx.bridgeCtx,
        flags: { ...ctx.bridgeCtx.flags, as: fallback },
      },
      profile: fallback,
      isWorker: false,
    }
  }
  return {
    bridgeCtx: ctx.bridgeCtx,
    profile: 'default',
    isWorker: false,
  }
}

type HookIdentity = ReturnType<typeof resolveHookIdentity>

/**
 * Hosts run a subagent's hooks with the lead's configuration. Once the subagent calls `swarmboard --as <worker>`,
 * use that worker for the rest of its hooks so messages from peers reach it while it is still working.
 * The environment cannot identify it: a subagent inherits the lead's.
 */
function followSubagentIdentity(identity: HookIdentity, payload: HookStdinPayload, stateDir: string): HookIdentity {
  if (payload.agentId === undefined) return identity
  const scope = ['subagent', payload.agentId]
  const used = extractCliProfileFromToolHook(payload)
  const named = used !== null && used.toLowerCase() !== identity.profile.toLowerCase()
  if (named) appendHookSessionEvent(stateDir, scope, { sessionId: payload.agentId, profile: used, at: Date.now() })
  const worker = named ? used : loadHookSessionLog(stateDir, scope, Date.now())?.profile
  if (worker === undefined) return { ...identity, isWorker: false }
  return {
    bridgeCtx: { ...identity.bridgeCtx, flags: { ...identity.bridgeCtx.flags, as: worker } },
    profile: worker,
    isWorker: true,
  }
}

async function cmdHookPostTool(ctx: HookCommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    event: { kind: 'string' },
    copilot: { kind: 'boolean' },
    throttle: { kind: 'string' },
    session: { kind: 'string' },
    channel: { kind: 'string' },
    'default-as': { kind: 'string' },
    'state-dir': { kind: 'string' },
    'include-subagents': { kind: 'boolean' },
    'no-stdin': { kind: 'boolean' },
    strict: { kind: 'boolean' },
    'own-only': { kind: 'boolean' },
  })
  const ownOnly = getBoolFlag(parsed.flags, 'own-only') === true
  const eventName = getStringFlag(parsed.flags, 'event')
  const copilot = getBoolFlag(parsed.flags, 'copilot') === true
  const throttleS = parseDurationSeconds(getStringFlag(parsed.flags, 'throttle'), 'throttle') ?? 20
  const throttleMs = Math.round(throttleS * 1000)
  const explicitSession = getStringFlag(parsed.flags, 'session')
  const channel = getStringFlag(parsed.flags, 'channel')
  const defaultAs = getStringFlag(parsed.flags, 'default-as')
  const stateDir = resolveHookStateDir(ctx.env, getStringFlag(parsed.flags, 'state-dir'))
  const includeSubagents = getBoolFlag(parsed.flags, 'include-subagents') === true
  const noStdin = getBoolFlag(parsed.flags, 'no-stdin') === true
  const strict = getBoolFlag(parsed.flags, 'strict') === true
  const protocolMode = copilot || (eventName !== undefined && eventName.trim().length > 0)

  try {
    const payload = await readOptionalHookStdin(ctx.io, noStdin)
    const identity = followSubagentIdentity(resolveHookIdentity(ctx, defaultAs), payload, stateDir)
    const skipReason = shouldSkipHook(ctx.env, payload, {
      isStopHook: false,
      includeSubagents,
      allowNamedSubagent: identity.isWorker,
    })
    if (skipReason !== null) {
      if (ctx.fmt.mode === 'json' && !protocolMode) ctx.fmt.json({ emitted: false, skipped: skipReason })
      return EXIT_OK
    }

    const now = Date.now()
    const profile = identity.profile
    const sessionKey = resolveHookSessionKey(explicitSession, payload, ctx.bridgeCtx.cwd)
    const cwd = payload.cwd ?? ctx.bridgeCtx.cwd
    const scopeParts = [profile, sessionKey]

    const engaged = extractEngagedThreadFromToolHook(payload)
    if (engaged !== null) {
      appendHookSessionEvent(stateDir, scopeParts, {
        sessionId: sessionKey,
        cwd,
        thread: engaged.threadId,
        ...(engaged.asked !== undefined ? { asked: { [engaged.threadId]: engaged.asked } } : {}),
        ended: false,
        at: now,
      })
    }

    const existing = loadHookSessionLog(stateDir, scopeParts, now)
    const hasTrackedThreads = (existing?.threads.length ?? 0) > 0
    if (
      !hasTrackedThreads &&
      existing !== null &&
      existing.lastCheckedMs > 0 &&
      throttleMs > 0 &&
      now - existing.lastCheckedMs < throttleMs
    ) {
      if (ctx.fmt.mode === 'json' && !protocolMode) {
        ctx.fmt.json({ emitted: false, throttled: true })
      }
      return EXIT_OK
    }

    let client: BoardClient | undefined
    try {
      client = await ctx.bridge.connect(identity.bridgeCtx)
      const inbox = await client.agentInbox({
        notificationsLimit: 20,
        tasksLimit: 10,
        includeReadyPool: false,
        ...(channel !== undefined ? { channel } : {}),
      })
      const session: HookSessionLog = existing ?? {
        sessionId: sessionKey,
        cwd,
        threads: [],
        asked: {},
        reported: {},
        noted: {},
        lastCheckedMs: 0,
        ended: false,
      }
      const result = buildSessionScopedHookLines({
        inbox,
        session,
        profile: inbox.profile ?? profile,
        // Named worker subagents own their profile, so surface mentions/asks even when the hook sets --own-only for shared leads.
        ownOnly: ownOnly && !identity.isWorker,
      })

      const delta: Record<string, unknown> = {
        sessionId: sessionKey,
        cwd,
        lastCheckedMs: now,
        ended: false,
        at: now,
      }
      if (result.ownReplies.length > 0) {
        delta['reported'] = Object.fromEntries(result.ownReplies.map(r => [r.messageId, now]))
      }
      if (result.otherNotes.length > 0) {
        delta['noted'] = Object.fromEntries(result.otherNotes.map(n => [n.messageId, now]))
      }
      appendHookSessionEvent(stateDir, scopeParts, delta)

      if (result.text === null) {
        if (ctx.fmt.mode === 'json' && !protocolMode) {
          ctx.fmt.json({ emitted: false, ownReplies: [], otherNotes: [] })
        }
        return EXIT_OK
      }

      if (protocolMode) {
        ctx.io.stdout(
          `${formatHookProtocolOutput(result.text, {
            ...(eventName !== undefined ? { event: eventName } : {}),
            ...(copilot ? { copilot: true } : {}),
          })}\n`,
        )
      } else if (ctx.fmt.mode === 'json') {
        ctx.fmt.json({
          emitted: true,
          ownReplies: result.ownReplies,
          otherNotes: result.otherNotes,
          text: result.text,
        })
      } else {
        ctx.fmt.line(result.text)
      }
      return EXIT_OK
    } finally {
      await client?.close()
    }
  } catch (err) {
    if (strict) throw err
    if (ctx.fmt.mode === 'json' && !protocolMode) ctx.fmt.json({ emitted: false, skipped: 'unavailable' })
    return EXIT_OK
  }
}

async function cmdHookSubagentStart(ctx: HookCommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    event: { kind: 'string' },
    copilot: { kind: 'boolean' },
    antigravity: { kind: 'boolean' },
    channel: { kind: 'string' },
    'default-as': { kind: 'string' },
    'no-stdin': { kind: 'boolean' },
    strict: { kind: 'boolean' },
  })
  const eventName = getStringFlag(parsed.flags, 'event')
  const copilot = getBoolFlag(parsed.flags, 'copilot') === true
  const channel = getStringFlag(parsed.flags, 'channel')
  const defaultAs = getStringFlag(parsed.flags, 'default-as')
  const noStdin = getBoolFlag(parsed.flags, 'no-stdin') === true
  const strict = getBoolFlag(parsed.flags, 'strict') === true
  const antigravity = getBoolFlag(parsed.flags, 'antigravity') === true
  const protocolMode = copilot || antigravity || (eventName !== undefined && eventName.trim().length > 0)

  try {
    const payload = await readOptionalHookStdin(ctx.io, noStdin)
    if (ctx.env['SWARMBOARD_MANAGED']?.trim() === '1') {
      if (ctx.fmt.mode === 'json' && !protocolMode) ctx.fmt.json({ emitted: false, skipped: 'managed' })
      return EXIT_OK
    }

    // Antigravity has no subagent event: its first PreInvocation in a subagent conversation is the start.
    if (antigravity && (payload.agentId === undefined || (payload.invocationNum ?? 0) !== 0)) return EXIT_OK

    const identity = resolveHookIdentity(ctx, defaultAs)
    const teammate = payload.teammateName?.trim()
    const assignedProfile = teammate && /^[A-Za-z][A-Za-z0-9-]{0,31}$/.test(teammate) ? teammate : null
    const profile = assignedProfile ?? suggestSubagentProfile(identity.profile, payload.agentId)

    let inbox: Awaited<ReturnType<BoardClient['agentInbox']>> | null = null
    if (assignedProfile !== null) {
      let client: BoardClient | undefined
      try {
        client = await ctx.bridge.connect({
          ...identity.bridgeCtx,
          flags: { ...identity.bridgeCtx.flags, as: assignedProfile },
        })
        inbox = await client.agentInbox({
          notificationsLimit: 10,
          tasksLimit: 10,
          includeReadyPool: false,
          ...(channel !== undefined ? { channel } : {}),
        })
      } catch (err) {
        if (strict) throw err
        inbox = null
      } finally {
        await client?.close()
      }
    }

    const text = buildSubagentStartContext({ profile, dedicated: assignedProfile !== null, inbox })
    if (protocolMode) {
      ctx.io.stdout(
        `${formatHookProtocolOutput(text, {
          ...(eventName !== undefined ? { event: eventName } : {}),
          ...(copilot ? { copilot: true } : {}),
          ...(antigravity ? { antigravity: true } : {}),
        })}\n`,
      )
    } else if (ctx.fmt.mode === 'json') {
      ctx.fmt.json({
        emitted: true,
        profile,
        dedicated: assignedProfile !== null,
        assignedTasks: inbox?.tasks.assigned.map(t => t.id) ?? [],
        waitingAsks: inbox?.asks?.waiting.map(a => a.id) ?? [],
        text,
      })
    } else {
      ctx.fmt.line(text)
    }
    return EXIT_OK
  } catch (err) {
    if (strict) throw err
    if (ctx.fmt.mode === 'json' && !protocolMode) ctx.fmt.json({ emitted: false, skipped: 'unavailable' })
    return EXIT_OK
  }
}

async function cmdHookSessionEnd(ctx: HookCommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    session: { kind: 'string' },
    'default-as': { kind: 'string' },
    'state-dir': { kind: 'string' },
    'no-stdin': { kind: 'boolean' },
  })
  const explicitSession = getStringFlag(parsed.flags, 'session')
  const defaultAs = getStringFlag(parsed.flags, 'default-as')
  const stateDir = resolveHookStateDir(ctx.env, getStringFlag(parsed.flags, 'state-dir'))
  const noStdin = getBoolFlag(parsed.flags, 'no-stdin') === true

  const payload = await readOptionalHookStdin(ctx.io, noStdin)
  const profile = resolveHookIdentity(ctx, defaultAs).profile
  const sessionKey = resolveHookSessionKey(explicitSession, payload, ctx.bridgeCtx.cwd)
  const cwd = payload.cwd ?? ctx.bridgeCtx.cwd
  const scopeParts = [profile, sessionKey]

  appendHookSessionEvent(stateDir, scopeParts, {
    sessionId: sessionKey,
    cwd,
    ended: true,
    at: Date.now(),
  })

  if (ctx.fmt.mode === 'json') {
    ctx.fmt.json({ ended: true, sessionId: sessionKey })
  }
  return EXIT_OK
}

async function cmdHookSnippet(ctx: HookCommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    channel: { kind: 'string' },
    'ready-channel': { kind: 'string' },
    timeout: { kind: 'string' },
    async: { kind: 'boolean', aliases: ['async-rewake'] },
    'session-scoped': { kind: 'boolean' },
  })
  const rawHarness = parsed.positionals[0]
  if (!isHookSnippetHarness(rawHarness)) {
    throw clientError(
      'invalid_request',
      `usage: swarmboard hook snippet <${HOOK_SNIPPET_HARNESSES.join('|')}> [--as <profile>] [--channel <ch>] [--ready-channel <ch>] [--timeout 0s] [--async] [--session-scoped]`,
    )
  }

  const res = buildHookSnippet({
    harness: rawHarness,
    ...(typeof ctx.bridgeCtx.flags.as === 'string' ? { profile: ctx.bridgeCtx.flags.as } : {}),
    ...(getStringFlag(parsed.flags, 'channel') !== undefined ? { channel: getStringFlag(parsed.flags, 'channel') } : {}),
    ...(getStringFlag(parsed.flags, 'ready-channel') !== undefined
      ? { readyChannel: getStringFlag(parsed.flags, 'ready-channel') }
      : {}),
    ...(getStringFlag(parsed.flags, 'timeout') !== undefined ? { timeout: getStringFlag(parsed.flags, 'timeout') } : {}),
    asyncRewake: getBoolFlag(parsed.flags, 'async') === true,
    sessionScoped: getBoolFlag(parsed.flags, 'session-scoped') === true,
  })

  if (ctx.fmt.mode === 'json') {
    ctx.fmt.json(res)
    return EXIT_OK
  }
  ctx.io.stdout(res.snippet)
  return EXIT_OK
}
