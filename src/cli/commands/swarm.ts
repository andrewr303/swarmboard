// Multi-harness swarm CLI commands: `swarmboard swarm <init|brief|status>`.
// Boundary: thin CLI layer — imports only `../../client/**`, `../args.ts`, `../bridge.ts`, `../output.ts`.
import { clientError } from '../../client/errors.ts'
import { formatPresenceLine } from '../../client/format.ts'
import {
  broadcastSwarmUpdate,
  buildSwarmBriefs,
  buildWorkerProfiles,
  getSwarmStatus,
  initSwarmRun,
  isSwarmHarness,
  SWARM_BRIEF_FORMATS,
  SWARM_HARNESSES,
  syncSwarmRun,
  type SwarmHarness,
} from '../../client/swarm.ts'
import type { HandoffKind } from '../../client/handoff.ts'
import {
  canonicalTaskKey,
  getBoolFlag,
  getStringFlag,
  getStringListFlag,
  looksLikeMessageRef,
  parseCommandArgs,
  parseIntFlag,
  splitCsvValues,
} from '../args.ts'
import type { CliBridgeContext, CliHostBridge, CliIo } from '../bridge.ts'
import { EXIT_OK, type Formatter } from '../output.ts'

export interface SwarmCommandEnv {
  readonly bridge: CliHostBridge
  readonly bridgeCtx: CliBridgeContext
  readonly fmt: Formatter
  readonly io: CliIo
}

function splitCsvPreservingGroups(values: readonly string[]): string[] {
  const out: string[] = []
  for (const raw of values) {
    let depth = 0
    let start = 0
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]!
      if (ch === '(' || ch === '[' || ch === '{') depth += 1
      else if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) depth -= 1
      else if (ch === ',' && depth === 0) {
        const piece = raw.slice(start, i).trim()
        if (piece !== '') out.push(piece)
        start = i + 1
      }
    }
    const tail = raw.slice(start).trim()
    if (tail !== '') out.push(tail)
  }
  return out
}

function parseHarnessFlag(raw: string | undefined): SwarmHarness {
  if (raw === undefined) return 'mixed'
  if (!isSwarmHarness(raw)) {
    throw clientError(
      'invalid_request',
      `--harness must be one of ${SWARM_HARNESSES.join(', ')} (got "${raw}")`,
    )
  }
  return raw
}

export async function cmdSwarm(ctx: SwarmCommandEnv, args: readonly string[]): Promise<number> {
  const sub = args[0]
  if (!sub || sub.startsWith('-')) {
    throw clientError('invalid_request', 'usage: swarmboard swarm <init|brief|status|sync|broadcast> <run-id> [options]')
  }
  const subArgs = args.slice(1)

  switch (sub) {
    case 'init':
      return cmdSwarmInit(ctx, subArgs)
    case 'brief':
      return cmdSwarmBrief(ctx, subArgs)
    case 'status':
      return cmdSwarmStatus(ctx, subArgs)
    case 'sync':
    case 'pulse':
      return cmdSwarmSync(ctx, subArgs)
    case 'broadcast':
    case 'announce':
      return cmdSwarmBroadcast(ctx, subArgs)
    default:
      throw clientError(
        'invalid_request',
        `unknown swarm subcommand "${sub}" (expected init, brief, status, sync, or broadcast)`,
      )
  }
}

