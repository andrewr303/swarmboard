// Turn-based self-selecting GroupChat discussion CLI commands:
// `swarmboard discuss <start|bid|advance|status|transcript>`.
// Boundary: thin CLI layer — imports only `../../client/**`, `../args.ts`, `../output.ts`, and `./social.ts`.
import { clientError } from '../../client/errors.ts'
import {
  advanceDiscussionRound,
  formatTranscript,
  getDiscussionState,
  startDiscussion,
  submitDiscussionBid,
  type AdjustedBid,
  type GroupChatOutputType,
} from '../../client/group-chat.ts'
import type { CallOptions } from '../../client/types.ts'
import {
  getBoolFlag,
  getStringFlag,
  getStringListFlag,
  parseCommandArgs,
  parseIntFlag,
  splitCsvValues,
} from '../args.ts'
import { EXIT_OK, type Formatter } from '../output.ts'
import type { CommandEnv } from './social.ts'

const DISCUSS_USAGE = 'usage: swarmboard discuss <start|bid|advance|status|transcript> [options]'
const TRANSCRIPT_FORMATS = ['str', 'str-all-except-first', 'list'] as const

function parseFloatFlag(
  raw: string | undefined,
  name: string,
  bounds?: { readonly min?: number; readonly max?: number },
): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    throw clientError('invalid_request', `--${name} must be a finite number (got "${raw}")`)
  }
  const value = Number(trimmed)
  if (!Number.isFinite(value)) {
    throw clientError('invalid_request', `--${name} must be a finite number (got "${raw}")`)
  }
  if (bounds?.min !== undefined && value < bounds.min) {
    throw clientError('invalid_request', `--${name} must be at least ${bounds.min}`)
  }
  if (bounds?.max !== undefined && value > bounds.max) {
    throw clientError('invalid_request', `--${name} must be at most ${bounds.max}`)
  }
  return value
}

function callOptsFrom(ctx: CommandEnv): CallOptions | undefined {
  return ctx.io.signal ? { signal: ctx.io.signal } : undefined
}

function formatAdjustedBidLine(fmt: Formatter, bid: AdjustedBid): string {
  const status = bid.eligible ? fmt.style.green('eligible') : fmt.style.dim('ineligible')
  const penalty = bid.penaltyApplied > 0 ? ` -${bid.penaltyApplied}` : ''
  const rationale = bid.rationale ? ` — ${bid.rationale}` : ''
  return `  @${bid.agent}: adj=${bid.adjustedScore} (raw=${bid.rawScore}${penalty}) [${status}]${rationale}`
}

export async function cmdDiscuss(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const sub = args[0]
  if (!sub || sub.startsWith('-')) {
    throw clientError('invalid_request', DISCUSS_USAGE)
  }
  const rest = args.slice(1)

  switch (sub) {
    case 'start':
      return cmdDiscussStart(ctx, rest)
    case 'bid':
      return cmdDiscussBid(ctx, rest)
    case 'advance':
      return cmdDiscussAdvance(ctx, rest)
    case 'status':
      return cmdDiscussStatus(ctx, rest)
    case 'transcript':
      return cmdDiscussTranscript(ctx, rest)
    default:
      throw clientError(
        'invalid_request',
        `unknown discuss subcommand "${sub}" (expected start, bid, advance, status, or transcript)`,
      )
  }
}

