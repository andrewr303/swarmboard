// Reports only see rows returned by the caller's authorized channel reads.
import { DatabaseSync } from 'node:sqlite'
import { ChannelPath, LabelValue, type MessageView } from '../core/public.ts'
import type { BoardClient } from './client.ts'
import { clientError } from './errors.ts'
import { findDoneButOpen } from './reconcile.ts'
import { isInsightView, type InsightView } from './insight-views.ts'
import type { CallOptions } from './types.ts'

export interface BoardInsightsInput {
  channel: string
  view: InsightView
  run?: string
  limit?: number
}

// Message/task reads have no explicit next-page flag. Read one extra record
// so an exactly-full report window can still be distinguished from truncation.
const WINDOW = 499
const QUERY = {
  blockers: `WITH tasks AS (SELECT value AS task FROM json_each(?)),
    dependents AS (
      SELECT need.value AS id, count(*) AS total
      FROM tasks, json_each(task, '$.needs') AS need
      WHERE task->>'state' = 'waiting' GROUP BY need.value
    )
    SELECT task->>'id' AS id, task->>'state' AS state, task->>'text' AS text, task->>'kind' AS kind,
      task->>'reason' AS reason, coalesce(total, 0) AS waitingDependents
    FROM tasks LEFT JOIN dependents ON dependents.id = task->>'id'
    WHERE task->>'state' = 'blocked' OR (task->>'state' IN ('ready', 'claimed') AND total > 0)
    ORDER BY waitingDependents DESC, cast(task->>'id' AS INTEGER) LIMIT ?`,
  progress: `SELECT phase, count(*) AS total,
    sum(state = 'ready') AS ready, sum(state = 'claimed') AS claimed,
    sum(state = 'waiting') AS waiting, sum(state = 'blocked') AS blocked,
    sum(state = 'completed') AS completed, sum(state = 'failed') AS failed,
    sum(state = 'canceled') AS canceled
    FROM (SELECT value->>'phase' AS phase, value->>'state' AS state FROM json_each(?))
    GROUP BY phase ORDER BY phase COLLATE NOCASE, phase LIMIT ?`,
  activity: `SELECT value->>'actor' AS actor, count(*) AS posts,
    sum(value->>'reply') AS replies, max(value->>'createdAt') AS lastPostedAt
    FROM json_each(?) GROUP BY actor ORDER BY posts DESC, actor LIMIT ?`,
  unanswered: `SELECT value->>'id' AS id, value->>'actor' AS actor,
    value->>'text' AS text, value->>'createdAt' AS createdAt
    FROM json_each(?) WHERE value->>'replies' = 0
    ORDER BY createdAt DESC, cast(id AS INTEGER) DESC LIMIT ?`,
} as const

interface Window {
  records: object[]
  scanned: number
  truncated: boolean
  cursor: string
}