async function cmdSwarmInit(ctx: SwarmCommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    harness: { kind: 'string' },
    workers: { kind: 'string', short: 'w' },
    prefix: { kind: 'string' },
    lead: { kind: 'string' },
    repo: { kind: 'string' },
    topic: { kind: 'string' },
    blind: { kind: 'boolean' },
    kickoff: { kind: 'boolean' },
    'skill-path': { kind: 'string' },
  })
  const runId = parsed.positionals[0]
  if (!runId) {
    throw clientError(
      'invalid_request',
      'usage: swarmboard swarm init <run-id> [--harness <h>] [--workers N] [--prefix <p>] [--lead <p>] [--repo <slug>] [--topic <t>] [--blind] [--kickoff]',
    )
  }

  const harness = parseHarnessFlag(getStringFlag(parsed.flags, 'harness'))
  const workersCount = parseIntFlag(getStringFlag(parsed.flags, 'workers'), 'workers', { min: 1, max: 64 })
  const prefix = getStringFlag(parsed.flags, 'prefix')
  const lead = getStringFlag(parsed.flags, 'lead')
  const repo = getStringFlag(parsed.flags, 'repo')
  const topic = getStringFlag(parsed.flags, 'topic')
  const blind = getBoolFlag(parsed.flags, 'blind') === true
  const kickoff = getBoolFlag(parsed.flags, 'kickoff') === true
  const skillPath = getStringFlag(parsed.flags, 'skill-path')

  const client = await ctx.bridge.connect(ctx.bridgeCtx)
  try {
    const result = await initSwarmRun(
      client,
      {
        runId,
        harness,
        ...(workersCount !== undefined ? { workersCount } : {}),
        ...(prefix !== undefined ? { prefix } : {}),
        ...(lead !== undefined ? { lead } : {}),
        ...(repo !== undefined ? { repo } : {}),
        ...(topic !== undefined ? { topic } : {}),
        blind,
        kickoff,
        ...(skillPath !== undefined ? { skillPath } : {}),
      },
      ctx.io.signal ? { signal: ctx.io.signal } : undefined,
    )

    if (ctx.fmt.mode === 'json') {
      ctx.fmt.json(result)
      return EXIT_OK
    }

    ctx.fmt.line(
      `Swarm "${result.runId}" ready (${result.harnessLabel}) — group @${result.group} [${result.groupStatus}]`,
    )
    ctx.fmt.line(
      `Channels: #${result.channels.general}, #${result.channels.work}, #${result.channels.log} (created=${result.channelsCreated.length} existing=${result.channelsExisting.length})`,
    )
    ctx.fmt.line(`Lead: @${result.lead} | Workers: ${result.workers.map(w => `@${w}`).join(', ')}`)
    if (result.kickoffMessageId) ctx.fmt.line(`Kickoff pinned: #${result.kickoffMessageId}`)
    ctx.fmt.line('')
    ctx.fmt.line(result.leadBrief)
    ctx.fmt.line('')
    ctx.fmt.line(result.workerTemplate)
    return EXIT_OK
  } finally {
    await client.close()
  }
}