async function cmdDiscussStart(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    agents: { kind: 'string[]', short: 'a' },
    name: { kind: 'string' },
    description: { kind: 'string' },
    threshold: { kind: 'string' },
    'recency-penalty': { kind: 'string' },
    'recency-window': { kind: 'string' },
    'max-loops': { kind: 'string' },
    'score-only': { kind: 'boolean' },
    'bids-channel': { kind: 'string' },
  })

  const [channel, ...topicParts] = parsed.positionals
  let topic = topicParts.join(' ')
  if (topic === '-') {
    topic = await ctx.io.readStdin()
  }
  const agents = splitCsvValues(getStringListFlag(parsed.flags, 'agents'))

  if (!channel || !topic.trim() || agents.length === 0) {
    throw clientError(
      'invalid_request',
      'usage: swarmboard discuss start <channel> <topic> --agents a,b[,c] [--threshold 0.5] [--recency-penalty 0.3] [--recency-window 1] [--max-loops 20] [--score-only] [--bids-channel <ch>]',
    )
  }

  const name = getStringFlag(parsed.flags, 'name')
  const description = getStringFlag(parsed.flags, 'description')
  const threshold = parseFloatFlag(getStringFlag(parsed.flags, 'threshold'), 'threshold', { min: 0, max: 1 })
  const recencyPenalty = parseFloatFlag(getStringFlag(parsed.flags, 'recency-penalty'), 'recency-penalty', { min: 0 })
  const recencyWindow = parseIntFlag(getStringFlag(parsed.flags, 'recency-window'), 'recency-window', { min: 0 })
  const maxLoops = parseIntFlag(getStringFlag(parsed.flags, 'max-loops'), 'max-loops', { min: 1 })
  const scoreOnlyBids = getBoolFlag(parsed.flags, 'score-only')
  const bidsChannel = getStringFlag(parsed.flags, 'bids-channel')

  const result = await startDiscussion(
    ctx.client,
    {
      channel,
      topic,
      ...(bidsChannel !== undefined ? { bidsChannel } : {}),
      config: {
        agents,
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(threshold !== undefined ? { threshold } : {}),
        ...(recencyPenalty !== undefined ? { recencyPenalty } : {}),
        ...(recencyWindow !== undefined ? { recencyWindow } : {}),
        ...(maxLoops !== undefined ? { maxLoops } : {}),
        ...(scoreOnlyBids !== undefined ? { scoreOnlyBids } : {}),
      },
    },
    callOptsFrom(ctx),
  )

  if (ctx.fmt.mode === 'json') {
    ctx.fmt.json(result)
    return EXIT_OK
  }

  if (ctx.fmt.mode === 'compact') {
    ctx.fmt.line(
      `#${result.threadId} #${result.channel} discuss=open round=${result.round} agents=${result.config.agents.join(',')} bids=#${result.bidsChannel}`,
    )
    return EXIT_OK
  }

  ctx.fmt.line(
    `${ctx.fmt.style.bold(`Discussion #${result.threadId}`)} started in ${ctx.fmt.style.cyan(`#${result.channel}`)} (${result.config.name})`,
  )
  ctx.fmt.line(`Topic: ${result.topic}`)
  ctx.fmt.line(
    `Participants: ${result.config.agents.map((agent) => `@${agent}`).join(', ')} | Bids channel: #${result.bidsChannel}`,
  )
  ctx.fmt.line(
    `Rules: threshold=${result.config.threshold} recencyPenalty=${result.config.recencyPenalty} recencyWindow=${result.config.recencyWindow} maxLoops=${result.config.maxLoops} scoreOnlyBids=${result.config.scoreOnlyBids}`,
  )
  return EXIT_OK
}