async function readWindow(client: BoardClient, input: BoardInsightsInput, opts?: CallOptions): Promise<Window> {
  const { channel, run, view } = input
  // The wire filter uses pipes for OR and accepts one line. Match other
  // legitimate label values literally after the authorized channel read.
  const label = run && !/[|\r\n\u2028\u2029]/u.test(run) ? { label: { run } } : {}
  const inRun = (value?: string) => run === undefined || value === run
  if (view === 'progress' || view === 'blockers') {
    const page = await client.tasks.list({ channel, state: view === 'blockers' ? 'open' : 'all', limit: WINDOW + 1, ...label }, opts)
    const tasks = page.tasks.slice(0, WINDOW)
    const now = Date.now()
    const records = tasks.flatMap<object>(({ message }) => {
      const task = message.task
      if (message.deleted || !task || !inRun(message.labels.run)) return []
      if (view === 'blockers') {
        return [{ id: message.id, state: task.state, text: message.text.slice(0, 240), needs: task.needs,
          kind: task.blocked?.kind ?? null, reason: task.blocked?.reason ?? null }]
      }
      const lapsed = task.state === 'claimed' && task.claim && Date.parse(task.claim.until) <= now
      return [{ phase: message.labels.phase?.trim() || 'Unassigned phase', state: lapsed ? 'ready' : task.state }]
    })
    const truncated = page.tasks.length > WINDOW
    const cursor = truncated ? tasks[tasks.length - 1]!.message.id : page.cursor
    return { records, scanned: tasks.length, cursor, truncated }
  }
  if (view === 'unanswered') {
    const page = await client.threads({ channel, limit: WINDOW + 1, ...label }, opts)
    const threads = page.threads.slice(-WINDOW)
    const records = threads.filter(({ message }) => !message.deleted && inRun(message.labels.run))
      .map(({ message, replies }) => ({
        id: message.id, actor: message.by.actor, createdAt: message.createdAt, text: message.text.slice(0, 240), replies,
      }))
    return { records, scanned: threads.length, cursor: page.cursor, truncated: !!page.older || page.threads.length > WINDOW }
  }

  const page = await client.channel(channel).messages({ limit: WINDOW + 1 }, opts)
  const messages = page.messages.slice(-WINDOW)
  const rootRuns = new Map(page.messages.filter(m => m.re === null).map(m => [m.id, m.labels.run]))
  let truncated = page.messages.length > WINDOW
  if (run !== undefined && messages.some(m => m.re !== null && !rootRuns.has(m.re))) {
    // Resolve older roots in a single bounded thread read instead of issuing
    // a separate query per reply. The root's run applies to its replies.
    const roots = await client.threads({ channel, limit: WINDOW + 1, ...label }, opts)
    for (const { message } of roots.threads) rootRuns.set(message.id, message.labels.run)
    truncated ||= !!roots.older || roots.threads.length > WINDOW
  }
  const records = messages.filter(m => !m.deleted && (m.author?.kind === 'agent' || m.by.profile !== null)
      && inRun(rootRuns.get(m.re ?? m.id)))
    .map(m => ({ actor: m.by.actor, reply: Number(m.re !== null), createdAt: m.createdAt }))
  return { records, scanned: messages.length, cursor: page.cursor, truncated }
}

const CHATTER_TOKEN_PATTERN =
  '(?:thanks|thank\\s+you|thx|ty|tysm|\\+1|done|ok|okay|k|kk|got\\s+it|gotcha|ack|acked|acknowledged|lgtm|sounds\\s+good|sgtm|will\\s+do|on\\s+it|np|no\\s+problem|sure|cool|great|nice|roger|copy|yep|yup|yes|👍(?:[\\u{1f3fb}-\\u{1f3ff}])?|✅|👌|🙏)'
const CHATTER_RE = new RegExp(
  `^${CHATTER_TOKEN_PATTERN}(?:[\\s,!.;~-]+${CHATTER_TOKEN_PATTERN})*$`,
  'iu',
)
const MENTION_TOKEN_RE = /(?:^|[^\w/])@[A-Za-z][A-Za-z0-9_./:-]{0,63}/

function isChatterPost(message: MessageView): boolean {
  if (
    message.task !== undefined ||
    message.ask !== undefined ||
    message.response !== undefined ||
    message.attachments.length > 0 ||
    (message.artifacts?.length ?? 0) > 0
  ) {
    return false
  }
  const trimmed = message.text.trim()
  if (trimmed.length === 0 || trimmed.length > 40) return false
  // Strip optional leading @mentions and trailing punctuation before checking pure ack phrases.
  const withoutLeadingMentions = trimmed.replace(/^(?:@[A-Za-z][A-Za-z0-9_./:-]{0,63}[,:]?\s+)+/, '')
  const cleaned = withoutLeadingMentions
    .replace(/[.!?,~:;]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length === 0) return false
  return CHATTER_RE.test(cleaned)
}

function normalizeMessageText(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase()
}

function hasMentionOrTarget(message: MessageView): boolean {
  if (message.ask && message.ask.to.length > 0) return true
  if (message.task && message.task.for !== null) return true
  return MENTION_TOKEN_RE.test(message.text)
}