async function cmdSwarmBrief(ctx: SwarmCommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    harness: { kind: 'string' },
    worker: { kind: 'string' },
    workers: { kind: 'string', short: 'w' },
    prefix: { kind: 'string' },
    lead: { kind: 'string' },
    task: { kind: 'string[]' },
    peers: { kind: 'string[]' },
    topic: { kind: 'string' },
    blind: { kind: 'boolean' },
    'skill-path': { kind: 'string' },
    role: { kind: 'string' },
    format: { kind: 'string' },
    owns: { kind: 'string[]' },
    contract: { kind: 'string' },
  })
  const runId = parsed.positionals[0]
  if (!runId) {
    throw clientError(
      'invalid_request',
      'usage: swarmboard swarm brief <run-id> [--harness <h>] [--worker <p> | --workers N] [--lead <p>] [--task <id>] [--peers a,b] [--topic <t>] [--owns <a,b>] [--contract <text>] [--blind] [--role lead|worker|all]',
    )
  }

  const format = getStringFlag(parsed.flags, 'format') ?? (ctx.fmt.mode === 'json' ? 'json' : 'text')
  if (!SWARM_BRIEF_FORMATS.some(value => value === format)) {
    throw clientError('invalid_request', `--format must be one of ${SWARM_BRIEF_FORMATS.join(', ')}`)
  }
  if (ctx.fmt.mode === 'json' && format !== 'json' && format !== 'andrewcode-json') {
    throw clientError('invalid_request', '--json requires a JSON output format')
  }
  const nativeHarness = { 'codex-toml': 'codex', 'claude-agent': 'claude-teams', 'andrewcode-json': 'andrewcode-swarm' } as const
  const harness = parseHarnessFlag(getStringFlag(parsed.flags, 'harness') ?? (
    format === 'codex-toml' || format === 'claude-agent' || format === 'andrewcode-json' ? nativeHarness[format] : undefined
  ))
  const worker = getStringFlag(parsed.flags, 'worker')?.replace(/^@/, '')
  const workersCount = parseIntFlag(getStringFlag(parsed.flags, 'workers'), 'workers', { min: 1, max: 64 })
  const prefix = getStringFlag(parsed.flags, 'prefix')
  const lead = getStringFlag(parsed.flags, 'lead') ?? (typeof ctx.bridgeCtx.flags.as === 'string' ? ctx.bridgeCtx.flags.as : undefined)
  if (worker !== undefined && (workersCount !== undefined || prefix !== undefined)) {
    throw clientError('invalid_request', 'choose --worker for a named worker or --workers and --prefix for generated profiles')
  }
  const taskIds = getStringListFlag(parsed.flags, 'task').map(ref => {
    if (!looksLikeMessageRef(ref)) throw clientError('invalid_request', `invalid --task reference "${ref}"`)
    return canonicalTaskKey(ref)
  })
  const peers = splitCsvValues(getStringListFlag(parsed.flags, 'peers'))
  const owns = splitCsvPreservingGroups(getStringListFlag(parsed.flags, 'owns'))
  const contract = getStringFlag(parsed.flags, 'contract')
  const topic = getStringFlag(parsed.flags, 'topic')
  const blind = getBoolFlag(parsed.flags, 'blind') === true
  const skillPath = getStringFlag(parsed.flags, 'skill-path')
  const roleFile = format === 'codex-toml' || format === 'claude-agent'
  const role = getStringFlag(parsed.flags, 'role') ?? (worker || roleFile || format === 'andrewcode-json' ? 'worker' : 'all')
  if (role !== 'lead' && role !== 'worker' && role !== 'all') {
    throw clientError('invalid_request', '--role must be "lead", "worker", or "all"')
  }

  const workersList = worker !== undefined ? [worker] : buildWorkerProfiles(
    runId, harness, workersCount ?? (roleFile && role === 'worker' ? 1 : 3), prefix,
  )
  if (roleFile && (role === 'all' || (role === 'worker' && workersList.length !== 1))) {
    throw clientError('invalid_request', 'an agent definition describes one role: use --worker <profile> or --role lead')
  }
  if (format === 'andrewcode-json') {
    if (workersList.length < 2 || role !== 'worker') {
      throw clientError('invalid_request', 'AgentSwarm requires at least two worker items')
    }
    if (taskIds.length > 0 && new Set(taskIds).size !== workersList.length) {
      throw clientError('invalid_request', 'assign a distinct --task to each AgentSwarm worker or omit --task for a shared queue')
    }
  }

  const bundle = buildSwarmBriefs({
    runId,
    harness,
    ...(lead !== undefined ? { lead } : {}),
    workers: workersList,
    taskIds,
    ...(peers.length > 0 ? { peers } : {}),
    ...(owns.length > 0 ? { owns } : {}),
    ...(contract !== undefined ? { contract } : {}),
    ...(topic !== undefined ? { topic } : {}),
    blind,
    ...(skillPath !== undefined ? { skillPath } : {}),
  })

  if (format === 'andrewcode-json') {
    ctx.fmt.json({
      description: topic?.trim() || `Swarmboard run ${bundle.runId}`,
      prompt_template: '{{item}}',
      items: bundle.workerBriefs.map(item => item.brief),
    })
    return EXIT_OK
  }
  if (roleFile) {
    const profile = role === 'lead' ? bundle.lead : workersList[0]!
    const instructions = role === 'lead' ? bundle.leadBrief : bundle.workerBriefs[0]!.brief
    const name = JSON.stringify(profile.toLowerCase())
    const description = JSON.stringify(`Swarmboard ${role} for run ${bundle.runId} (@${profile}).`)
    if (format === 'codex-toml') {
      // TOML basic strings accept JSON escapes, but also require DEL to be escaped.
      const quoted = JSON.stringify(instructions.toWellFormed()).replaceAll('\u007f', '\\u007f')
      ctx.fmt.line(`name = ${name}\ndescription = ${description}\ndeveloper_instructions = ${quoted}`)
    } else {
      ctx.fmt.line(`---\nname: ${name}\ndescription: ${description}\n---\n\n${instructions}`)
    }
    return EXIT_OK
  }
  if (format === 'json') {
    ctx.fmt.json(bundle)
    return EXIT_OK
  }

  if (role !== 'worker') ctx.fmt.line(bundle.leadBrief)
  if (role === 'all') ctx.fmt.line('')
  if (role !== 'lead') {
    ctx.fmt.line(worker || taskIds.length > 1 ? bundle.workerBriefs.map(item => item.brief).join('\n\n') : bundle.workerTemplate)
  }
  return EXIT_OK
}

