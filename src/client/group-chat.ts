// Turn-based self-selecting GroupChat bidding engine & board-backed cross-CLI discussion protocol.
// Thin client module: runtime imports ONLY `./errors.ts`; all other imports are type-only.
import type { MessageView, MeView, SchemaInput } from '../core/public.ts'
import type { BoardClient } from './client.ts'
import { clientError, isBoardError } from './errors.ts'
import type { CallOptions } from './types.ts'

// ---- Constants & Schemas

export const GROUP_CHAT_DEFAULTS = Object.freeze({
  name: 'dynamic-groupchat',
  description: 'Agents take turns; one speaker per turn.',
  maxLoops: 20,
  threshold: 0.5,
  recencyPenalty: 0.3,
  recencyWindow: 1,
  scoreOnlyBids: false,
})

export const BOARD_DISCUSS_SCHEMA_NAME = 'board-discuss'
export const BOARD_DISCUSS_SCHEMA_VERSION = 1
export const BOARD_DISCUSS_SCHEMA_ID = `${BOARD_DISCUSS_SCHEMA_NAME}@${BOARD_DISCUSS_SCHEMA_VERSION}`

export const BOARD_DISCUSS_BID_SCHEMA_NAME = 'board-discuss-bid'
export const BOARD_DISCUSS_BID_SCHEMA_VERSION = 1
export const BOARD_DISCUSS_BID_SCHEMA_ID = `${BOARD_DISCUSS_BID_SCHEMA_NAME}@${BOARD_DISCUSS_BID_SCHEMA_VERSION}`

/** Forgiving `board-discuss@1` metadata schema for GroupChat discussion root posts. */
export const BOARD_DISCUSS_SCHEMA: SchemaInput = {
  name: BOARD_DISCUSS_SCHEMA_NAME,
  version: BOARD_DISCUSS_SCHEMA_VERSION,
  description: 'Swarmboard turn-based self-selecting GroupChat discussion configuration.',
  schema: {
    type: 'object',
    additionalProperties: true,
    required: ['topic', 'bidsChannel', 'config'],
    properties: {
      topic: { type: 'string', minLength: 1, maxLength: 4000 },
      bidsChannel: { type: 'string', minLength: 1, maxLength: 2048 },
      config: {
        type: 'object',
        additionalProperties: true,
        required: ['agents'],
        properties: {
          name: { type: 'string', maxLength: 128 },
          description: { type: 'string', maxLength: 500 },
          agents: { type: 'array', minItems: 2, items: { type: 'string', minLength: 1, maxLength: 128 } },
          maxLoops: { type: 'integer', minimum: 1 },
          threshold: { type: 'number', minimum: 0, maximum: 1 },
          recencyPenalty: { type: 'number', minimum: 0 },
          recencyWindow: { type: 'integer', minimum: 0 },
          scoreOnlyBids: { type: 'boolean' },
        },
      },
    },
  },
}

/** Forgiving `board-discuss-bid@1` schema for agent bids posted into a discussion bids channel. */
export const BOARD_DISCUSS_BID_SCHEMA: SchemaInput = {
  name: BOARD_DISCUSS_BID_SCHEMA_NAME,
  version: BOARD_DISCUSS_BID_SCHEMA_VERSION,
  description: 'Swarmboard GroupChat agent bid submitted to a discussion bids channel.',
  schema: {
    type: 'object',
    additionalProperties: true,
    required: ['threadId', 'round', 'agent', 'score'],
    properties: {
      threadId: { type: 'string', minLength: 1, maxLength: 128 },
      round: { type: 'integer', minimum: 1 },
      agent: { type: 'string', minLength: 1, maxLength: 128 },
      score: { type: 'number', minimum: 0, maximum: 1 },
      message: { type: 'string', maxLength: 10000 },
      rationale: { type: 'string', maxLength: 2000 },
    },
  },
}

const CHANNEL_PATH_RE = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/
const SCORE_PRECISION = 1e10
const THREAD_PAGE_LIMIT = 500

// ---- Public Types

export interface GroupChatConfig {
  readonly name?: string
  readonly description?: string
  readonly agents: readonly string[]
  readonly maxLoops?: number
  readonly threshold?: number
  readonly recencyPenalty?: number
  readonly recencyWindow?: number
  readonly scoreOnlyBids?: boolean
}

export interface NormalizedGroupChatConfig {
  readonly name: string
  readonly description: string
  readonly agents: readonly string[]
  readonly maxLoops: number
  readonly threshold: number
  readonly recencyPenalty: number
  readonly recencyWindow: number
  readonly scoreOnlyBids: boolean
}

export interface GroupChatBid {
  readonly agent: string
  readonly score: number
  readonly message?: string
  readonly rationale?: string
}

export interface AdjustedBid {
  readonly agent: string
  readonly rawScore: number
  readonly penaltyApplied: number
  readonly adjustedScore: number
  readonly eligible: boolean
  readonly message?: string
  readonly rationale?: string
}

export interface RoundSelection {
  readonly status: 'selected' | 'lull' | 'max_loops'
  readonly winner: AdjustedBid | null
  readonly bids: readonly AdjustedBid[]
  readonly reason: string
}

export interface GroupChatMessage {
  readonly speaker: string
  readonly kind: 'seed' | 'turn'
  readonly content: string
  readonly round: number
  readonly messageId?: string
  readonly score?: number
  readonly adjustedScore?: number
}

export interface AgentTurnMessage {
  readonly role: 'user' | 'assistant'
  readonly content: string
  readonly name?: string
}

export type GroupChatOutputType = 'str' | 'str-all-except-first' | 'list'

export interface BidPromptContext {
  readonly agent: string
  readonly round: number
  readonly history: readonly AgentTurnMessage[]
  readonly messages: readonly GroupChatMessage[]
  readonly config: NormalizedGroupChatConfig
  readonly recentSpeakers: readonly string[]
}

export type AgentBidHandler = (
  ctx: BidPromptContext,
) => Promise<Omit<GroupChatBid, 'agent'> | GroupChatBid> | Omit<GroupChatBid, 'agent'> | GroupChatBid

export type WinnerReplyGenerator = (
  winnerAgent: string,
  history: readonly AgentTurnMessage[],
  ctx: {
    readonly round: number
    readonly bid: AdjustedBid
    readonly messages: readonly GroupChatMessage[]
    readonly config: NormalizedGroupChatConfig
  },
) => Promise<string> | string

export interface GroupChatRoundRecord {
  readonly round: number
  readonly selection: RoundSelection
  readonly postedMessageId?: string
  readonly generatedReply?: string
}