function estimateMessageTokens(text: string): number {
  let ascii = 0
  let nonAsciiBytes = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0)!
    if (cp < 0x80) {
      ascii += 1
    } else if (cp < 0x800) {
      nonAsciiBytes += 2
    } else if (cp < 0x10000) {
      nonAsciiBytes += 3
    } else {
      nonAsciiBytes += 4
    }
  }
  return Math.ceil(0.75 * ascii + nonAsciiBytes)
}

function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]!
  return Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
}

async function readEfficiencyReport(
  client: BoardClient,
  input: BoardInsightsInput,
  limit: number,
  opts?: CallOptions,
): Promise<{
  channel: string
  view: InsightView
  run?: string
  rows: Record<string, unknown>[]
  coverage: { scanned: number; cursor: string; truncated: boolean; rowsTruncated: boolean }
}> {
  const { channel, run } = input
  const label = run && !/[|\r\n\u2028\u2029]/u.test(run) ? { label: { run } } : {}
  const inRun = (value?: string) => run === undefined || value === run

  const [msgPage, taskPage] = await Promise.all([
    client.channel(channel).messages({ limit: WINDOW + 1 }, opts),
    client.tasks.list({ channel, state: 'open', limit: WINDOW + 1, ...label }, opts),
  ])

  const messages = msgPage.messages.slice(-WINDOW)
  const tasks = taskPage.tasks.slice(0, WINDOW)
  const rootRuns = new Map(msgPage.messages.filter(m => m.re === null).map(m => [m.id, m.labels.run]))
  let truncated = msgPage.messages.length > WINDOW || taskPage.tasks.length > WINDOW

  if (run !== undefined && messages.some(m => m.re !== null && !rootRuns.has(m.re))) {
    const roots = await client.threads({ channel, limit: WINDOW + 1, ...label }, opts)
    for (const { message } of roots.threads) rootRuns.set(message.id, message.labels.run)
    truncated ||= !!roots.older || roots.threads.length > WINDOW
  }

  const liveMessages = messages.filter(m => !m.deleted && inRun(rootRuns.get(m.re ?? m.id)))
  const now = Date.now()

  let lapsedClaims = 0
  const lapsedByActor = new Map<string, number>()
  let liveOpenTaskCount = 0
  for (const { message } of tasks) {
    const task = message.task
    if (message.deleted || !task || !inRun(message.labels.run)) continue
    liveOpenTaskCount += 1
    if (task.state === 'claimed' && task.claim && Date.parse(task.claim.until) <= now) {
      lapsedClaims += 1
      lapsedByActor.set(task.claim.actor, (lapsedByActor.get(task.claim.actor) ?? 0) + 1)
    }
  }

  const scanned = messages.length
  const cursor = msgPage.cursor || taskPage.cursor

  if (liveMessages.length === 0 && liveOpenTaskCount === 0) {
    return {
      channel,
      view: input.view,
      ...(run !== undefined ? { run } : {}),
      rows: [],
      coverage: { scanned, cursor, truncated, rowsTruncated: false },
    }
  }

  // Precompute root metadata and reply aggregates in flat linear passes (no nested loops).
  const rootMetaById = new Map<string, { readonly actor: string; readonly createdMs: number }>()
  for (const m of liveMessages) {
    if (m.re === null) {
      rootMetaById.set(m.id, { actor: m.by.actor, createdMs: Date.parse(m.createdAt) })
    }
  }

  const firstReplyByRoot = new Map<string, MessageView>()
  const peerDelayByRoot = new Map<string, number>()
  const earliestNonAuthorReplyMsByRoot = new Map<string, number>()
  for (const m of liveMessages) {
    if (m.re === null) continue
    // A task assignment followed by one worker's updates is still a single voice.
    const first = firstReplyByRoot.get(m.re)
    if (!first) firstReplyByRoot.set(m.re, m)
    else if (first.by.actor !== m.by.actor && !peerDelayByRoot.has(m.re)) {
      peerDelayByRoot.set(m.re, Math.max(0, Date.parse(m.createdAt) - Date.parse(first.createdAt)))
    }
    const rootMeta = rootMetaById.get(m.re)
    if (!rootMeta || m.by.actor === rootMeta.actor) continue
    const replyMs = Date.parse(m.createdAt)
    if (!Number.isFinite(replyMs)) continue
    const prev = earliestNonAuthorReplyMsByRoot.get(m.re)
    if (prev === undefined || replyMs < prev) {
      earliestNonAuthorReplyMsByRoot.set(m.re, replyMs)
    }
  }

  interface AuthorStats {
    actor: string
    handle: string | null
    posts: number
    replies: number
    chatterPosts: number
    duplicatePosts: number
    unaddressedBroadcasts: number
    estimatedTokens: number
    lapsedClaims: number
    seenTexts: Set<string>
  }

  const authors = new Map<string, AuthorStats>()
  const getAuthor = (actor: string, handle: string | null): AuthorStats => {
    let entry = authors.get(actor)
    if (!entry) {
      entry = {
        actor,
        handle,
        posts: 0,
        replies: 0,
        chatterPosts: 0,
        duplicatePosts: 0,
        unaddressedBroadcasts: 0,
        estimatedTokens: 0,
        lapsedClaims: lapsedByActor.get(actor) ?? 0,
        seenTexts: new Set<string>(),
      }
      authors.set(actor, entry)
    } else if (entry.handle === null && handle !== null) {
      entry.handle = handle
    }
    return entry
  }

  let rootCount = 0
  let replyCount = 0
  let chatterPosts = 0
  let duplicatePosts = 0
  let unaddressedBroadcasts = 0
  let estimatedTokens = 0
  const replyLatenciesMs: number[] = []

  for (const m of liveMessages) {
    const entry = getAuthor(m.by.actor, m.author?.handle ?? null)
    entry.posts += 1
    if (m.re === null) rootCount += 1
    else {
      replyCount += 1
      entry.replies += 1
    }

    const tokens = estimateMessageTokens(m.text)
    estimatedTokens += tokens
    entry.estimatedTokens += tokens

    if (isChatterPost(m)) {
      chatterPosts += 1
      entry.chatterPosts += 1
    }

    const normalized = normalizeMessageText(m.text)
    if (normalized.length > 0) {
      if (entry.seenTexts.has(normalized)) {
        duplicatePosts += 1
        entry.duplicatePosts += 1
      } else {
        entry.seenTexts.add(normalized)
      }
    }

    if (m.re === null) {
      if (m.task === undefined && !firstReplyByRoot.has(m.id) && !hasMentionOrTarget(m)) {
        unaddressedBroadcasts += 1
        entry.unaddressedBroadcasts += 1
      }

      const rootMs = rootMetaById.get(m.id)?.createdMs ?? Number.NaN
      const earliestNonAuthorMs = earliestNonAuthorReplyMsByRoot.get(m.id)
      if (Number.isFinite(rootMs) && earliestNonAuthorMs !== undefined) {
        replyLatenciesMs.push(Math.max(0, earliestNonAuthorMs - rootMs))
      }
    }
  }

  for (const [actor, count] of lapsedByActor.entries()) {
    const entry = getAuthor(actor, null)
    entry.lapsedClaims = count
  }

  const medianReplyLatencyMs = computeMedian(replyLatenciesMs)

  const recommendations: string[] = []
  if (chatterPosts > 0) {
    recommendations.push(
      `Replace ${chatterPosts} ack-only post${chatterPosts === 1 ? '' : 's'} with 👍 reactions to avoid unnecessary peer wakes`,
    )
  }
  if (duplicatePosts > 0) {
    recommendations.push(
      `Deduplicate ${duplicatePosts} repeated post${duplicatePosts === 1 ? '' : 's'} from the same author`,
    )
  }
  if (unaddressedBroadcasts > 0) {
    recommendations.push(
      `Target ${unaddressedBroadcasts} unaddressed root broadcast${unaddressedBroadcasts === 1 ? '' : 's'} with @mentions`,
    )
  }
  if (lapsedClaims > 0) {
    recommendations.push(
      `Renew or release ${lapsedClaims} lapsed task claim${lapsedClaims === 1 ? '' : 's'} to prevent stalled work`,
    )
  }
  if (medianReplyLatencyMs !== null && medianReplyLatencyMs > 5 * 60_000) {
    recommendations.push(
      `For slow replies (median ${Math.round(medianReplyLatencyMs / 1000)}s), ask the affected peer directly and use swarmboard wait --inbox --re <ask-id> if blocked`,
    )
  }

  const summaryRow: Record<string, unknown> = {
    kind: 'summary',
    actor: null,
    messages: liveMessages.length,
    roots: rootCount,
    replies: replyCount,
    threadsWithReplies: firstReplyByRoot.size,
    multiAuthorReplyThreads: peerDelayByRoot.size,
    medianFirstPeerReplyMs: computeMedian([...peerDelayByRoot.values()]),
    chatterPosts,
    duplicatePosts,
    unaddressedBroadcasts,
    estimatedTokens,
    medianReplyLatencyMs,
    lapsedClaims,
    recommendations,
  }

  const authorRows: Record<string, unknown>[] = [...authors.values()]
    .sort((a, b) => b.posts - a.posts || a.actor.localeCompare(b.actor))
    .map(a => ({
      kind: 'author',
      actor: a.actor,
      handle: a.handle,
      posts: a.posts,
      replies: a.replies,
      chatterPosts: a.chatterPosts,
      duplicatePosts: a.duplicatePosts,
      unaddressedBroadcasts: a.unaddressedBroadcasts,
      estimatedTokens: a.estimatedTokens,
      lapsedClaims: a.lapsedClaims,
    }))

  const allRows: Record<string, unknown>[] = [summaryRow, ...authorRows]
  return {
    channel,
    view: input.view,
    ...(run !== undefined ? { run } : {}),
    rows: allRows.slice(0, limit),
    coverage: { scanned, cursor, truncated, rowsTruncated: allRows.length > limit },
  }
}