async function cmdSwarmStatus(ctx: SwarmCommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    limit: { kind: 'string', short: 'n' },
    repo: { kind: 'string' },
    channel: { kind: 'string' },
  })
  const runId = parsed.positionals[0]
  if (!runId) {
    throw clientError('invalid_request', 'usage: swarmboard swarm status <run-id> [--repo <slug> | --channel <path>] [--limit N]')
  }
  const limit = parseIntFlag(getStringFlag(parsed.flags, 'limit'), 'limit', { min: 1, max: 100 })

  const client = await ctx.bridge.connect(ctx.bridgeCtx)
  try {
    const status = await getSwarmStatus(
      client,
      runId,
      { limit, repo: getStringFlag(parsed.flags, 'repo'), channel: getStringFlag(parsed.flags, 'channel') },
      ctx.io.signal ? { signal: ctx.io.signal } : undefined,
    )

    if (ctx.fmt.mode === 'json') {
      ctx.fmt.json(status)
      return EXIT_OK
    }

    const progressRows = status.progress.view === 'progress' ? status.progress.rows : []
    const blockers = status.blockers.view === 'blockers' ? status.blockers.rows : []
    const unanswered = status.unanswered.view === 'unanswered' ? status.unanswered.rows : []

    ctx.fmt.line(
      `Swarm "${status.runId}" — group @${status.group.handle} (${status.group.exists ? `${status.group.members.length} members` : 'not created'}) | online=${status.onlinePeers.length}`,
    )
    if (progressRows.length > 0) {
      const totals = { total: 0, ready: 0, claimed: 0, blocked: 0, waiting: 0, completed: 0, failed: 0, canceled: 0 }
      for (const row of progressRows) {
        totals.total += Number(row['total'] ?? 0)
        totals.ready += Number(row['ready'] ?? 0)
        totals.claimed += Number(row['claimed'] ?? 0)
        totals.blocked += Number(row['blocked'] ?? 0)
        totals.waiting += Number(row['waiting'] ?? 0)
        totals.completed += Number(row['completed'] ?? 0)
        totals.failed += Number(row['failed'] ?? 0)
        totals.canceled += Number(row['canceled'] ?? 0)
      }
      ctx.fmt.line(
        `Tasks (#${status.channels.work}): total=${totals.total} ready=${totals.ready} claimed=${totals.claimed} blocked=${totals.blocked} waiting=${totals.waiting} completed=${totals.completed} failed=${totals.failed}${totals.canceled > 0 ? ` canceled=${totals.canceled}` : ''}`,
      )
      if (progressRows.length > 1) {
        for (const row of progressRows) {
          ctx.fmt.line(
            `  phase[${String(row['phase'] ?? 'Unassigned')}]: total=${Number(row['total'] ?? 0)} ready=${Number(row['ready'] ?? 0)} claimed=${Number(row['claimed'] ?? 0)} blocked=${Number(row['blocked'] ?? 0)} completed=${Number(row['completed'] ?? 0)}`,
          )
        }
      }
    } else {
      ctx.fmt.line(`Tasks (#${status.channels.work}): none`)
    }
    if (status.progress.coverage.truncated || status.progress.coverage.rowsTruncated) {
      ctx.fmt.line('Partial task totals: the report reached its scan or phase limit.')
    }
    if (blockers.length > 0) {
      ctx.fmt.line(`Blockers (${blockers.length}):`)
      for (const b of blockers) {
        const waitingDeps = Number(b['waitingDependents'] ?? 0)
        const depNote = waitingDeps > 0 ? ` (blocks ${status.blockers.coverage.truncated ? 'at least ' : ''}${waitingDeps} waiting)` : ''
        const str = (key: string) => (typeof b[key] === 'string' && b[key] ? (b[key] as string) : undefined)
        // Ready/claimed holders carry no block kind or reason; show their state and task text instead.
        const kind = str('kind') ?? str('state') ?? 'blocked'
        const reason = str('reason') ?? str('text') ?? '(no reason)'
        ctx.fmt.line(`  #${String(b['id'] ?? '?')} [${kind}]${depNote}: ${reason}`)
      }
    }
    if (unanswered.length > 0) {
      ctx.fmt.line(`Unanswered threads in #${status.channels.general} (${unanswered.length}):`)
      for (const u of unanswered) {
        ctx.fmt.line(`  #${String(u['id'] ?? '?')} by=${String(u['actor'] ?? u['by'] ?? '?')}: ${String(u['text'] ?? '')}`)
      }
    }
    if (status.onlinePeers.length > 0) {
      ctx.fmt.line('Online peers:')
      for (const p of status.onlinePeers) {
        ctx.fmt.line(`  ${formatPresenceLine(p)}`)
      }
    }
    return EXIT_OK
  } finally {
    await client.close()
  }
}

