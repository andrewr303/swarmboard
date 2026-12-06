// Unit & in-process BoardClient integration tests for GroupChat bidding engine,
// cross-CLI discussion protocol (`src/client/group-chat.ts`), and `discuss` CLI (`src/cli/commands/discuss.ts`).
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cmdDiscuss } from '../../src/cli/commands/discuss.ts'
import type { CommandEnv } from '../../src/cli/commands/social.ts'
import type { CliGlobalFlags, CliIo } from '../../src/cli/bridge.ts'
import { createFormatter, EXIT_OK } from '../../src/cli/output.ts'
import { createBoardClient, type BoardClient } from '../../src/client/client.ts'
import { isBoardError } from '../../src/client/errors.ts'
import {
  advanceDiscussionRound,
  BOARD_DISCUSS_BID_SCHEMA_NAME,
  BOARD_DISCUSS_SCHEMA_NAME,
  buildAgentHistory,
  computeAdjustedBid,
  formatTranscript,
  getDiscussionState,
  recommendedThresholdForRoomSize,
  runGroupChat,
  selectRoundWinner,
  startDiscussion,
  submitDiscussionBid,
  validateGroupChatConfig,
  type GroupChatBid,
  type GroupChatMessage,
} from '../../src/client/group-chat.ts'
import { localIdentity } from '../../src/client/identity.ts'
import { InProcessTransport } from '../../src/client/transport-inproc.ts'
import type { Selection } from '../../src/client/types.ts'
import { BoardService, SqliteUnifiedStore } from '../../src/core/public.ts'
import { hostPathViolations, importGraph, scanBoth } from '../core/host0/import-graph.ts'

const ROOT = resolve(import.meta.dirname, '..', '..')
const BASE_SEL: Selection = { mode: 'in-process', reason: 'test', source: 'option:service' }

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

function setupBoard(opts?: {
  owner?: boolean
  member?: boolean
  profiles?: readonly string[] | '*'
  defaultProfile?: string | null
}) {
  const store = new SqliteUnifiedStore({ path: ':memory:' })
  const service = new BoardService(store)
  const identity = localIdentity({
    userId: 'ada',
    handle: 'ada',
    name: 'Ada',
    member: opts?.member ?? true,
    owner: opts?.owner ?? true,
    profiles: opts?.profiles ?? ['lead', 'claude', 'codex', 'agy', 'outsider'],
    defaultProfile: opts?.defaultProfile === undefined ? 'lead' : opts.defaultProfile,
  })
  const transport = new InProcessTransport({ board: service, identity })
  const client = createBoardClient(transport, { selection: BASE_SEL })
  cleanups.push(async () => {
    await client.close()
    store.close()
  })
  return { store, service, client }
}

function makeCliEnv(
  client: BoardClient,
  mode: 'json' | 'compact' | 'tty' = 'compact',
  stdinText = '',
): { readonly ctx: CommandEnv; readonly out: () => string; readonly err: () => string } {
  const stdoutChunks: string[] = []
  const stderrChunks: string[] = []
  const io: CliIo = {
    stdout: (text) => stdoutChunks.push(text),
    stderr: (text) => stderrChunks.push(text),
    readStdin: async () => stdinText,
    stdinIsTTY: mode === 'tty',
    stdoutIsTTY: mode === 'tty',
  }
  const globals: CliGlobalFlags = {
    json: mode === 'json',
    compact: mode === 'compact',
    noColor: true,
    help: false,
    version: false,
  }
  const fmt = createFormatter(globals, {}, io)
  return {
    ctx: { client, fmt, io, env: {} },
    out: () => stdoutChunks.join(''),
    err: () => stderrChunks.join(''),
  }
}

async function expectClientError(fn: () => unknown, code: string, message?: RegExp) {
  try {
    await fn()
    expect.unreachable(`expected BoardError ${code}`)
  } catch (err) {
    expect(isBoardError(err), String(err)).toBe(true)
    if (!isBoardError(err)) return
    expect(err.code).toBe(code)
    if (message) expect(err.message).toMatch(message)
  }
}