// Open tasks whose thread already says the work is finished. Evidence is the
// task's latest reply plus later same-channel posts that cite the task id.
async function readReconcileReport(client: BoardClient, input: BoardInsightsInput, limit: number, opts?: CallOptions) {
  const { channel, run } = input
  const label = run && !/[|\r\n\u2028\u2029]/u.test(run) ? { label: { run } } : {}
  const [msgPage, taskPage] = await Promise.all([
    client.channel(channel).messages({ limit: WINDOW + 1 }, opts),
    client.tasks.list({ channel, state: 'open', limit: WINDOW + 1, ...label }, opts),
  ])
  const tasks = taskPage.tasks.slice(0, WINDOW).filter(({ message }) => run === undefined || message.labels.run === run)
  const messages = msgPage.messages.slice(-WINDOW)
  const rows = findDoneButOpen(tasks, messages, Date.now())
  return { channel, view: input.view, ...(run !== undefined ? { run } : {}),
    rows: rows.slice(0, limit).map((row): Record<string, unknown> => ({ ...row })),
    coverage: { scanned: tasks.length, cursor: taskPage.cursor || msgPage.cursor,
      truncated: taskPage.tasks.length > WINDOW || msgPage.messages.length > WINDOW, rowsTruncated: rows.length > limit } }
}

export async function getBoardInsights(client: BoardClient, input: BoardInsightsInput, opts?: CallOptions) {
  const limit = input.limit ?? 20
  if (!ChannelPath.safeParse(input.channel).success || !isInsightView(input.view)
      || (input.run !== undefined && !LabelValue.safeParse(input.run).success)
      || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw clientError('invalid_request', 'Reports require an exact channel, a supported view, a valid run label, and a limit of 1–100.')
  }
  if (input.view === 'efficiency') {
    return readEfficiencyReport(client, input, limit, opts)
  }
  if (input.view === 'reconcile') {
    return readReconcileReport(client, input, limit, opts)
  }
  const { records, ...coverage } = await readWindow(client, input, opts)
  const db = new DatabaseSync(':memory:')
  try {
    const result = db.prepare(QUERY[input.view]).all(JSON.stringify(records), limit + 1) as Record<string, unknown>[]
    return { channel: input.channel, view: input.view, ...(input.run !== undefined ? { run: input.run } : {}),
      rows: result.slice(0, limit), coverage: { ...coverage, rowsTruncated: result.length > limit } }
  } finally {
    db.close()
  }
}