const VALID_BROADCAST_KINDS: ReadonlySet<string> = new Set(['status', 'decision', 'todo', 'result'])

async function cmdSwarmSync(ctx: SwarmCommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    repo: { kind: 'string' },
    channel: { kind: 'string' },
    after: { kind: 'string' },
    limit: { kind: 'string', short: 'n' },
    'max-tokens': { kind: 'string', aliases: ['budget'] },
  })
  const runId = parsed.positionals[0]
  if (!runId) {
    throw clientError(
      'invalid_request',
      'usage: swarmboard swarm sync <run-id> [--repo <slug> | --channel <path>] [--after <cursor>] [--max-tokens N]',
    )
  }
  const limit = parseIntFlag(getStringFlag(parsed.flags, 'limit'), 'limit', { min: 1, max: 50 })
  const maxTokens = parseIntFlag(getStringFlag(parsed.flags, 'max-tokens'), 'max-tokens', { min: 200, max: 16_000 })
  const after = getStringFlag(parsed.flags, 'after')
  const repo = getStringFlag(parsed.flags, 'repo')
  const channel = getStringFlag(parsed.flags, 'channel')

  const client = await ctx.bridge.connect(ctx.bridgeCtx)
  try {
    const report = await syncSwarmRun(
      client,
      runId,
      {
        ...(repo !== undefined ? { repo } : {}),
        ...(channel !== undefined ? { channel } : {}),
        ...(after !== undefined ? { after } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
      },
      ctx.io.signal ? { signal: ctx.io.signal } : undefined,
    )

    if (ctx.fmt.mode === 'json') {
      ctx.fmt.json(report)
      return EXIT_OK
    }

    const who = report.profile ? `@${report.profile}` : report.actor
    ctx.fmt.line(
      `Swarm sync "${report.runId}" (${who}) asks=${report.waitingAsks.length} unread=${report.notifications.length} myTasks=${report.myTasks.length} ready=${report.readyTasks.length} updates=${report.peerUpdates.length} peers=${report.onlinePeers.length} cursor=${report.cursor}`,
    )
    for (const a of report.waitingAsks) {
      ctx.fmt.line(`  ask #${a.id} [${a.kind}${a.stopped ? ' STOPPED' : ''}] [#${a.channel}] by @${a.by}: ${a.excerpt}`)
    }
    for (const n of report.notifications) {
      ctx.fmt.line(`  n#${n.id} [${n.reason}] [#${n.channel}] #${n.messageId} ${n.by}: ${n.excerpt}`)
    }
    for (const t of report.myTasks) {
      ctx.fmt.line(`  [mine:${t.state}] #${t.id} [#${t.channel}] (${t.replies}r): ${t.text}`)
    }
    for (const u of report.peerUpdates) {
      ctx.fmt.line(`  [${u.kind}] #${u.id} [#${u.channel}] ${u.by}: ${u.text}`)
    }
    for (const t of report.readyTasks) {
      ctx.fmt.line(`  [ready] #${t.id} [#${t.channel}]: ${t.text}`)
    }
    if (report.onlinePeers.length > 0) {
      ctx.fmt.line(
        `  peers: ${report.onlinePeers.map(p => `@${p.handle}(${p.status}${p.taskId ? ` #${p.taskId}` : ''})`).join(', ')}`,
      )
    }
    if (report.omitted > 0) {
      ctx.fmt.line(`(${report.omitted} more items omitted to fit token budget)`)
    }
    return EXIT_OK
  } finally {
    await client.close()
  }
}