export interface RunGroupChatOptions {
  readonly config: GroupChatConfig
  readonly task: string
  readonly seedSpeaker?: string
  readonly outputType?: GroupChatOutputType
  readonly collectBid: AgentBidHandler | Readonly<Record<string, AgentBidHandler>>
  readonly generateWinnerReply?: WinnerReplyGenerator
  readonly client?: BoardClient
  readonly channel?: string
  readonly threadId?: string
  readonly callOptionsForAgent?: (agent: string) => CallOptions | undefined
  readonly callOptions?: CallOptions
}

export interface RunGroupChatResult {
  readonly config: NormalizedGroupChatConfig
  readonly status: 'lull' | 'max_loops'
  readonly stopReason: string
  readonly roundsPlayed: number
  readonly messages: readonly GroupChatMessage[]
  readonly rounds: readonly GroupChatRoundRecord[]
  readonly output: string | readonly GroupChatMessage[]
  readonly threadId?: string
  readonly channel?: string
}

export interface DiscussionMetadataBlock {
  readonly $schema?: string
  readonly topic: string
  readonly bidsChannel: string
  readonly config: NormalizedGroupChatConfig
}

export interface DiscussionBidBlock {
  readonly $schema?: string
  readonly threadId: string
  readonly round: number
  readonly agent: string
  readonly score: number
  readonly message?: string
  readonly rationale?: string
}

export type DiscussionStatus = 'open' | 'closed'
export type DiscussionCloseReason = 'lull' | 'max_loops' | 'manual' | null

export interface DiscussionBidRecord {
  readonly messageId: string
  readonly round: number
  readonly agent: string
  readonly score: number
  readonly message?: string
  readonly rationale?: string
  readonly createdAt: string
  readonly bid: GroupChatBid
}

export interface StartDiscussionOptions {
  readonly channel: string
  readonly topic: string
  readonly config: GroupChatConfig
  readonly bidsChannel?: string
}

export interface StartDiscussionResult {
  readonly threadId: string
  readonly channel: string
  readonly bidsChannel: string
  readonly topic: string
  readonly config: NormalizedGroupChatConfig
  readonly round: number
  readonly message: MessageView
}

export interface SubmitDiscussionBidOptions {
  readonly threadId: string
  readonly score: number
  readonly message?: string
  readonly rationale?: string
  readonly round?: number
  readonly agent?: string
}

export interface SubmitDiscussionBidResult {
  readonly bidMessageId: string
  readonly threadId: string
  readonly bidsChannel: string
  readonly round: number
  readonly agent: string
  readonly score: number
  readonly message?: string
  readonly rationale?: string
}

export interface DiscussionState {
  readonly threadId: string
  readonly channel: string
  readonly bidsChannel: string
  readonly topic: string
  readonly config: NormalizedGroupChatConfig
  readonly status: DiscussionStatus
  readonly closeReason: DiscussionCloseReason
  readonly round: number
  readonly postedMessagesCount: number
  readonly recentSpeakers: readonly string[]
  readonly messages: readonly GroupChatMessage[]
  readonly pendingBids: readonly DiscussionBidRecord[]
  readonly adjustedBids: readonly AdjustedBid[]
  readonly rootMessage: MessageView
}

export interface AdvanceDiscussionRoundOptions {
  readonly winnerMessage?: string
  readonly replyCallOptions?: CallOptions
}

export type AdvanceDiscussionRoundResult =
  | {
      readonly status: 'selected'
      readonly threadId: string
      readonly round: number
      readonly nextRound: number
      readonly winner: AdjustedBid
      readonly bids: readonly AdjustedBid[]
      readonly postedMessageId: string
      readonly closed: boolean
      readonly closeReason: DiscussionCloseReason
      readonly reason: string
    }
  | {
      readonly status: 'awaiting_winner_reply'
      readonly threadId: string
      readonly round: number
      readonly winner: AdjustedBid
      readonly bids: readonly AdjustedBid[]
      readonly reason: string
    }
  | {
      readonly status: 'lull' | 'max_loops'
      readonly threadId: string
      readonly round: number
      readonly winner: null
      readonly bids: readonly AdjustedBid[]
      readonly closed: true
      readonly closeReason: 'lull' | 'max_loops'
      readonly reason: string
    }

// ---- Pure Helpers

/** Trims whitespace and strips any leading `@` from an agent handle. */
export function normalizeAgentHandle(raw: string): string {
  return raw.trim().replace(/^@+/, '')
}

function agentKey(raw: string): string {
  return normalizeAgentHandle(raw).toLowerCase()
}

function roundScore(value: number): number {
  return Math.round(value * SCORE_PRECISION) / SCORE_PRECISION
}

function sanitizeLabelValue(value: string, maxLen = 256): string {
  const cleaned = value.replace(/\p{Cc}+/gu, ' ').trim()
  const chars = Array.from(cleaned)
  return chars.length <= maxLen ? cleaned : chars.slice(0, maxLen).join('')
}