describe('thin import boundary', () => {
  it('src/client/group-chat.ts has zero runtime edges into src/core, src/host, or zod', async () => {
    const file = join(ROOT, 'src', 'client', 'group-chat.ts')
    const asUrl = (p: string): string => new URL(`file://${p}`).href
    const edges = await importGraph([file])
    const ownEdges = edges.filter(([parent]) => parent === asUrl(file))
    for (const [, child] of ownEdges) {
      expect(child).not.toContain('/src/core/')
      expect(child).not.toContain('/src/host/')
      expect(child).not.toMatch(/\/node_modules\/(\.pnpm\/[^/]*\/node_modules\/)?zod\//)
    }
    const targets = ownEdges.map(([, child]) => child.slice(child.lastIndexOf('/') + 1)).sort()
    expect(targets).toEqual(['errors.ts'])
  }, 60_000)

  it('src/cli/commands/discuss.ts satisfies static import and host-path boundaries', () => {
    const file = join(ROOT, 'src', 'cli', 'commands', 'discuss.ts')
    const text = readFileSync(file, 'utf8')
    expect(scanBoth(ROOT, file, text)).toEqual([])
    expect(hostPathViolations(ROOT, file, text)).toEqual([])
  })
})

describe('validateGroupChatConfig & recommendedThresholdForRoomSize', () => {
  it('applies defaults and normalizes/deduplicates agent handles', () => {
    const cfg = validateGroupChatConfig({ agents: ['@claude', ' codex ', 'CLAUDE', '@@agy'] })
    expect(cfg).toEqual({
      name: 'dynamic-groupchat',
      description: 'Agents take turns; one speaker per turn.',
      agents: ['claude', 'codex', 'agy'],
      maxLoops: 20,
      threshold: 0.5,
      recencyPenalty: 0.3,
      recencyWindow: 1,
      scoreOnlyBids: false,
    })
  })

  it('allows recencyWindow = 0 to disable recency penalty', () => {
    const cfg = validateGroupChatConfig({ agents: ['a', 'b'], recencyWindow: 0, recencyPenalty: 0 })
    expect(cfg.recencyWindow).toBe(0)
    expect(cfg.recencyPenalty).toBe(0)
  })

  it('rejects fewer than 2 distinct agents, negative recencyWindow, and out-of-range params', async () => {
    await expectClientError(() => validateGroupChatConfig({ agents: [] }), 'invalid_request', /at least 2/)
    await expectClientError(() => validateGroupChatConfig({ agents: ['solo'] }), 'invalid_request', /at least 2/)
    await expectClientError(
      () => validateGroupChatConfig({ agents: ['@claude', 'claude'] }),
      'invalid_request',
      /at least 2/,
    )
    await expectClientError(
      () => validateGroupChatConfig({ agents: ['a', 'b'], recencyWindow: -1 }),
      'invalid_request',
      /recencyWindow/,
    )
    await expectClientError(
      () => validateGroupChatConfig({ agents: ['a', 'b'], recencyWindow: 1.5 }),
      'invalid_request',
      /recencyWindow/,
    )
    await expectClientError(
      () => validateGroupChatConfig({ agents: ['a', 'b'], threshold: -0.01 }),
      'invalid_request',
      /threshold/,
    )
    await expectClientError(
      () => validateGroupChatConfig({ agents: ['a', 'b'], threshold: 1.1 }),
      'invalid_request',
      /threshold/,
    )
    await expectClientError(
      () => validateGroupChatConfig({ agents: ['a', 'b'], threshold: Number.NaN }),
      'invalid_request',
      /threshold/,
    )
    await expectClientError(
      () => validateGroupChatConfig({ agents: ['a', 'b'], recencyPenalty: -0.1 }),
      'invalid_request',
      /recencyPenalty/,
    )
    await expectClientError(
      () => validateGroupChatConfig({ agents: ['a', 'b'], maxLoops: 0 }),
      'invalid_request',
      /maxLoops/,
    )
  })

  it('computes recommendedThresholdForRoomSize accurately', async () => {
    expect(recommendedThresholdForRoomSize(2)).toBe(0.45)
    expect(recommendedThresholdForRoomSize(3)).toBe(0.45)
    expect(recommendedThresholdForRoomSize(4)).toBe(0.65)
    expect(recommendedThresholdForRoomSize(8)).toBe(0.65)
    await expectClientError(() => recommendedThresholdForRoomSize(0), 'invalid_request')
  })
})

describe('computeAdjustedBid & selectRoundWinner', () => {
  it('applies recency penalty inside window, skips outside window, and handles floating-point boundary', () => {
    const penalized = computeAdjustedBid(
      { agent: '@claude', score: 0.7, message: 'follow-up' },
      ['codex', 'claude'],
      1,
      0.2,
      false,
      0.5,
    )
    expect(penalized.agent).toBe('claude')
    expect(penalized.penaltyApplied).toBe(0.2)
    expect(penalized.adjustedScore).toBe(0.5)
    expect(penalized.eligible).toBe(true)

    const outsideWindow = computeAdjustedBid(
      { agent: 'codex', score: 0.7, message: 'my turn' },
      ['codex', 'claude'],
      1,
      0.3,
      false,
      0.5,
    )
    expect(outsideWindow.penaltyApplied).toBe(0)
    expect(outsideWindow.adjustedScore).toBe(0.7)
    expect(outsideWindow.eligible).toBe(true)

    const disabledWindow = computeAdjustedBid(
      { agent: 'claude', score: 0.7, message: 'again' },
      ['claude'],
      0,
      0.3,
      false,
      0.5,
    )
    expect(disabledWindow.penaltyApplied).toBe(0)
    expect(disabledWindow.adjustedScore).toBe(0.7)
  })

  it('rotates speakers via recency penalty across turns', () => {
    const cfg = validateGroupChatConfig({
      agents: ['analyst', 'critic', 'synth'],
      threshold: 0.5,
      recencyPenalty: 0.3,
      recencyWindow: 2,
    })

    const bids: GroupChatBid[] = [
      { agent: 'analyst', score: 0.85, message: 'Analysis' },
      { agent: 'critic', score: 0.8, message: 'Critique' },
      { agent: 'synth', score: 0.75, message: 'Synthesis' },
    ]

    const r1 = selectRoundWinner(bids, cfg, [], 1)
    expect(r1.status).toBe('selected')
    expect(r1.winner?.agent).toBe('analyst')

    const r2 = selectRoundWinner(bids, cfg, ['analyst'], 2)
    expect(r2.status).toBe('selected')
    expect(r2.winner?.agent).toBe('critic')

    const r3 = selectRoundWinner(bids, cfg, ['analyst', 'critic'], 3)
    expect(r3.status).toBe('selected')
    expect(r3.winner?.agent).toBe('synth')

    // Turn 4: analyst dropped out of last-2 window ['critic', 'synth'] -> analyst regains floor.
    const r4 = selectRoundWinner(bids, cfg, ['analyst', 'critic', 'synth'], 4)
    expect(r4.status).toBe('selected')
    expect(r4.winner?.agent).toBe('analyst')
  })

  it('breaks ties deterministically by rawScore then config.agents index', () => {
    const cfg = validateGroupChatConfig({
      agents: ['alpha', 'beta', 'gamma'],
      threshold: 0.5,
      recencyPenalty: 0.3,
      recencyWindow: 1,
    })

    // alpha: raw=0.6, adj=0.6; beta (recent): raw=0.9, adj=0.6 -> higher rawScore (beta) wins!
    const tieOnAdjusted = selectRoundWinner(
      [
        { agent: 'alpha', score: 0.6, message: 'from alpha' },
        { agent: 'beta', score: 0.9, message: 'from beta' },
      ],
      cfg,
      ['beta'],
      1,
    )
    expect(tieOnAdjusted.status).toBe('selected')
    expect(tieOnAdjusted.winner?.agent).toBe('beta')

    // Equal adjusted AND equal raw -> earlier index in config.agents (alpha) wins even if submitted second.
    const tieOnBoth = selectRoundWinner(
      [
        { agent: 'gamma', score: 0.75, message: 'from gamma' },
        { agent: 'alpha', score: 0.75, message: 'from alpha' },
      ],
      cfg,
      [],
      1,
    )
    expect(tieOnBoth.status).toBe('selected')
    expect(tieOnBoth.winner?.agent).toBe('alpha')
  })

  it('filters empty replies unless scoreOnlyBids, takes latest duplicate bid, detects lull and maxLoops', () => {
    const cfg = validateGroupChatConfig({ agents: ['a', 'b'], threshold: 0.5, maxLoops: 4 })

    // Empty message is ineligible even with score 0.95; non-participant ignored; latest bid for b overwrites earlier high bid.
    const lull = selectRoundWinner(
      [
        { agent: 'a', score: 0.95, message: '   ' },
        { agent: 'outsider', score: 1.0, message: 'ignored' },
        { agent: 'b', score: 0.9, message: 'initial' },
        { agent: 'b', score: 0.2, message: 'withdrawn' },
      ],
      cfg,
      [],
      1,
    )
    expect(lull.status).toBe('lull')
    expect(lull.winner).toBeNull()
    expect(lull.bids).toHaveLength(2)
    expect(lull.bids.every((b) => !b.eligible)).toBe(true)

    // scoreOnlyBids accepts bids without message.
    const scoreOnlyCfg = validateGroupChatConfig({ agents: ['a', 'b'], threshold: 0.5, scoreOnlyBids: true })
    const selected = selectRoundWinner(
      [
        { agent: 'a', score: 0.8, rationale: 'has data' },
        { agent: 'b', score: 0.4, rationale: 'listening' },
      ],
      scoreOnlyCfg,
      [],
      1,
    )
    expect(selected.status).toBe('selected')
    expect(selected.winner?.agent).toBe('a')

    // maxLoops cap triggers immediately.
    const capped = selectRoundWinner([{ agent: 'a', score: 1, message: 'too late' }], cfg, [], 4)
    expect(capped.status).toBe('max_loops')
    expect(capped.winner).toBeNull()
    expect(capped.bids).toEqual([])
  })
})

describe('buildAgentHistory & formatTranscript', () => {
  const sample: GroupChatMessage[] = [
    { speaker: 'user', kind: 'seed', content: 'Design an API.', round: 0 },
    { speaker: 'claude', kind: 'turn', content: 'Use REST + JSON.', round: 1 },
    { speaker: 'codex', kind: 'turn', content: 'Add strict schema validation.', round: 2 },
  ]

  it('frames seed as user, own turns as assistant, and peer turns as user with Name: content', () => {
    expect(buildAgentHistory(sample, 'claude')).toEqual([
      { role: 'user', content: 'Design an API.' },
      { role: 'assistant', name: 'claude', content: 'Use REST + JSON.' },
      { role: 'user', name: 'codex', content: 'codex: Add strict schema validation.' },
    ])
  })

  it('formats str, str-all-except-first, and list outputs cleanly', () => {
    expect(formatTranscript(sample, 'str')).toBe(
      'user: Design an API.\n\nclaude: Use REST + JSON.\n\ncodex: Add strict schema validation.',
    )
    expect(formatTranscript(sample, 'str-all-except-first')).toBe(
      'claude: Use REST + JSON.\n\ncodex: Add strict schema validation.',
    )
    const listed = formatTranscript(sample, 'list')
    expect(listed).toEqual(sample)
    expect(listed).not.toBe(sample)
  })
})

describe('runGroupChat (in-process & board-backed)', () => {
  it('posts only seed and winning replies to Swarmboard, stops on lull, and never posts losing bids', async () => {
    const { client } = setupBoard()

    const result = await runGroupChat({
      client,
      channel: 'repos/demo/discuss',
      task: 'Should we ship option A or option B?',
      config: {
        agents: ['claude', 'codex'],
        threshold: 0.5,
        recencyPenalty: 0.3,
        recencyWindow: 1,
        maxLoops: 10,
      },
      outputType: 'str-all-except-first',
      callOptionsForAgent: (agent) => ({ as: agent }),
      collectBid: ({ agent, round, history }) => {
        // Verify peer messages are properly framed for bidders on round 2.
        if (round === 2 && agent === 'codex') {
          expect(history).toEqual([
            { role: 'user', content: 'Should we ship option A or option B?' },
            { role: 'user', name: 'claude', content: 'claude: Option A reduces latency by 40%.' },
          ])
        }
        if (round === 1) {
          return agent === 'claude'
            ? { score: 0.85, message: 'Option A reduces latency by 40%.' }
            : { score: 0.65, message: 'Losing codex bid round 1' }
        }
        if (round === 2) {
          return agent === 'claude'
            ? { score: 0.7, message: 'Losing claude follow-up round 2' } // 0.7 - 0.3 = 0.4 < 0.5
            : { score: 0.8, message: 'Agreed on Option A; we need a rollback flag.' }
        }
        // Round 3: everyone below threshold -> lull!
        return { score: 0.2, message: 'Nothing more to add.' }
      },
    })

    expect(result.status).toBe('lull')
    expect(result.roundsPlayed).toBe(3)
    expect(result.messages).toHaveLength(3)
    expect(result.output).toBe(
      'claude: Option A reduces latency by 40%.\n\ncodex: Agreed on Option A; we need a rollback flag.',
    )
    expect(result.threadId).toBeDefined()

    const thread = await client.thread(result.threadId!)
    expect(thread.message.labels['discuss']).toBe('closed')
    expect(thread.message.labels['discuss_stop']).toBe('lull')
    expect(thread.replies).toHaveLength(2)
    expect(thread.replies[0]!.text).toBe('Option A reduces latency by 40%.')
    expect(thread.replies[0]!.labels['discuss-speaker']).toBe('claude')
    expect(thread.replies[0]!.by.profile).toBe('claude')
    expect(thread.replies[1]!.text).toBe('Agreed on Option A; we need a rollback flag.')
    expect(thread.replies[1]!.labels['discuss-speaker']).toBe('codex')
    expect(thread.replies[1]!.by.profile).toBe('codex')
    const allTexts = [thread.message.text, ...thread.replies.map((r) => r.text)].join('\n')
    expect(allTexts).not.toContain('Losing codex bid')
    expect(allTexts).not.toContain('Losing claude follow-up')
  })

  it('enforces maxLoops including seed task and labels thread closed(max_loops)', async () => {
    const { client } = setupBoard()

    const result = await runGroupChat({
      client,
      channel: 'repos/demo/capped',
      task: 'Iterate quickly.',
      config: { agents: ['claude', 'codex'], maxLoops: 3, threshold: 0.5, recencyPenalty: 0.3 },
      collectBid: ({ agent, round }) => ({
        score: 0.9,
        message: `${agent} turn ${round}`,
      }),
    })

    expect(result.status).toBe('max_loops')
    expect(result.messages).toHaveLength(3) // 1 seed + 2 turns
    expect(result.roundsPlayed).toBe(2)
    const thread = await client.thread(result.threadId!)
    expect(thread.replies).toHaveLength(2)
    expect(thread.message.labels['discuss']).toBe('closed')
    expect(thread.message.labels['discuss_stop']).toBe('max_loops')
  })

  it('in scoreOnlyBids mode calls generateWinnerReply ONLY for the winning agent each round', async () => {
    const { client } = setupBoard()
    const generatedFor: string[] = []

    const result = await runGroupChat({
      client,
      channel: 'repos/demo/score-only',
      task: 'Review architecture.',
      config: {
        agents: ['claude', 'codex', 'agy'],
        scoreOnlyBids: true,
        maxLoops: 3,
        threshold: 0.5,
        recencyPenalty: 0.35,
      },
      collectBid: ({ agent, round }) => {
        if (round === 1) {
          return { score: agent === 'agy' ? 0.9 : 0.6, rationale: `${agent} r1` }
        }
        return { score: agent === 'codex' ? 0.85 : 0.7, rationale: `${agent} r2` }
      },
      generateWinnerReply: (winnerAgent, history, { round }) => {
        generatedFor.push(`${round}:${winnerAgent}`)
        expect(history.length).toBe(round)
        return `${winnerAgent} generated reply for round ${round}`
      },
    })

    expect(result.status).toBe('max_loops')
    expect(generatedFor).toEqual(['1:agy', '2:codex'])
    expect(result.messages.map((m) => m.speaker)).toEqual(['user', 'agy', 'codex'])
    const thread = await client.thread(result.threadId!)
    expect(thread.replies.map((r) => r.text)).toEqual([
      'agy generated reply for round 1',
      'codex generated reply for round 2',
    ])
  })

  it('collects bids concurrently via Promise.all and supports resuming an existing threadId', async () => {
    const { client } = setupBoard()
    let inFlight = 0
    let maxInFlight = 0
    let releaseBarrier!: () => void
    const barrier = new Promise<void>((resolveBarrier) => {
      releaseBarrier = resolveBarrier
    })

    const firstRun = await runGroupChat({
      client,
      channel: 'repos/demo/resume',
      task: 'Initial topic.',
      config: { agents: ['claude', 'codex'], maxLoops: 2 },
      collectBid: {
        claude: async () => {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          if (inFlight === 2) releaseBarrier()
          await barrier
          inFlight -= 1
          return { score: 0.9, message: 'Claude round 1.' }
        },
        codex: async () => {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          if (inFlight === 2) releaseBarrier()
          await barrier
          inFlight -= 1
          return { score: 0.7, message: 'Codex round 1.' }
        },
      },
    })

    expect(maxInFlight).toBe(2)
    expect(firstRun.status).toBe('max_loops')
    expect(firstRun.messages).toHaveLength(2)

    // Resume the same thread with higher maxLoops — claude is in recentSpeakers so codex takes turn 2!
    const resumed = await runGroupChat({
      client,
      threadId: firstRun.threadId!,
      task: 'ignored when resuming threadId',
      config: { agents: ['claude', 'codex'], maxLoops: 3, recencyPenalty: 0.3, recencyWindow: 1 },
      collectBid: ({ agent }) => ({
        score: agent === 'claude' ? 0.8 : 0.75,
        message: `${agent} resumed turn`,
      }),
    })

    expect(resumed.status).toBe('max_loops')
    expect(resumed.messages).toHaveLength(3)
    expect(resumed.messages.map((m) => m.speaker)).toEqual(['user', 'claude', 'codex'])
  })
})

describe('cross-CLI board-backed discussion protocol', () => {
  it('runs startDiscussion -> submitDiscussionBid -> advanceDiscussionRound -> getDiscussionState -> lull stop', async () => {
    const { client } = setupBoard()

    const started = await startDiscussion(client, {
      channel: 'swarms/tw-improve/general',
      topic: 'Pick the rollout strategy for Workstream 4.',
      config: {
        agents: ['@claude', 'codex', 'agy'],
        threshold: 0.5,
        recencyPenalty: 0.3,
        recencyWindow: 1,
        maxLoops: 10,
      },
    })

    expect(started.round).toBe(1)
    expect(started.bidsChannel).toBe('swarms/tw-improve/general/bids')
    expect(started.message.labels['discuss']).toBe('open')
    expect(started.message.labels['discuss_round']).toBe('1')
    expect(started.message.blocks.some((b) => b.schema === BOARD_DISCUSS_SCHEMA_NAME)).toBe(true)
    expect(started.message.text).toContain('@claude')
    expect(started.message.text).toContain('@codex')
    expect(started.message.text).toContain('@agy')

    // Non-participant cannot bid.
    await expectClientError(
      () =>
        submitDiscussionBid(client.as('outsider'), {
          threadId: started.threadId,
          score: 0.9,
          message: 'crashing the room',
        }),
      'invalid_request',
      /not a participant/,
    )

    // Empty message rejected when scoreOnlyBids=false.
    await expectClientError(
      () => submitDiscussionBid(client.as('claude'), { threadId: started.threadId, score: 0.8, message: '  ' }),
      'invalid_request',
      /must not be empty/,
    )

    // Round 1 bids go ONLY to bidsChannel.
    const b1 = await submitDiscussionBid(client.as('claude'), {
      threadId: started.threadId,
      score: 0.85,
      message: 'Ship behind a clean SDK + CLI command.',
    })
    const b2 = await submitDiscussionBid(client.as('codex'), {
      threadId: started.threadId,
      score: 0.7,
      message: 'Initial codex bid.',
    })
    // Codex submits a revised bid in round 1 — latest wins!
    await submitDiscussionBid(client.as('codex'), {
      threadId: started.threadId,
      score: 0.92,
      message: 'Ship behind SDK + CLI with thin boundary tests.',
    })

    expect(b1.bidsChannel).toBe('swarms/tw-improve/general/bids')
    expect(b2.round).toBe(1)

    // Main thread MUST still have ZERO replies before advance!
    const threadBeforeAdvance = await client.thread(started.threadId)
    expect(threadBeforeAdvance.replies).toHaveLength(0)

    const bidThread = await client.thread(b1.bidMessageId)
    expect(bidThread.message.blocks.some((b) => b.schema === BOARD_DISCUSS_BID_SCHEMA_NAME)).toBe(true)
    expect(bidThread.message.labels['discuss-thread']).toBe(started.threadId)
    expect(bidThread.message.labels['discuss-round']).toBe('1')

    const stateR1 = await getDiscussionState(client, started.threadId)
    expect(stateR1.status).toBe('open')
    expect(stateR1.round).toBe(1)
    expect(stateR1.postedMessagesCount).toBe(1)
    expect(stateR1.pendingBids).toHaveLength(3)
    expect(stateR1.adjustedBids).toHaveLength(2) // deduplicated per participant
    expect(stateR1.adjustedBids[0]!.agent).toBe('codex')
    expect(stateR1.adjustedBids[0]!.adjustedScore).toBe(0.92)

    // Advance Round 1 -> codex wins.
    const adv1 = await advanceDiscussionRound(client, started.threadId)
    expect(adv1.status).toBe('selected')
    if (adv1.status !== 'selected') return
    expect(adv1.winner.agent).toBe('codex')
    expect(adv1.nextRound).toBe(2)
    expect(adv1.closed).toBe(false)

    // Round 2: codex bids 0.85 (penalized -0.3 -> 0.55), claude bids 0.75 (no penalty -> 0.75) -> claude wins!
    await submitDiscussionBid(client.as('codex'), {
      threadId: started.threadId,
      score: 0.85,
      message: 'Codex second turn attempt.',
    })
    await submitDiscussionBid(client.as('claude'), {
      threadId: started.threadId,
      score: 0.75,
      message: 'Agreed; also document integration hooks for Lead.',
    })

    const adv2 = await advanceDiscussionRound(client, started.threadId)
    expect(adv2.status).toBe('selected')
    if (adv2.status !== 'selected') return
    expect(adv2.winner.agent).toBe('claude')
    expect(adv2.nextRound).toBe(3)

    // Round 3: everyone bids below threshold -> lull closes discussion without posting noise!
    await submitDiscussionBid(client.as('agy'), {
      threadId: started.threadId,
      score: 0.3,
      message: 'Looks good to me.',
    })

    const adv3 = await advanceDiscussionRound(client, started.threadId)
    expect(adv3.status).toBe('lull')
    expect(adv3.winner).toBeNull()

    const finalState = await getDiscussionState(client, started.threadId)
    expect(finalState.status).toBe('closed')
    expect(finalState.closeReason).toBe('lull')
    expect(finalState.postedMessagesCount).toBe(3) // root + 2 winning replies only
    expect(finalState.recentSpeakers).toEqual(['codex', 'claude'])

    const finalThread = await client.thread(started.threadId)
    expect(finalThread.replies).toHaveLength(2)
    expect(finalThread.message.labels['discuss']).toBe('closed')
    expect(finalThread.message.labels['discuss_stop']).toBe('lull')

    // Bidding on closed discussion is rejected.
    await expectClientError(
      () => submitDiscussionBid(client.as('agy'), { threadId: started.threadId, score: 0.9, message: 'late' }),
      'invalid_request',
      /closed/,
    )
  })

  it('supports scoreOnlyBids awaiting_winner_reply and automatic maxLoops closing', async () => {
    const { client } = setupBoard()

    const started = await startDiscussion(client, {
      channel: 'swarms/tw-improve/scoreonly',
      topic: 'Finalize release checklist.',
      config: { agents: ['claude', 'codex'], scoreOnlyBids: true, maxLoops: 2 },
    })

    await submitDiscussionBid(client.as('claude'), {
      threadId: started.threadId,
      score: 0.9,
      rationale: 'I verified all tests.',
    })
    await submitDiscussionBid(client.as('codex'), {
      threadId: started.threadId,
      score: 0.55,
      rationale: 'Minor note.',
    })

    const waiting = await advanceDiscussionRound(client, started.threadId)
    expect(waiting.status).toBe('awaiting_winner_reply')
    if (waiting.status !== 'awaiting_winner_reply') return
    expect(waiting.winner.agent).toBe('claude')
    expect(waiting.round).toBe(1)

    // Providing winnerMessage posts the reply and hits maxLoops (1 seed + 1 reply === 2) -> closes automatically!
    const completed = await advanceDiscussionRound(client, started.threadId, {
      winnerMessage: 'All tests and boundary gates passed.',
    })
    expect(completed.status).toBe('selected')
    if (completed.status !== 'selected') return
    expect(completed.closed).toBe(true)
    expect(completed.closeReason).toBe('max_loops')

    const state = await getDiscussionState(client, started.threadId)
    expect(state.status).toBe('closed')
    expect(state.closeReason).toBe('max_loops')
    expect(state.messages).toHaveLength(2)
  })

  it('falls back cleanly to plain JSON blocks when caller lacks manage permission to register schemas', async () => {
    const { client } = setupBoard({ owner: false, member: true })

    const started = await startDiscussion(client, {
      channel: 'repos/non-owner/dev',
      topic: 'Non-owner discussion fallback test.',
      config: { agents: ['claude', 'codex'] },
    })

    await submitDiscussionBid(client.as('claude'), {
      threadId: started.threadId,
      score: 0.8,
      message: 'Fallback block parses seamlessly.',
    })

    const advanced = await advanceDiscussionRound(client, started.threadId)
    expect(advanced.status).toBe('selected')
    if (advanced.status !== 'selected') return
    expect(advanced.winner.agent).toBe('claude')

    const state = await getDiscussionState(client, started.threadId)
    expect(state.messages[1]?.content).toBe('Fallback block parses seamlessly.')
  })

  it('isolates concurrent discussions sharing a bidsChannel and rejects mismatched rounds', async () => {
    const { client } = setupBoard()

    const d1 = await startDiscussion(client, {
      channel: 'repos/shared/general',
      topic: 'Discussion one',
      config: { agents: ['claude', 'codex'] },
    })
    const d2 = await startDiscussion(client, {
      channel: 'repos/shared/general',
      topic: 'Discussion two',
      config: { agents: ['claude', 'codex'] },
    })
    expect(d1.bidsChannel).toBe(d2.bidsChannel)

    await expectClientError(
      () => submitDiscussionBid(client.as('claude'), { threadId: d1.threadId, score: 0.8, message: 'hi', round: 2 }),
      'invalid_request',
      /round 1, not round 2/,
    )

    await submitDiscussionBid(client.as('claude'), {
      threadId: d1.threadId,
      score: 0.85,
      message: 'Bid for d1 only',
    })
    await submitDiscussionBid(client.as('codex'), {
      threadId: d2.threadId,
      score: 0.9,
      message: 'Bid for d2 only',
    })

    const s1 = await getDiscussionState(client, d1.threadId)
    const s2 = await getDiscussionState(client, d2.threadId)
    expect(s1.pendingBids).toHaveLength(1)
    expect(s1.pendingBids[0]!.agent).toBe('claude')
    expect(s2.pendingBids).toHaveLength(1)
    expect(s2.pendingBids[0]!.agent).toBe('codex')
  })
})

describe('cmdDiscuss CLI subcommands', () => {
  it('supports start, bid, status, advance, and transcript across json, compact, and tty modes', async () => {
    const { client } = setupBoard()

    // 1. start (--json)
    const startCli = makeCliEnv(client, 'json')
    const startCode = await cmdDiscuss(startCli.ctx, [
      'start',
      'repos/demo/cli',
      'Debate',
      'caching',
      'strategy',
      '--agents',
      'claude,codex',
      '--threshold',
      '0.5',
      '--recency-penalty',
      '0.3',
      '--recency-window',
      '1',
      '--max-loops',
      '5',
    ])
    expect(startCode).toBe(EXIT_OK)
    const started = JSON.parse(startCli.out()) as { threadId: string; bidsChannel: string; round: number }
    expect(started.bidsChannel).toBe('repos/demo/cli/bids')
    expect(started.round).toBe(1)

    // 2. bid (compact + tty)
    const bidClaude = makeCliEnv(client.as('claude'), 'compact')
    expect(
      await cmdDiscuss(bidClaude.ctx, [
        'bid',
        started.threadId,
        '--score',
        '0.85',
        'Use',
        'LRU',
        'cache.',
        '--rationale',
        'fast lookup',
      ]),
    ).toBe(EXIT_OK)
    expect(bidClaude.out()).toContain(`thread=#${started.threadId}`)
    expect(bidClaude.out()).toContain('agent=@claude')

    const bidCodex = makeCliEnv(client.as('codex'), 'tty')
    expect(
      await cmdDiscuss(bidCodex.ctx, ['bid', started.threadId, '--score', '0.6', 'Use TTL cache.']),
    ).toBe(EXIT_OK)
    expect(bidCodex.out()).toContain('Bid recorded')

    // 3. status (tty + json)
    const statusTty = makeCliEnv(client, 'tty')
    expect(await cmdDiscuss(statusTty.ctx, ['status', started.threadId])).toBe(EXIT_OK)
    expect(statusTty.out()).toContain('Debate caching strategy')
    expect(statusTty.out()).toContain('@claude')
    expect(statusTty.out()).toContain('@codex')

    // 4. advance (compact)
    const advCli = makeCliEnv(client, 'compact')
    expect(await cmdDiscuss(advCli.ctx, ['advance', started.threadId])).toBe(EXIT_OK)
    expect(advCli.out()).toContain('winner=@claude')
    expect(advCli.out()).toContain('next_round=2')

    // 5. transcript (str, str-all-except-first, list)
    const trStr = makeCliEnv(client, 'compact')
    expect(await cmdDiscuss(trStr.ctx, ['transcript', started.threadId, '--format', 'str'])).toBe(EXIT_OK)
    expect(trStr.out().trim()).toBe('lead: Debate caching strategy\n\nclaude: Use LRU cache.')

    const trNoFirst = makeCliEnv(client, 'compact')
    expect(
      await cmdDiscuss(trNoFirst.ctx, ['transcript', started.threadId, '--format', 'str-all-except-first']),
    ).toBe(EXIT_OK)
    expect(trNoFirst.out().trim()).toBe('claude: Use LRU cache.')

    const trList = makeCliEnv(client, 'compact')
    expect(await cmdDiscuss(trList.ctx, ['transcript', started.threadId, '--format', 'list'])).toBe(EXIT_OK)
    const listParsed = JSON.parse(trList.out()) as GroupChatMessage[]
    expect(listParsed).toHaveLength(2)
    expect(listParsed[1]?.speaker).toBe('claude')

    // 6. Advance with no round-2 bids -> lull stop (tty)
    const lullCli = makeCliEnv(client, 'tty')
    expect(await cmdDiscuss(lullCli.ctx, ['advance', started.threadId])).toBe(EXIT_OK)
    expect(lullCli.out()).toContain('Discussion closed (lull)')
  })

  it('supports --score-only awaiting_winner_reply and advance --message via CLI', async () => {
    const { client } = setupBoard()

    const startCli = makeCliEnv(client, 'json')
    await cmdDiscuss(startCli.ctx, [
      'start',
      'repos/demo/so',
      'Score-only topic',
      '--agents',
      'claude,codex',
      '--score-only',
    ])
    const { threadId } = JSON.parse(startCli.out()) as { threadId: string }

    const bidCli = makeCliEnv(client.as('codex'), 'json')
    await cmdDiscuss(bidCli.ctx, ['bid', threadId, '--score', '0.88', '--rationale', 'ready to speak'])

    const waitCli = makeCliEnv(client, 'json')
    await cmdDiscuss(waitCli.ctx, ['advance', threadId])
    const waitResult = JSON.parse(waitCli.out()) as { status: string; winner: { agent: string } }
    expect(waitResult.status).toBe('awaiting_winner_reply')
    expect(waitResult.winner.agent).toBe('codex')

    const postCli = makeCliEnv(client, 'json', 'Final score-only winner message from stdin.')
    await cmdDiscuss(postCli.ctx, ['advance', threadId, '--message', '-'])
    const postResult = JSON.parse(postCli.out()) as { status: string; nextRound: number }
    expect(postResult.status).toBe('selected')
    expect(postResult.nextRound).toBe(2)

    const trCli = makeCliEnv(client, 'compact')
    await cmdDiscuss(trCli.ctx, ['transcript', threadId, '--format', 'str-all-except-first'])
    expect(trCli.out().trim()).toBe('codex: Final score-only winner message from stdin.')
  })

  it('rejects unknown subcommands and invalid CLI flags cleanly', async () => {
    const { client } = setupBoard()
    const env = makeCliEnv(client, 'compact')
    await expectClientError(() => cmdDiscuss(env.ctx, []), 'invalid_request', /usage:/)
    await expectClientError(() => cmdDiscuss(env.ctx, ['unknown']), 'invalid_request', /unknown discuss/)
    await expectClientError(
      () => cmdDiscuss(env.ctx, ['start', 'repos/demo/x', 'Topic', '--agents', 'a,b', '--recency-window', '-1']),
      'invalid_request',
      /recency-window/,
    )
    await expectClientError(
      () => cmdDiscuss(env.ctx, ['transcript', '1', '--format', 'yaml']),
      'invalid_request',
      /--format/,
    )
  })

  it('prevents bid spoofing via submitDiscussionBid and ignores forged bids posted directly to bidsChannel', async () => {
    const { client } = setupBoard()
    const started = await startDiscussion(client, {
      channel: 'repos/sec/discuss',
      topic: 'Anti-spoofing check',
      config: { agents: ['claude', 'codex'] },
    })

    // Caller authenticated as codex cannot submit a bid claiming to be claude
    await expectClientError(
      () =>
        submitDiscussionBid(client.as('codex'), {
          threadId: started.threadId,
          agent: 'claude',
          score: 0.01,
          message: 'Sabotaged claude',
        }),
      'invalid_request',
      /cannot submit a bid as "claude"/,
    )

    // Even if outsider posts a forged json#board-discuss-bid@1 block directly into bidsChannel, getDiscussionState ignores it
    const forgedPayload = JSON.stringify({
      $schema: 'board-discuss-bid@1',
      threadId: started.threadId,
      round: 1,
      agent: 'claude',
      score: 0.01,
      message: 'Forged low bid',
    })
    await client.as('outsider').post(started.bidsChannel, {
      text: `Forged\n\n\`\`\`json\n${forgedPayload}\n\`\`\``,
      labels: { 'discuss-thread': started.threadId, 'discuss-round': '1' },
    })

    const state = await getDiscussionState(client, started.threadId)
    expect(state.pendingBids).toEqual([])
    expect(state.adjustedBids).toEqual([])
  })
})