async function cmdSwarmBroadcast(ctx: SwarmCommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    to: { kind: 'string[]' },
    kind: { kind: 'string' },
    urgent: { kind: 'boolean' },
    repo: { kind: 'string' },
    channel: { kind: 'string' },
    id: { kind: 'string', aliases: ['idempotency-key'] },
  })
  const runId = parsed.positionals[0]
  const text = parsed.positionals.slice(1).join(' ').trim()
  if (!runId || !text) {
    throw clientError(
      'invalid_request',
      'usage: swarmboard swarm broadcast <run-id> "<text>" [--to <peer,...>] [--kind status|decision|todo|result] [--urgent] [--repo <slug>]',
    )
  }
  const rawKind = getStringFlag(parsed.flags, 'kind')
  if (rawKind !== undefined && !VALID_BROADCAST_KINDS.has(rawKind)) {
    throw clientError('invalid_request', `--kind must be one of status, decision, todo, result (got "${rawKind}")`)
  }
  const to = splitCsvValues(getStringListFlag(parsed.flags, 'to'))
  const urgent = getBoolFlag(parsed.flags, 'urgent') === true
  const repo = getStringFlag(parsed.flags, 'repo')
  const channel = getStringFlag(parsed.flags, 'channel')
  const id = getStringFlag(parsed.flags, 'id')

  const client = await ctx.bridge.connect(ctx.bridgeCtx)
  try {
    const res = await broadcastSwarmUpdate(
      client,
      runId,
      {
        text,
        ...(rawKind !== undefined ? { kind: rawKind as HandoffKind } : {}),
        ...(to.length > 0 ? { to } : {}),
        urgent,
        ...(repo !== undefined ? { repo } : {}),
        ...(channel !== undefined ? { channel } : {}),
        ...(id !== undefined ? { id } : {}),
      },
      ctx.io.signal ? { signal: ctx.io.signal } : undefined,
    )

    if (ctx.fmt.mode === 'json') {
      ctx.fmt.json(res)
      return EXIT_OK
    }
    ctx.fmt.line(`broadcast #${res.message.id} [${res.channel}] -> ${res.target}: ${res.message.text}`)
    return EXIT_OK
  } finally {
    await client.close()
  }
}