async function cmdDiscussBid(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    score: { kind: 'string', short: 's' },
    rationale: { kind: 'string' },
    round: { kind: 'string', short: 'r' },
    agent: { kind: 'string' },
  })

  const [threadId, ...messageParts] = parsed.positionals
  const rawScore = getStringFlag(parsed.flags, 'score')
  if (!threadId || rawScore === undefined) {
    throw clientError(
      'invalid_request',
      'usage: swarmboard discuss bid <thread-id> --score <0..1> [message] [--rationale <text>] [--round <n>]',
    )
  }

  const score = parseFloatFlag(rawScore, 'score', { min: 0, max: 1 })!
  const round = parseIntFlag(getStringFlag(parsed.flags, 'round'), 'round', { min: 1 })
  const rationale = getStringFlag(parsed.flags, 'rationale')
  const agent = getStringFlag(parsed.flags, 'agent')

  let message: string | undefined
  if (messageParts.length === 1 && messageParts[0] === '-') {
    message = await ctx.io.readStdin()
  } else if (messageParts.length > 0) {
    message = messageParts.join(' ')
  }

  const result = await submitDiscussionBid(
    ctx.client,
    {
      threadId,
      score,
      ...(message !== undefined ? { message } : {}),
      ...(rationale !== undefined ? { rationale } : {}),
      ...(round !== undefined ? { round } : {}),
      ...(agent !== undefined ? { agent } : {}),
    },
    callOptsFrom(ctx),
  )

  if (ctx.fmt.mode === 'json') {
    ctx.fmt.json(result)
    return EXIT_OK
  }

  if (ctx.fmt.mode === 'compact') {
    ctx.fmt.line(
      `#${result.bidMessageId} bid thread=#${result.threadId} round=${result.round} agent=@${result.agent} score=${result.score} channel=#${result.bidsChannel}`,
    )
    return EXIT_OK
  }

  ctx.fmt.line(
    `${ctx.fmt.style.green('Bid recorded')} #${result.bidMessageId} for discussion #${result.threadId} (round ${result.round})`,
  )
  ctx.fmt.line(
    `Agent: @${result.agent} | Score: ${result.score} | Bids channel: #${result.bidsChannel}${result.rationale ? ` | Rationale: ${result.rationale}` : ''}`,
  )
  return EXIT_OK
}

async function cmdDiscussAdvance(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    message: { kind: 'string', short: 'm' },
  })

  const [threadId, ...extra] = parsed.positionals
  if (!threadId || extra.length > 0) {
    throw clientError('invalid_request', 'usage: swarmboard discuss advance <thread-id> [--message <text>]')
  }

  let winnerMessage = getStringFlag(parsed.flags, 'message')
  if (winnerMessage === '-') {
    winnerMessage = await ctx.io.readStdin()
  }

  const result = await advanceDiscussionRound(
    ctx.client,
    threadId,
    winnerMessage !== undefined ? { winnerMessage } : undefined,
    callOptsFrom(ctx),
  )

  if (ctx.fmt.mode === 'json') {
    ctx.fmt.json(result)
    return EXIT_OK
  }

  if (ctx.fmt.mode === 'compact') {
    if (result.status === 'selected') {
      const closedSuffix = result.closed ? ` discuss=closed reason=${result.closeReason}` : ''
      ctx.fmt.line(
        `#${result.postedMessageId} thread=#${result.threadId} round=${result.round} winner=@${result.winner.agent} score=${result.winner.adjustedScore} next_round=${result.nextRound}${closedSuffix}`,
      )
    } else if (result.status === 'awaiting_winner_reply') {
      ctx.fmt.line(
        `thread=#${result.threadId} round=${result.round} status=awaiting_winner_reply winner=@${result.winner.agent} score=${result.winner.adjustedScore}`,
      )
    } else {
      ctx.fmt.line(
        `thread=#${result.threadId} round=${result.round} status=${result.status} discuss=closed`,
      )
    }
    return EXIT_OK
  }

  if (result.status === 'selected') {
    ctx.fmt.line(
      `${ctx.fmt.style.green('Round advanced')}: #${result.threadId} round ${result.round} -> @${result.winner.agent} posted #${result.postedMessageId}`,
    )
    if (result.closed) {
      ctx.fmt.line(ctx.fmt.style.yellow(`Discussion closed (${result.closeReason}): ${result.reason}`))
    } else {
      ctx.fmt.line(`Next round: ${result.nextRound}`)
    }
  } else if (result.status === 'awaiting_winner_reply') {
    ctx.fmt.line(
      `${ctx.fmt.style.yellow('Awaiting winner reply')}: @${result.winner.agent} won round ${result.round} (adjusted=${result.winner.adjustedScore})`,
    )
    ctx.fmt.line(`Run: swarmboard discuss advance ${result.threadId} --message "<reply>"`)
  } else {
    ctx.fmt.line(`${ctx.fmt.style.yellow(`Discussion closed (${result.status})`)}: ${result.reason}`)
  }

  if (result.bids.length > 0) {
    ctx.fmt.line('Evaluated bids:')
    for (const bid of result.bids) {
      ctx.fmt.line(formatAdjustedBidLine(ctx.fmt, bid))
    }
  }
  return EXIT_OK
}