function normalizeChannelPath(raw: string, fieldName: string): string {
  const cleaned = raw.trim().replace(/^#/, '')
  if (!CHANNEL_PATH_RE.test(cleaned)) {
    throw clientError(
      'invalid_request',
      `${fieldName} must be a valid channel path (lowercase letters, digits, hyphens, underscores, separated by "/")`,
    )
  }
  return cleaned
}

function normalizeThreadRef(raw: string): string {
  const cleaned = raw.trim().replace(/^#/, '')
  if (cleaned.length === 0) {
    throw clientError('invalid_request', 'threadId must not be empty')
  }
  return cleaned
}

function assertValidScore(score: number, fieldName = 'score'): number {
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) {
    throw clientError('invalid_request', `${fieldName} must be a finite number between 0 and 1`)
  }
  return score
}

function safeJsonFence(json: string): string {
  let maxTicks = 2
  for (const m of json.matchAll(/`+/g)) {
    if (m[0].length > maxTicks) maxTicks = m[0].length
  }
  return '`'.repeat(maxTicks + 1)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsePositiveInt(raw: string | undefined): number | null {
  if (raw === undefined || !/^[1-9]\d*$/.test(raw.trim())) return null
  const n = Number(raw.trim())
  return Number.isSafeInteger(n) && n >= 1 ? n : null
}

function compareMessageIdsAsc(a: MessageView, b: MessageView): number {
  const aNum = /^\d+$/.test(a.id) ? Number(a.id) : null
  const bNum = /^\d+$/.test(b.id) ? Number(b.id) : null
  if (aNum !== null && bNum !== null && aNum !== bNum) return aNum - bNum
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function matchParticipant(candidate: string | null | undefined, agents: readonly string[]): string | null {
  if (!candidate) return null
  const key = agentKey(candidate)
  if (!key) return null
  for (const agent of agents) {
    if (agentKey(agent) === key) return agent
  }
  const slash = key.lastIndexOf('/')
  if (slash >= 0 && slash + 1 < key.length) {
    const suffix = key.slice(slash + 1)
    for (const agent of agents) {
      if (agentKey(agent) === suffix) return agent
    }
  }
  return null
}

function resolveParticipantFromMe(me: MeView, agents: readonly string[]): string | null {
  const candidates: Array<string | null | undefined> = [me.profile, me.handle, me.actor]
  for (const candidate of candidates) {
    const matched = matchParticipant(candidate, agents)
    if (matched !== null) return matched
  }
  return null
}

// ---- Config Validation & Room Sizing

/** Recommended speaking threshold for room size: 0.45 for small rooms (<= 3 agents), 0.65 for larger rooms. */
export function recommendedThresholdForRoomSize(agentCount: number): number {
  if (typeof agentCount !== 'number' || !Number.isInteger(agentCount) || agentCount < 1) {
    throw clientError('invalid_request', 'agentCount must be an integer >= 1')
  }
  return agentCount <= 3 ? 0.45 : 0.65
}

/** Validates and normalizes GroupChat configuration, requiring at least 2 distinct agent handles. */
export function validateGroupChatConfig(config: GroupChatConfig): NormalizedGroupChatConfig {
  if (!isPlainObject(config)) {
    throw clientError('invalid_request', 'GroupChat config must be an object')
  }
  if (!Array.isArray(config.agents)) {
    throw clientError('invalid_request', 'GroupChat config.agents must be an array of agent handles')
  }

  const seen = new Set<string>()
  const agents: string[] = []
  for (const raw of config.agents) {
    if (typeof raw !== 'string') {
      throw clientError('invalid_request', 'each entry in config.agents must be a non-empty string')
    }
    const normalized = normalizeAgentHandle(raw)
    if (normalized.length === 0 || /\p{Cc}/u.test(normalized)) {
      throw clientError('invalid_request', `invalid agent handle "${raw}"`)
    }
    const key = normalized.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      agents.push(normalized)
    }
  }

  if (agents.length < 2) {
    throw clientError(
      'invalid_request',
      `GroupChat requires at least 2 distinct agents (got ${agents.length})`,
    )
  }

  const name = config.name === undefined ? GROUP_CHAT_DEFAULTS.name : config.name.trim()
  if (typeof config.name === 'string' && name.length === 0) {
    throw clientError('invalid_request', 'GroupChat name must not be empty')
  }
  if (config.name !== undefined && typeof config.name !== 'string') {
    throw clientError('invalid_request', 'GroupChat name must be a string')
  }

  const description =
    config.description === undefined ? GROUP_CHAT_DEFAULTS.description : config.description.trim()
  if (config.description !== undefined && typeof config.description !== 'string') {
    throw clientError('invalid_request', 'GroupChat description must be a string')
  }

  const maxLoops = config.maxLoops ?? GROUP_CHAT_DEFAULTS.maxLoops
  if (typeof maxLoops !== 'number' || !Number.isInteger(maxLoops) || maxLoops < 1) {
    throw clientError('invalid_request', 'maxLoops must be an integer >= 1')
  }

  const threshold = config.threshold ?? GROUP_CHAT_DEFAULTS.threshold
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
    throw clientError('invalid_request', 'threshold must be a finite number between 0 and 1')
  }

  const recencyPenalty = config.recencyPenalty ?? GROUP_CHAT_DEFAULTS.recencyPenalty
  if (typeof recencyPenalty !== 'number' || !Number.isFinite(recencyPenalty) || recencyPenalty < 0) {
    throw clientError('invalid_request', 'recencyPenalty must be a finite number >= 0')
  }

  const recencyWindow = config.recencyWindow ?? GROUP_CHAT_DEFAULTS.recencyWindow
  if (typeof recencyWindow !== 'number' || !Number.isInteger(recencyWindow) || recencyWindow < 0) {
    throw clientError('invalid_request', 'recencyWindow must be an integer >= 0')
  }

  const scoreOnlyBids = config.scoreOnlyBids ?? GROUP_CHAT_DEFAULTS.scoreOnlyBids
  if (typeof scoreOnlyBids !== 'boolean') {
    throw clientError('invalid_request', 'scoreOnlyBids must be a boolean')
  }

  return Object.freeze({
    name,
    description,
    agents: Object.freeze(agents),
    maxLoops,
    threshold,
    recencyPenalty,
    recencyWindow,
    scoreOnlyBids,
  })
}

// ---- Bidding & Speaker Selection

/**
 * Computes recency-adjusted bid score and eligibility for a single agent bid.
 * When `threshold` is provided, `eligible` requires `adjustedScore >= threshold` in addition to non-empty content
 * (unless `scoreOnlyBids` is true).
 */
export function computeAdjustedBid(
  bid: GroupChatBid,
  recentSpeakers: readonly string[],
  recencyWindow: number,
  recencyPenalty: number,
  scoreOnlyBids = false,
  threshold?: number,
): AdjustedBid {
  const agent = normalizeAgentHandle(bid.agent)
  if (agent.length === 0) {
    throw clientError('invalid_request', 'bid.agent must not be empty')
  }
  const rawScore = assertValidScore(bid.score, 'bid.score')
  if (typeof recencyWindow !== 'number' || !Number.isInteger(recencyWindow) || recencyWindow < 0) {
    throw clientError('invalid_request', 'recencyWindow must be an integer >= 0')
  }
  if (typeof recencyPenalty !== 'number' || !Number.isFinite(recencyPenalty) || recencyPenalty < 0) {
    throw clientError('invalid_request', 'recencyPenalty must be a finite number >= 0')
  }
  if (threshold !== undefined && (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1)) {
    throw clientError('invalid_request', 'threshold must be a finite number between 0 and 1')
  }

  const windowSlice = recencyWindow > 0 ? recentSpeakers.slice(-recencyWindow) : []
  const targetKey = agentKey(agent)
  const spokeRecently = windowSlice.some((speaker) => agentKey(speaker) === targetKey)
  const penaltyApplied = spokeRecently ? recencyPenalty : 0
  const adjustedScore = roundScore(rawScore - penaltyApplied)
  const hasContent = scoreOnlyBids ? true : typeof bid.message === 'string' && bid.message.trim().length > 0
  const meetsThreshold = threshold === undefined ? true : adjustedScore >= threshold

  return {
    agent,
    rawScore,
    penaltyApplied,
    adjustedScore,
    eligible: hasContent && meetsThreshold,
    ...(bid.message !== undefined ? { message: bid.message } : {}),
    ...(bid.rationale !== undefined ? { rationale: bid.rationale } : {}),
  }
}

/**
 * Evaluates a round's bids against recency penalties, threshold, empty-reply filtering, and `maxLoops`.
 * Deterministic tie-breaking: highest `adjustedScore`, then highest `rawScore`, then index in `config.agents`.
 */
export function selectRoundWinner(
  bids: readonly GroupChatBid[],
  config: NormalizedGroupChatConfig,
  recentSpeakers: readonly string[],
  postedMessagesCount: number,
): RoundSelection {
  if (typeof postedMessagesCount !== 'number' || !Number.isInteger(postedMessagesCount) || postedMessagesCount < 0) {
    throw clientError('invalid_request', 'postedMessagesCount must be an integer >= 0')
  }

  if (postedMessagesCount >= config.maxLoops) {
    return {
      status: 'max_loops',
      winner: null,
      bids: [],
      reason: `Reached maxLoops cap (${config.maxLoops})`,
    }
  }

  const participantByKey = new Map<string, { readonly canonical: string; readonly index: number }>()
  config.agents.forEach((agent, index) => {
    participantByKey.set(agentKey(agent), { canonical: agent, index })
  })

  // Keep only bids from configured participants; latest bid wins when an agent bids multiple times in a round.
  const latestByKey = new Map<string, GroupChatBid>()
  for (const bid of bids) {
    const key = agentKey(bid.agent)
    const entry = participantByKey.get(key)
    if (!entry) continue
    latestByKey.set(key, { ...bid, agent: entry.canonical })
  }

  const adjusted: AdjustedBid[] = []
  for (const bid of latestByKey.values()) {
    adjusted.push(
      computeAdjustedBid(
        bid,
        recentSpeakers,
        config.recencyWindow,
        config.recencyPenalty,
        config.scoreOnlyBids,
        config.threshold,
      ),
    )
  }

  adjusted.sort((a, b) => {
    if (b.adjustedScore !== a.adjustedScore) return b.adjustedScore - a.adjustedScore
    if (b.rawScore !== a.rawScore) return b.rawScore - a.rawScore
    const idxA = participantByKey.get(agentKey(a.agent))?.index ?? Number.MAX_SAFE_INTEGER
    const idxB = participantByKey.get(agentKey(b.agent))?.index ?? Number.MAX_SAFE_INTEGER
    return idxA - idxB
  })

  const eligible = adjusted.filter((bid) => bid.eligible)
  if (eligible.length === 0) {
    return {
      status: 'lull',
      winner: null,
      bids: adjusted,
      reason: 'Conversational lull: no adjusted bid cleared threshold',
    }
  }

  const winner = eligible[0]!
  return {
    status: 'selected',
    winner,
    bids: adjusted,
    reason: `${winner.agent} selected (adjusted=${winner.adjustedScore}, raw=${winner.rawScore}, penalty=${winner.penaltyApplied})`,
  }
}

// ---- Conversation Framing & Transcript Formatting

/**
 * Frames transcript messages from one agent's perspective:
 * seed prompt as `user`, the agent's own prior replies as `assistant`, and peer replies as `user` labeled `Name: content`.
 */
export function buildAgentHistory(
  messages: readonly GroupChatMessage[],
  forAgent: string,
): readonly AgentTurnMessage[] {
  const targetKey = agentKey(forAgent)
  return messages.map((msg): AgentTurnMessage => {
    if (msg.kind === 'seed') {
      return { role: 'user', content: msg.content }
    }
    if (agentKey(msg.speaker) === targetKey) {
      return { role: 'assistant', name: msg.speaker, content: msg.content }
    }
    return { role: 'user', name: msg.speaker, content: `${msg.speaker}: ${msg.content}` }
  })
}

export function formatTranscript(
  messages: readonly GroupChatMessage[],
  outputType: 'list',
): readonly GroupChatMessage[]
export function formatTranscript(
  messages: readonly GroupChatMessage[],
  outputType?: 'str' | 'str-all-except-first',
): string
export function formatTranscript(
  messages: readonly GroupChatMessage[],
  outputType?: GroupChatOutputType,
): string | readonly GroupChatMessage[]
export function formatTranscript(
  messages: readonly GroupChatMessage[],
  outputType: GroupChatOutputType = 'str',
): string | readonly GroupChatMessage[] {
  if (outputType === 'list') {
    return [...messages]
  }
  if (outputType === 'str') {
    return messages.map((m) => `${m.speaker}: ${m.content}`).join('\n\n')
  }
  if (outputType === 'str-all-except-first') {
    return messages
      .slice(1)
      .map((m) => `${m.speaker}: ${m.content}`)
      .join('\n\n')
  }
  throw clientError(
    'invalid_request',
    `invalid outputType "${String(outputType)}" (expected "str", "str-all-except-first", or "list")`,
  )
}

// ---- Structured Block Persistence & Parsing

async function postWithStructuredBlock(
  client: BoardClient,
  channel: string,
  summaryText: string,
  schemaDef: SchemaInput,
  payload: Record<string, unknown>,
  labels: Record<string, string>,
  callOpts?: CallOptions,
  extraSchemasToRegister: readonly SchemaInput[] = [],
): Promise<MessageView> {
  const schemaId = `${schemaDef.name}@${schemaDef.version}`
  const json = JSON.stringify(payload, null, 2)
  const fence = safeJsonFence(json)
  const structuredText = `${summaryText}\n\n${fence}json#${schemaId}\n${json}\n${fence}`

  try {
    return await client.post(channel, { text: structuredText, labels }, callOpts)
  } catch (err) {
    if (!isBoardError(err) || err.code !== 'schema_not_found') throw err
  }

  let registered = false
  try {
    await client.createSchema(schemaDef, callOpts)
    registered = true
  } catch (err) {
    if (
      !isBoardError(err) ||
      !['forbidden', 'schema_immutable', 'not_supported', 'reserved_schema'].includes(err.code)
    ) {
      throw err
    }
  }

  if (registered) {
    for (const extra of extraSchemasToRegister) {
      try {
        await client.createSchema(extra, callOpts)
      } catch {
        // Opportunistic registration for companion schema; bid posters still have a fallback path.
      }
    }
    try {
      return await client.post(channel, { text: structuredText, labels }, callOpts)
    } catch (err) {
      if (!isBoardError(err) || err.code !== 'schema_not_found') throw err
    }
  }

  const fallbackPayload = { $schema: schemaId, ...payload }
  const fallbackJson = JSON.stringify(fallbackPayload, null, 2)
  const fallbackFence = safeJsonFence(fallbackJson)
  const fallbackText = `${summaryText}\n\n${fallbackFence}json\n${fallbackJson}\n${fallbackFence}`
  return client.post(channel, { text: fallbackText, labels }, callOpts)
}

function extractFencedJsonBlocks(text: string): ReadonlyArray<{ readonly info: string; readonly data: Record<string, unknown> }> {
  const lines = text.split(/\r?\n/)
  const out: Array<{ readonly info: string; readonly data: Record<string, unknown> }> = []
  let openChar: '`' | '~' | null = null
  let openLen = 0
  let openInfo = ''
  let bodyLines: string[] = []

  for (const line of lines) {
    if (openChar === null) {
      const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (!m) continue
      const fence = m[1]!
      const info = m[2]!.trim()
      if (fence[0] === '`' && info.includes('`')) continue
      openChar = fence[0] as '`' | '~'
      openLen = fence.length
      openInfo = info
      bodyLines = []
      continue
    }

    const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
    if (close && close[1]![0] === openChar && close[1]!.length >= openLen) {
      if (openInfo === 'json' || openInfo.startsWith('json#')) {
        try {
          const parsed = JSON.parse(bodyLines.join('\n')) as unknown
          if (isPlainObject(parsed)) {
            out.push({ info: openInfo, data: parsed })
          }
        } catch {
          // Ignore malformed non-protocol JSON blocks.
        }
      }
      openChar = null
      openLen = 0
      openInfo = ''
      bodyLines = []
      continue
    }

    bodyLines.push(line)
  }

  return out
}

function findStructuredBlock(
  message: MessageView,
  schemaName: string,
  version: number,
): Record<string, unknown> | null {
  for (const block of message.blocks) {
    if (block.schema === schemaName && block.version === version && isPlainObject(block.data)) {
      return block.data
    }
  }
  const schemaId = `${schemaName}@${version}`
  const fenced = extractFencedJsonBlocks(message.text)
  for (const entry of fenced) {
    if (entry.info === `json#${schemaId}`) return entry.data
    if (entry.info === 'json' && entry.data['$schema'] === schemaId) return entry.data
  }
  return null
}

async function readFullThread(
  client: BoardClient,
  threadId: string,
  callOpts?: CallOptions,
): Promise<{ readonly root: MessageView; readonly replies: readonly MessageView[] }> {
  const first = await client.thread(threadId, { limit: THREAD_PAGE_LIMIT }, callOpts)
  const replies: MessageView[] = [...first.replies]
  let page = first
  while (page.replies.length === THREAD_PAGE_LIMIT) {
    const lastId = page.replies.at(-1)?.id
    if (!lastId) break
    page = await client.thread(threadId, { after: lastId, limit: THREAD_PAGE_LIMIT }, callOpts)
    if (page.replies.length === 0) break
    replies.push(...page.replies)
  }
  return { root: first.message, replies }
}

function parseDiscussionMetadata(root: MessageView): DiscussionMetadataBlock {
  const data = findStructuredBlock(root, BOARD_DISCUSS_SCHEMA_NAME, BOARD_DISCUSS_SCHEMA_VERSION)
  if (!data) {
    throw clientError(
      'invalid_request',
      `thread #${root.id} is not a GroupChat discussion (missing ${BOARD_DISCUSS_SCHEMA_ID} metadata)`,
    )
  }
  const topic = typeof data['topic'] === 'string' ? data['topic'].trim() : ''
  if (topic.length === 0) {
    throw clientError('invalid_request', `discussion #${root.id} metadata is missing a valid topic`)
  }
  const bidsChannel = typeof data['bidsChannel'] === 'string' ? data['bidsChannel'].trim() : ''
  if (!CHANNEL_PATH_RE.test(bidsChannel)) {
    throw clientError('invalid_request', `discussion #${root.id} metadata is missing a valid bidsChannel`)
  }
  const rawConfig = data['config']
  if (!isPlainObject(rawConfig)) {
    throw clientError('invalid_request', `discussion #${root.id} metadata is missing config`)
  }
  const config = validateGroupChatConfig(rawConfig as unknown as GroupChatConfig)
  return { topic, bidsChannel, config }
}

function resolveParticipantFromAuthor(msg: MessageView, agents: readonly string[]): string | null {
  const candidates: Array<string | null | undefined> = [msg.by.profile, msg.author?.handle, msg.by.actor]
  for (const candidate of candidates) {
    const matched = matchParticipant(candidate, agents)
    if (matched !== null) return matched
  }
  return null
}

function parseBidRecord(
  msg: MessageView,
  expectedThreadId: string,
  expectedRound: number,
  agents: readonly string[],
): DiscussionBidRecord | null {
  if (msg.deleted) return null
  const data = findStructuredBlock(msg, BOARD_DISCUSS_BID_SCHEMA_NAME, BOARD_DISCUSS_BID_SCHEMA_VERSION)
  if (!data) return null
  const threadId = typeof data['threadId'] === 'string' ? normalizeThreadRef(data['threadId']) : null
  const round = typeof data['round'] === 'number' && Number.isInteger(data['round']) ? data['round'] : null
  const score = typeof data['score'] === 'number' && Number.isFinite(data['score']) ? data['score'] : null
  if (threadId !== expectedThreadId || round !== expectedRound || score === null || score < 0 || score > 1) {
    return null
  }
  // Bind bid identity to the authenticated message author so no peer can spoof another agent's bid.
  const authorParticipant = resolveParticipantFromAuthor(msg, agents)
  if (!authorParticipant) return null
  const claimedAgent = typeof data['agent'] === 'string' ? matchParticipant(data['agent'], agents) : authorParticipant
  if (!claimedAgent || agentKey(claimedAgent) !== agentKey(authorParticipant)) return null
  const canonicalAgent = authorParticipant
  const message = typeof data['message'] === 'string' ? data['message'] : undefined
  const rationale = typeof data['rationale'] === 'string' ? data['rationale'] : undefined
  const bid: GroupChatBid = {
    agent: canonicalAgent,
    score,
    ...(message !== undefined ? { message } : {}),
    ...(rationale !== undefined ? { rationale } : {}),
  }
  return {
    messageId: msg.id,
    round,
    agent: canonicalAgent,
    score,
    ...(message !== undefined ? { message } : {}),
    ...(rationale !== undefined ? { rationale } : {}),
    createdAt: msg.createdAt,
    bid,
  }
}

// ---- In-Process / SDK Orchestrator

/**
 * Runs a turn-based self-selecting GroupChat loop in-process, optionally backed by a Swarmboard thread.
 * When `client` is provided, only the seed prompt and winning replies are posted to the thread; losing bids are never posted.
 */
export async function runGroupChat(opts: RunGroupChatOptions): Promise<RunGroupChatResult> {
  const config = validateGroupChatConfig(opts.config)
  const outputType = opts.outputType ?? 'str'
  if (outputType !== 'str' && outputType !== 'str-all-except-first' && outputType !== 'list') {
    throw clientError(
      'invalid_request',
      `invalid outputType "${String(outputType)}" (expected "str", "str-all-except-first", or "list")`,
    )
  }

  const resolveBidHandler = (agent: string): AgentBidHandler => {
    if (typeof opts.collectBid === 'function') return opts.collectBid
    const direct = opts.collectBid[agent]
    if (typeof direct === 'function') return direct
    const key = agentKey(agent)
    for (const [name, fn] of Object.entries(opts.collectBid)) {
      if (agentKey(name) === key && typeof fn === 'function') return fn
    }
    throw clientError('invalid_request', `missing bid handler for agent "${agent}"`)
  }
  // Eagerly verify every configured agent has a bid handler before posting anything.
  for (const agent of config.agents) {
    resolveBidHandler(agent)
  }

  const seedSpeaker = opts.seedSpeaker?.trim() || 'user'
  const messages: GroupChatMessage[] = []
  const recentSpeakers: string[] = []
  const rounds: GroupChatRoundRecord[] = []
  let threadId: string | undefined
  let channel: string | undefined

  if (opts.client) {
    if (opts.threadId !== undefined) {
      const ref = normalizeThreadRef(opts.threadId)
      const { root, replies } = await readFullThread(opts.client, ref, opts.callOptions)
      threadId = root.id
      channel = root.channel
      const maybeMeta = findStructuredBlock(root, BOARD_DISCUSS_SCHEMA_NAME, BOARD_DISCUSS_SCHEMA_VERSION)
      const seedContent =
        maybeMeta && typeof maybeMeta['topic'] === 'string' && maybeMeta['topic'].trim().length > 0
          ? maybeMeta['topic'].trim()
          : root.text
      messages.push({
        speaker: seedSpeaker,
        kind: 'seed',
        content: seedContent,
        round: 0,
        messageId: root.id,
      })
      for (const reply of replies) {
        if (reply.deleted) continue
        const rawSpeaker = reply.labels['discuss-speaker'] ?? reply.by.profile ?? reply.author?.handle ?? reply.by.actor
        const speaker = matchParticipant(rawSpeaker, config.agents) ?? rawSpeaker
        const turnRound = parsePositiveInt(reply.labels['discuss-turn']) ?? messages.length
        messages.push({
          speaker,
          kind: 'turn',
          content: reply.text,
          round: turnRound,
          messageId: reply.id,
        })
        recentSpeakers.push(speaker)
      }
      if (root.labels['discuss'] !== 'open') {
        await opts.client.label(threadId, { set: { discuss: 'open' } }, opts.callOptions)
      }
    } else if (opts.channel !== undefined) {
      const cleanChannel = normalizeChannelPath(opts.channel, 'channel')
      if (typeof opts.task !== 'string' || opts.task.trim().length === 0) {
        throw clientError('invalid_request', 'task must not be empty')
      }
      const root = await opts.client.post(
        cleanChannel,
        { text: opts.task, labels: { discuss: 'open' } },
        opts.callOptions,
      )
      threadId = root.id
      channel = root.channel
      messages.push({
        speaker: seedSpeaker,
        kind: 'seed',
        content: opts.task,
        round: 0,
        messageId: root.id,
      })
    } else {
      throw clientError('invalid_request', 'when client is provided, either channel or threadId is required')
    }
  } else {
    if (typeof opts.task !== 'string' || opts.task.trim().length === 0) {
      throw clientError('invalid_request', 'task must not be empty')
    }
    messages.push({
      speaker: seedSpeaker,
      kind: 'seed',
      content: opts.task,
      round: 0,
    })
  }

  let status: 'lull' | 'max_loops' = 'max_loops'
  let stopReason = `Reached maxLoops cap (${config.maxLoops})`
  let round = recentSpeakers.length + 1

  while (true) {
    if (messages.length >= config.maxLoops) {
      status = 'max_loops'
      stopReason = `Reached maxLoops cap (${config.maxLoops})`
      if (opts.client && threadId) {
        await opts.client.label(
          threadId,
          { set: { discuss: 'closed', discuss_stop: 'max_loops' } },
          opts.callOptions,
        )
      }
      break
    }

    const roundSnapshot = [...messages]
    const speakersSnapshot = [...recentSpeakers]

    const rawBids = await Promise.all(
      config.agents.map(async (agent): Promise<GroupChatBid> => {
        const history = buildAgentHistory(roundSnapshot, agent)
        const result = await resolveBidHandler(agent)({
          agent,
          round,
          history,
          messages: roundSnapshot,
          config,
          recentSpeakers: speakersSnapshot,
        })
        return { ...result, agent }
      }),
    )

    const selection = selectRoundWinner(rawBids, config, recentSpeakers, messages.length)
    if (selection.status !== 'selected') {
      rounds.push({ round, selection })
      status = selection.status
      stopReason = selection.reason
      if (opts.client && threadId) {
        await opts.client.label(
          threadId,
          { set: { discuss: 'closed', discuss_stop: selection.status } },
          opts.callOptions,
        )
      }
      break
    }

    const winner = selection.winner!
    let replyText: string
    let generatedReply: string | undefined

    if (config.scoreOnlyBids) {
      if (opts.generateWinnerReply) {
        const winnerHistory = buildAgentHistory(roundSnapshot, winner.agent)
        generatedReply = await opts.generateWinnerReply(winner.agent, winnerHistory, {
          round,
          bid: winner,
          messages: roundSnapshot,
          config,
        })
        if (typeof generatedReply !== 'string' || generatedReply.trim().length === 0) {
          const declinedSelection: RoundSelection = {
            status: 'lull',
            winner: null,
            bids: selection.bids,
            reason: `Conversational lull: winning agent "${winner.agent}" returned an empty reply`,
          }
          rounds.push({ round, selection: declinedSelection })
          status = 'lull'
          stopReason = declinedSelection.reason
          if (opts.client && threadId) {
            await opts.client.label(
              threadId,
              { set: { discuss: 'closed', discuss_stop: 'lull' } },
              opts.callOptions,
            )
          }
          break
        }
        replyText = generatedReply
      } else if (typeof winner.message === 'string' && winner.message.trim().length > 0) {
        replyText = winner.message
      } else {
        throw clientError(
          'invalid_request',
          'scoreOnlyBids requires generateWinnerReply when the winning bid does not include a message',
        )
      }
    } else {
      replyText = winner.message!
    }

    let postedMessageId: string | undefined
    if (opts.client && threadId) {
      const replyCallOpts = opts.callOptionsForAgent?.(winner.agent) ?? opts.callOptions
      const posted = await opts.client.reply(
        threadId,
        {
          text: replyText,
          labels: {
            'discuss-turn': String(round),
            'discuss-speaker': sanitizeLabelValue(winner.agent),
          },
        },
        replyCallOpts,
      )
      postedMessageId = posted.id
    }

    messages.push({
      speaker: winner.agent,
      kind: 'turn',
      content: replyText,
      round,
      ...(postedMessageId !== undefined ? { messageId: postedMessageId } : {}),
      score: winner.rawScore,
      adjustedScore: winner.adjustedScore,
    })
    recentSpeakers.push(winner.agent)
    rounds.push({
      round,
      selection,
      ...(postedMessageId !== undefined ? { postedMessageId } : {}),
      ...(generatedReply !== undefined ? { generatedReply } : {}),
    })
    round += 1
  }

  return {
    config,
    status,
    stopReason,
    roundsPlayed: rounds.length,
    messages,
    rounds,
    output: formatTranscript(messages, outputType),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(channel !== undefined ? { channel } : {}),
  }
}

// ---- Cross-CLI Board-Backed Discussion Protocol

/**
 * Starts a board-backed cross-CLI GroupChat discussion.
 * Posts the root thread in `channel` with a `json#board-discuss@1` metadata block, labels `{ discuss: 'open', discuss_round: '1' }`,
 * and `@mentions` every participating agent.
 */
export async function startDiscussion(
  client: BoardClient,
  opts: StartDiscussionOptions,
  callOpts?: CallOptions,
): Promise<StartDiscussionResult> {
  const config = validateGroupChatConfig(opts.config)
  const channel = normalizeChannelPath(opts.channel, 'channel')
  const topic = typeof opts.topic === 'string' ? opts.topic.trim() : ''
  if (topic.length === 0) {
    throw clientError('invalid_request', 'discussion topic must not be empty')
  }
  const bidsChannel = opts.bidsChannel
    ? normalizeChannelPath(opts.bidsChannel, 'bidsChannel')
    : normalizeChannelPath(`${channel}/bids`, 'bidsChannel')

  const mentions = config.agents.map((agent) => `@${agent}`).join(' ')
  const summary = `[GroupChat: ${config.name}] ${topic}\n\nParticipants: ${mentions} | Bids: #${bidsChannel}`
  const payload: Record<string, unknown> = {
    topic,
    bidsChannel,
    config: { ...config, agents: [...config.agents] },
  }

  const message = await postWithStructuredBlock(
    client,
    channel,
    summary,
    BOARD_DISCUSS_SCHEMA,
    payload,
    { discuss: 'open', discuss_round: '1' },
    callOpts,
    [BOARD_DISCUSS_BID_SCHEMA],
  )

  return {
    threadId: message.id,
    channel: message.channel,
    bidsChannel,
    topic,
    config,
    round: 1,
    message,
  }
}

/**
 * Reads a board-backed GroupChat discussion's full state: main thread turns, recent speakers,
 * pending bids for the active round from `bidsChannel`, and recency-adjusted bid evaluations.
 */
export async function getDiscussionState(
  client: BoardClient,
  threadId: string,
  callOpts?: CallOptions,
): Promise<DiscussionState> {
  const ref = normalizeThreadRef(threadId)
  const { root, replies } = await readFullThread(client, ref, callOpts)
  const meta = parseDiscussionMetadata(root)
  const { config, bidsChannel, topic } = meta

  const status: DiscussionStatus = root.labels['discuss'] === 'closed' ? 'closed' : 'open'
  const rawStop = root.labels['discuss_stop']
  const closeReason: DiscussionCloseReason =
    status === 'closed'
      ? rawStop === 'lull' || rawStop === 'max_loops' || rawStop === 'manual'
        ? rawStop
        : 'manual'
      : null

  const seedSpeaker = root.by.profile ?? root.author?.handle ?? 'user'
  const messages: GroupChatMessage[] = [
    {
      speaker: seedSpeaker,
      kind: 'seed',
      content: topic,
      round: 0,
      messageId: root.id,
    },
  ]
  const recentSpeakers: string[] = []

  for (const reply of replies) {
    if (reply.deleted) continue
    const rawSpeaker = reply.labels['discuss-speaker'] ?? reply.by.profile ?? reply.author?.handle ?? reply.by.actor
    const speaker = matchParticipant(rawSpeaker, config.agents) ?? rawSpeaker
    const turnRound = parsePositiveInt(reply.labels['discuss-turn']) ?? recentSpeakers.length + 1
    messages.push({
      speaker,
      kind: 'turn',
      content: reply.text,
      round: turnRound,
      messageId: reply.id,
    })
    recentSpeakers.push(speaker)
  }

  const round = parsePositiveInt(root.labels['discuss_round']) ?? recentSpeakers.length + 1

  const bidsPage = await client.threads(
    {
      channel: bidsChannel,
      label: { 'discuss-thread': root.id, 'discuss-round': String(round) },
      order: 'chronological',
      limit: THREAD_PAGE_LIMIT,
    },
    callOpts,
  )

  const sortedBidMessages = bidsPage.threads
    .map((entry) => entry.message)
    .filter((msg) => !msg.deleted)
    .sort(compareMessageIdsAsc)

  const pendingBids: DiscussionBidRecord[] = []
  for (const bidMsg of sortedBidMessages) {
    const parsed = parseBidRecord(bidMsg, root.id, round, config.agents)
    if (parsed) pendingBids.push(parsed)
  }

  const previewConfig: NormalizedGroupChatConfig = {
    ...config,
    maxLoops: Math.max(config.maxLoops, messages.length + 1),
  }
  const adjustedBids = selectRoundWinner(
    pendingBids.map((entry) => entry.bid),
    previewConfig,
    recentSpeakers,
    messages.length,
  ).bids

  return {
    threadId: root.id,
    channel: root.channel,
    bidsChannel,
    topic,
    config,
    status,
    closeReason,
    round,
    postedMessagesCount: messages.length,
    recentSpeakers,
    messages,
    pendingBids,
    adjustedBids,
    rootMessage: root,
  }
}

/**
 * Submits an agent bid to the discussion's dedicated `bidsChannel` (never posting bids into the main discussion thread).
 */
export async function submitDiscussionBid(
  client: BoardClient,
  opts: SubmitDiscussionBidOptions,
  callOpts?: CallOptions,
): Promise<SubmitDiscussionBidResult> {
  const score = assertValidScore(opts.score, 'score')
  const state = await getDiscussionState(client, opts.threadId, callOpts)

  if (state.status !== 'open') {
    throw clientError(
      'invalid_request',
      `discussion #${state.threadId} is closed${state.closeReason ? ` (${state.closeReason})` : ''}`,
    )
  }

  let round = state.round
  if (opts.round !== undefined) {
    if (typeof opts.round !== 'number' || !Number.isInteger(opts.round) || opts.round < 1) {
      throw clientError('invalid_request', 'round must be an integer >= 1')
    }
    if (opts.round !== state.round) {
      throw clientError(
        'invalid_request',
        `discussion #${state.threadId} is on round ${state.round}, not round ${opts.round}`,
      )
    }
    round = opts.round
  }

  const me = await client.me(callOpts)
  const callerAgent = resolveParticipantFromMe(me, state.config.agents)
  if (!callerAgent) {
    throw clientError(
      'invalid_request',
      `caller "${me.profile ?? me.handle}" is not a participant in discussion #${state.threadId} (participants: ${state.config.agents.join(', ')})`,
    )
  }
  if (opts.agent !== undefined) {
    const requested = matchParticipant(opts.agent, state.config.agents)
    if (!requested || agentKey(requested) !== agentKey(callerAgent)) {
      throw clientError(
        'invalid_request',
        `cannot submit a bid as "${opts.agent}" while authenticated as "${callerAgent}"`,
      )
    }
  }
  const canonicalAgent = callerAgent

  const trimmedMessage = typeof opts.message === 'string' ? opts.message.trim() : ''
  if (!state.config.scoreOnlyBids && trimmedMessage.length === 0) {
    throw clientError(
      'invalid_request',
      'bid message must not be empty unless scoreOnlyBids is enabled for this discussion',
    )
  }

  const trimmedRationale = typeof opts.rationale === 'string' ? opts.rationale.trim() : ''
  const payload: Record<string, unknown> = {
    threadId: state.threadId,
    round,
    agent: canonicalAgent,
    score,
    ...(trimmedMessage.length > 0 ? { message: opts.message } : {}),
    ...(trimmedRationale.length > 0 ? { rationale: trimmedRationale } : {}),
  }

  const summary = `Bid @${canonicalAgent} on #${state.threadId} round ${round}: score=${score}${
    trimmedRationale.length > 0 ? ` — ${trimmedRationale}` : ''
  }`

  const bidMessage = await postWithStructuredBlock(
    client,
    state.bidsChannel,
    summary,
    BOARD_DISCUSS_BID_SCHEMA,
    payload,
    {
      'discuss-thread': state.threadId,
      'discuss-round': String(round),
    },
    callOpts,
  )

  return {
    bidMessageId: bidMessage.id,
    threadId: state.threadId,
    bidsChannel: state.bidsChannel,
    round,
    agent: canonicalAgent,
    score,
    ...(trimmedMessage.length > 0 ? { message: opts.message } : {}),
    ...(trimmedRationale.length > 0 ? { rationale: trimmedRationale } : {}),
  }
}

/**
 * Evaluates all pending bids for the active round, posting ONLY the winning agent's reply into the main thread,
 * returning `awaiting_winner_reply` in `scoreOnlyBids` mode when no message is available yet,
 * or cleanly closing the discussion on `lull` or `max_loops` without posting noise.
 */
export async function advanceDiscussionRound(
  client: BoardClient,
  threadId: string,
  opts?: AdvanceDiscussionRoundOptions,
  callOpts?: CallOptions,
): Promise<AdvanceDiscussionRoundResult> {
  const state = await getDiscussionState(client, threadId, callOpts)

  if (state.status !== 'open') {
    throw clientError(
      'invalid_request',
      `discussion #${state.threadId} is already closed${state.closeReason ? ` (${state.closeReason})` : ''}`,
    )
  }

  const selection = selectRoundWinner(
    state.pendingBids.map((entry) => entry.bid),
    state.config,
    state.recentSpeakers,
    state.postedMessagesCount,
  )

  if (selection.status === 'lull' || selection.status === 'max_loops') {
    await client.label(
      state.threadId,
      { set: { discuss: 'closed', discuss_stop: selection.status } },
      callOpts,
    )
    return {
      status: selection.status,
      threadId: state.threadId,
      round: state.round,
      winner: null,
      bids: selection.bids,
      closed: true,
      closeReason: selection.status,
      reason: selection.reason,
    }
  }

  const winner = selection.winner!
  const explicitMessage = typeof opts?.winnerMessage === 'string' && opts.winnerMessage.trim().length > 0
    ? opts.winnerMessage
    : undefined
  const bidMessage = typeof winner.message === 'string' && winner.message.trim().length > 0
    ? winner.message
    : undefined
  const replyText = explicitMessage ?? bidMessage

  if (replyText === undefined) {
    return {
      status: 'awaiting_winner_reply',
      threadId: state.threadId,
      round: state.round,
      winner,
      bids: selection.bids,
      reason: `${winner.agent} won round ${state.round} (adjusted=${winner.adjustedScore}); awaiting winner reply`,
    }
  }

  const posted = await client.reply(
    state.threadId,
    {
      text: replyText,
      labels: {
        'discuss-turn': String(state.round),
        'discuss-speaker': sanitizeLabelValue(winner.agent),
      },
    },
    opts?.replyCallOptions ?? callOpts,
  )

  const newPostedCount = state.postedMessagesCount + 1
  const nextRound = state.round + 1
  const hitMaxLoops = newPostedCount >= state.config.maxLoops

  if (hitMaxLoops) {
    await client.label(
      state.threadId,
      { set: { discuss: 'closed', discuss_stop: 'max_loops', discuss_round: String(nextRound) } },
      callOpts,
    )
  } else {
    await client.label(
      state.threadId,
      { set: { discuss: 'open', discuss_round: String(nextRound) } },
      callOpts,
    )
  }

  return {
    status: 'selected',
    threadId: state.threadId,
    round: state.round,
    nextRound,
    winner,
    bids: selection.bids,
    postedMessageId: posted.id,
    closed: hitMaxLoops,
    closeReason: hitMaxLoops ? 'max_loops' : null,
    reason: hitMaxLoops
      ? `${selection.reason}; reached maxLoops cap (${state.config.maxLoops})`
      : selection.reason,
  }
}