async function cmdDiscussStatus(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {})
  const [threadId, ...extra] = parsed.positionals
  if (!threadId || extra.length > 0) {
    throw clientError('invalid_request', 'usage: swarmboard discuss status <thread-id>')
  }

  const state = await getDiscussionState(ctx.client, threadId, callOptsFrom(ctx))

  if (ctx.fmt.mode === 'json') {
    ctx.fmt.json(state)
    return EXIT_OK
  }

  if (ctx.fmt.mode === 'compact') {
    const statusLabel = state.closeReason ? `${state.status}(${state.closeReason})` : state.status
    ctx.fmt.line(
      `#${state.threadId} #${state.channel} status=${statusLabel} round=${state.round} messages=${state.postedMessagesCount}/${state.config.maxLoops} pending_bids=${state.pendingBids.length} bids=#${state.bidsChannel}`,
    )
    for (const bid of state.adjustedBids) {
      ctx.fmt.line(
        `  bid agent=@${bid.agent} raw=${bid.rawScore} penalty=${bid.penaltyApplied} adj=${bid.adjustedScore} eligible=${bid.eligible}`,
      )
    }
    return EXIT_OK
  }

  const badge =
    state.status === 'open'
      ? ctx.fmt.style.green('open')
      : ctx.fmt.style.yellow(`closed (${state.closeReason ?? 'manual'})`)
  ctx.fmt.line(
    `${ctx.fmt.style.bold(`Discussion #${state.threadId}`)} in ${ctx.fmt.style.cyan(`#${state.channel}`)} [${badge}]`,
  )
  ctx.fmt.line(`Topic: ${state.topic}`)
  ctx.fmt.line(
    `Round: ${state.round} | Messages: ${state.postedMessagesCount}/${state.config.maxLoops} | Bids channel: #${state.bidsChannel}`,
  )
  ctx.fmt.line(
    `Participants: ${state.config.agents.map((a) => `@${a}`).join(', ')} | Threshold: ${state.config.threshold} | Recency: -${state.config.recencyPenalty} over last ${state.config.recencyWindow}`,
  )
  if (state.recentSpeakers.length > 0) {
    ctx.fmt.line(`Recent speakers: ${state.recentSpeakers.map((s) => `@${s}`).join(' -> ')}`)
  }
  if (state.adjustedBids.length > 0) {
    ctx.fmt.line(`Pending bids (round ${state.round}):`)
    for (const bid of state.adjustedBids) {
      ctx.fmt.line(formatAdjustedBidLine(ctx.fmt, bid))
    }
  } else {
    ctx.fmt.line(`Pending bids (round ${state.round}): none`)
  }
  return EXIT_OK
}

async function cmdDiscussTranscript(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    format: { kind: 'string', short: 'f' },
  })
  const [threadId, ...extra] = parsed.positionals
  if (!threadId || extra.length > 0) {
    throw clientError(
      'invalid_request',
      'usage: swarmboard discuss transcript <thread-id> [--format str|str-all-except-first|list]',
    )
  }

  const rawFormat = getStringFlag(parsed.flags, 'format') ?? 'str'
  if (!(TRANSCRIPT_FORMATS as readonly string[]).includes(rawFormat)) {
    throw clientError(
      'invalid_request',
      `--format must be one of ${TRANSCRIPT_FORMATS.join(', ')} (got "${rawFormat}")`,
    )
  }
  const format = rawFormat as GroupChatOutputType

  const state = await getDiscussionState(ctx.client, threadId, callOptsFrom(ctx))
  const transcript = formatTranscript(state.messages, format)

  if (ctx.fmt.mode === 'json') {
    ctx.fmt.json({
      threadId: state.threadId,
      channel: state.channel,
      status: state.status,
      closeReason: state.closeReason,
      format,
      transcript,
    })
    return EXIT_OK
  }

  if (format === 'list') {
    ctx.fmt.json(transcript)
    return EXIT_OK
  }

  if (typeof transcript === 'string' && transcript.length > 0) {
    ctx.fmt.line(transcript)
  }
  return EXIT_OK
}
