// Ask lists, the per-viewer inbox rows, and the digest additions (asks waiting, nudges).
import type { DatabaseSync } from 'node:sqlite'
import type { Access, CallerContext, StoredMessage } from '../board-service.ts'
import type { TaskState } from '../schemas.ts'
import { excerptOf, recipientKeysOf } from '../social.ts'
import {
  askFallback,
  askIsActionable,
  askIsStale,
  askView,
  decidingResponses,
  type AskRow,
} from './asks.ts'
import {
  authorOfActor,
  channelScopeSql,
  handleOfActor,
  messageArtifacts,
  projectOfChannel,
  shortHandle,
  type CollabHost,
} from './host.ts'
import {
  compareInboxRows,
  INBOX_SECTIONS,
  inboxSectionOf,
  OWN_AGENT_STUCK_AFTER_MS,
  type InboxAskFacts,
  type InboxSection,
} from './inbox-sections.ts'
import {
  AsksQuerySchema,
  InboxRowsQuerySchema,
  type AgentInboxCollabFields,
  type ArtifactKind,
  type AskDigest,
  type AskListItem,
  type InboxRow,
  type InboxRowsPage,
  type Nudge,
} from './schemas.ts'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

function firstLine(text: string, max: number): string {
  const line = text.split(/\r?\n/).find((candidate) => candidate.trim().length > 0) ?? ''
  return excerptOf(line, max)
}

function subchannelOfChannel(channel: string): string | undefined {
  if (channel.startsWith('repos/')) {
    const rest = channel.slice('repos/'.length)
    const slash = rest.indexOf('/')
    return slash >= 0 && slash + 1 < rest.length ? rest.slice(slash + 1) : undefined
  }
  if (channel.startsWith('swarms/')) {
    const rest = channel.slice('swarms/'.length)
    return rest.length > 0 ? rest : undefined
  }
  return undefined
}

function recipientIds(db: DatabaseSync, askId: number): Array<{ recipient: string; answered_at: string | null; declined_at: string | null }> {
  return db
    .prepare('SELECT recipient, answered_at, declined_at FROM board_ask_recipients WHERE message_id = ?')
    .all(askId) as Array<{ recipient: string; answered_at: string | null; declined_at: string | null }>
}

// ---------------------------------------------------------------------------------------------
// asks
// ---------------------------------------------------------------------------------------------

function askListItem(host: CollabHost, access: Access, row: AskRow, caller: CallerContext, decision: boolean): AskListItem | null {
  const msg = host.loadMessage(row.message_id)
  if (!msg || msg.deleted || !access.readable(msg.channel)) return null
  const responses = decision ? decidingResponses(host.store.db, row) : undefined
  if (decision && !responses?.length) return null
  return {
    ...askView(host, row, caller),
    channel: row.channel,
    root: String(row.root_id),
    text: excerptOf(msg.text, 240),
    artifacts: messageArtifacts(host.store.db, access, row.message_id),
    createdAt: row.created_at,
    ...(responses ? { responses } : {}),
  }
}

export function listAsks(host: CollabHost, caller: CallerContext, rawQuery: unknown = {}): { asks: AskListItem[] } {
  const access = host.admit(caller)
  const query = AsksQuerySchema.parse(rawQuery ?? {})
  const db = host.store.db
  const limit = query.limit ?? 50
  const box = query.box ?? 'waiting'
  const nowMs = host.now()
  const freshAfter = new Date(nowMs - 24 * HOUR_MS).toISOString()
  const where: string[] = []
  const params: Array<string | number> = []
  let order = 'a.created_at DESC, a.message_id DESC'
  switch (box) {
    case 'waiting':
      where.push(
        "a.state = 'open'",
        "a.kind != 'fyi'",
        'a.created_at >= ?',
        `EXISTS (SELECT 1 FROM board_ask_recipients r WHERE r.message_id = a.message_id AND r.recipient = ?
                 AND r.answered_at IS NULL AND r.declined_at IS NULL)`,
      )
      params.push(freshAfter, caller.actor.id)
      order = "(a.stopped IS NOT NULL) DESC, (a.holds_json != '[]') DESC, a.created_at ASC, a.message_id ASC"
      break
    case 'mine':
      where.push('a.by_actor = ?')
      params.push(caller.actor.id)
      break
    case 'decisions':
      where.push("a.records_decision = 1", "a.state = 'answered'")
      order = 'a.closed_at DESC, a.message_id DESC'
      break
    case 'between':
      where.push(
        "a.state = 'open'",
        "a.kind != 'fyi'",
        'a.created_at >= ?',
        'a.by_actor != ?',
        'NOT EXISTS (SELECT 1 FROM board_ask_recipients r WHERE r.message_id = a.message_id AND r.recipient = ?)',
      )
      params.push(freshAfter, caller.actor.id, caller.actor.id)
      break
    case 'all':
      break
  }
  if (query.state !== undefined) {
    where.push('a.state = ?')
    params.push(query.state)
  }
  if (query.channel !== undefined) {
    const scope = channelScopeSql('a.channel', query.channel)
    where.push(scope.sql)
    params.push(...scope.params)
  }
  const rows = db
    .prepare(`SELECT a.* FROM board_asks a ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order} LIMIT ?`)
    .all(...params, limit * 4) as unknown as AskRow[]
  const asks: AskListItem[] = []
  for (const row of rows) {
    // A stale ask no longer waits on anyone.
    if ((box === 'waiting' || box === 'between') && askIsStale(row, nowMs)) continue
    const item = askListItem(host, access, row, caller, box === 'decisions')
    if (!item) continue
    asks.push(item)
    if (asks.length >= limit) break
  }
  return { asks }
}

// ---------------------------------------------------------------------------------------------
// inbox rows
// ---------------------------------------------------------------------------------------------

interface ThreadBuild {
  readonly row: InboxRow
  readonly lastAtMs: number
  readonly root: number
}

function buildThread(
  host: CollabHost,
  access: Access,
  caller: CallerContext,
  rootId: number,
  nowMs: number,
  taskStates: ReadonlyMap<number, TaskState>,
): ThreadBuild | null {
  const db = host.store.db
  const root = host.loadMessage(rootId)
  if (!root || root.deleted || root.re !== null || !access.readable(root.channel)) return null

  const tail = db
    .prepare('SELECT id, by_actor, created_at, data FROM board_messages WHERE (id = ? OR re = ?) AND deleted = 0 ORDER BY id DESC LIMIT 8')
    .all(rootId, rootId) as Array<{ id: number; by_actor: string; created_at: number; data: string }>
  if (tail.length === 0) return null
  const newest = tail[0]!
  const newestMsg = JSON.parse(newest.data) as StoredMessage
  const count = db.prepare('SELECT COUNT(*) AS n FROM board_messages WHERE (id = ? OR re = ?) AND deleted = 0').get(rootId, rootId) as { n: number }
  const authors: string[] = []
  for (const message of tail) if (!authors.includes(message.by_actor) && authors.length < 4) authors.push(message.by_actor)

  // Asks in the thread that still want something from someone.
  const askRows = (db.prepare("SELECT * FROM board_asks WHERE root_id = ? AND state = 'open'").all(rootId) as unknown as AskRow[]).filter((ask) =>
    askIsActionable(ask, nowMs),
  )
  const facts: InboxAskFacts[] = []
  let shown: { ask: AskRow; rank: number } | null = null
  for (const ask of askRows) {
    const recipients = recipientIds(db, ask.message_id)
    const mine = recipients.find((r) => r.recipient === caller.actor.id)
    const waitingOnViewer = mine !== undefined && mine.answered_at === null && mine.declined_at === null
    const viewerIsAsker = ask.by_actor === caller.actor.id
    const created = Date.parse(ask.created_at)
    const ownAgentStuck =
      !waitingOnViewer &&
      !viewerIsAsker &&
      ask.stopped !== null &&
      caller.actor.kind === 'person' &&
      ask.by_principal === caller.principal.id &&
      nowMs - (Number.isNaN(created) ? nowMs : created) > OWN_AGENT_STUCK_AFTER_MS
    const holds = (JSON.parse(ask.holds_json) as unknown[]).length
    facts.push({
      kind: ask.kind,
      stopped: ask.stopped !== null,
      holds,
      waitingOnViewer,
      ownAgentStuck,
      viewerIsAsker,
      viewerIsRecipient: mine !== undefined,
    })
    // The ask the row shows: one that waits on the viewer first (stopped, then holding), else any other.
    const rank = (waitingOnViewer || ownAgentStuck ? 100 : 0) + (ask.stopped !== null ? 10 : 0) + (holds > 0 ? 5 : 0)
    if (shown === null || rank > shown.rank) shown = { ask, rank }
  }

  const keys = recipientKeysOf(caller)
  const unread = db
    .prepare(
      `SELECT COUNT(*) AS n FROM board_notifications
       WHERE acked_at IS NULL AND root_id = ? AND recipient IN (${keys.map(() => '?').join(',')})`,
    )
    .get(rootId, ...keys) as { n: number }

  const drafts = db
    .prepare('SELECT body_json, updated_at FROM board_drafts WHERE owner = ? AND root_id = ?')
    .all(caller.actor.id, rootId) as Array<{ body_json: string; updated_at: string }>
  let draft: InboxRow['draft']
  if (drafts.length > 0) {
    let picks = 0
    let annotations = 0
    let words = false
    let updatedAt = ''
    for (const d of drafts) {
      try {
        const body = JSON.parse(d.body_json) as { text?: string; answers?: unknown[]; annotations?: unknown[] }
        picks += body.answers?.length ?? 0
        annotations += body.annotations?.length ?? 0
        if ((body.text ?? '').trim().length > 0) words = true
      } catch {
        // an unreadable draft still counts as a draft
      }
      if (d.updated_at > updatedAt) updatedAt = d.updated_at
    }
    draft = { picks, annotations, words, updatedAt }
  }

  // Did the viewer speak last, with a response or an ask?
  let viewerSentLast: { atMs: number; isResponseOrAsk: boolean } | null = null
  let sent: InboxRow['sent']
  if (newest.by_actor === caller.actor.id) {
    const response = db.prepare('SELECT ask_id FROM board_responses WHERE message_id = ?').get(newest.id) as { ask_id: number | null } | undefined
    const ownAsk = db.prepare('SELECT 1 AS x FROM board_asks WHERE message_id = ?').get(newest.id) as { x: number } | undefined
    const isResponseOrAsk = response !== undefined || ownAsk !== undefined
    viewerSentLast = { atMs: Number(newest.created_at), isResponseOrAsk }
    if (isResponseOrAsk) {
      const notifications = db
        .prepare('SELECT recipient, read_at, acked_at FROM board_notifications WHERE message_id = ?')
        .all(newest.id) as Array<{ recipient: string; read_at: string | null; acked_at: string | null }>
      const seen = notifications.map((n) => n.read_at ?? n.acked_at)
      const allRead = notifications.length > 0 && seen.every((at) => at !== null)
      let to: string[]
      if (ownAsk) to = recipientIds(db, newest.id).map((r) => handleOfActor(db, r.recipient))
      else if (response && response.ask_id !== null) {
        const asked = db.prepare('SELECT by_actor FROM board_asks WHERE message_id = ?').get(response.ask_id) as { by_actor: string } | undefined
        to = asked ? [handleOfActor(db, asked.by_actor)] : []
      } else {
        to = notifications.filter((n) => !n.recipient.startsWith('handle:')).map((n) => handleOfActor(db, n.recipient))
      }
      const readAt = allRead ? (seen as string[]).reduce((latest, at) => (at > latest ? at : latest), '') : undefined
      sent = {
        message: String(newest.id),
        at: newestMsg.createdAt,
        to: [...new Set(to)],
        delivery: allRead ? 'read' : 'queued',
        ...(readAt ? { readAt } : {}),
      }
    }
  }

  // Artifacts the thread carries, newest first, hidden when the viewer cannot read their home channel.
  const carried = db
    .prepare(
      `SELECT ma.artifact_id AS id, a.name AS name, a.kind AS kind, a.channel AS channel, v.meta_json AS meta_json, ma.message_id AS message_id
       FROM board_message_artifacts ma
       JOIN board_messages m ON m.id = ma.message_id
       JOIN board_artifacts a ON a.id = ma.artifact_id AND a.deleted_at IS NULL
       JOIN board_artifact_versions v ON v.artifact_id = ma.artifact_id AND v.version = ma.version
       WHERE (m.id = ? OR m.re = ?) AND m.deleted = 0
       ORDER BY ma.message_id DESC, ma.pos ASC LIMIT 40`,
    )
    .all(rootId, rootId) as Array<{ id: string; name: string; kind: ArtifactKind; channel: string; meta_json: string; message_id: number }>
  const artifacts: Array<{ id: string; name: string; kind: ArtifactKind }> = []
  let review: InboxRow['review']
  for (const item of carried) {
    if (!access.readable(item.channel) || artifacts.some((a) => a.id === item.id)) continue
    artifacts.push({ id: item.id, name: item.name, kind: item.kind })
    if (review === undefined && item.kind === 'review') {
      try {
        review = (JSON.parse(item.meta_json) as { review?: InboxRow['review'] }).review
      } catch {
        review = undefined
      }
    }
  }

  const lastAtMs = Number(newest.created_at)
  const section = inboxSectionOf({ asks: facts, viewerSentLast, unread: Number(unread.n), hasDraft: draft !== undefined, lastAtMs, root: rootId }, nowMs)
  const showSent = section === 'sent' ? sent : undefined
  const messages = Number(count.n)
  const replies = Math.max(0, messages - 1)
  const subchannel = subchannelOfChannel(root.channel)
  const taskState = taskStates.get(rootId)
  const row: InboxRow = {
    root: String(rootId),
    channel: root.channel,
    project: projectOfChannel(root.channel),
    ...(subchannel !== undefined ? { subchannel } : {}),
    title: firstLine(root.text, 140) || `#${rootId}`,
    preview: excerptOf(newestMsg.text, 160),
    lastAt: newestMsg.createdAt,
    lastBy: authorOfActor(newest.by_actor),
    authors: authors.map(authorOfActor),
    messages,
    replies,
    unread: Number(unread.n),
    section,
    ...(taskState !== undefined ? { taskState } : {}),
    ...(shown
      ? {
          ask: {
            id: String(shown.ask.message_id),
            kind: shown.ask.kind,
            by: authorOfActor(shown.ask.by_actor),
            questions: (JSON.parse(shown.ask.questions_json) as unknown[]).length,
            holds: (JSON.parse(shown.ask.holds_json) as unknown[]).length,
            stopped: shown.ask.stopped !== null,
            to: recipientIds(db, shown.ask.message_id).map((r) => handleOfActor(db, r.recipient)),
          },
        }
      : {}),
    artifacts: artifacts.slice(0, 3),
    artifactCount: artifacts.length,
    ...(review ? { review } : {}),
    ...(draft ? { draft } : {}),
    ...(showSent ? { sent: showSent } : {}),
  }
  return { row, lastAtMs, root: rootId }
}

export function getInboxRows(host: CollabHost, caller: CallerContext, rawQuery: unknown = {}): InboxRowsPage {
  const access = host.admit(caller)
  const query = InboxRowsQuerySchema.parse(rawQuery ?? {})
  const db = host.store.db
  const limit = query.limit ?? 150
  const bound = limit * 4
  const nowMs = host.now()
  const keys = recipientKeysOf(caller)

  // Candidate threads, each source bounded: nothing here scans the whole board.
  const roots = new Set<number>()
  const add = (rows: Array<{ root: number | null }>): void => {
    for (const row of rows) if (row.root !== null && Number(row.root) > 0) roots.add(Number(row.root))
  }
  const weekAgo = new Date(nowMs - 7 * 24 * HOUR_MS).toISOString()
  add(
    db
      .prepare("SELECT root_id AS root FROM board_asks WHERE state = 'open' OR closed_at > ? ORDER BY created_at DESC LIMIT ?")
      .all(weekAgo, bound) as Array<{ root: number }>,
  )
  add(
    db
      .prepare(
        `SELECT root_id AS root FROM board_notifications WHERE acked_at IS NULL AND recipient IN (${keys.map(() => '?').join(',')})
         GROUP BY root_id ORDER BY MAX(log_index) DESC LIMIT ?`,
      )
      .all(...keys, bound) as Array<{ root: number }>,
  )
  add(db.prepare('SELECT root_id AS root FROM board_drafts WHERE owner = ? ORDER BY updated_at DESC LIMIT ?').all(caller.actor.id, bound) as Array<{ root: number }>)
  add(
    db
      .prepare(
        `SELECT DISTINCT COALESCE(re, id) AS root FROM board_messages
         WHERE by_actor = ? AND deleted = 0 AND created_at > ? ORDER BY id DESC LIMIT ?`,
      )
      .all(caller.actor.id, nowMs - 48 * HOUR_MS, bound) as Array<{ root: number }>,
  )
  {
    const scope = query.channel !== undefined ? channelScopeSql('channel', query.channel) : null
    const project = query.project !== undefined ? channelScopeSql('channel', `repos/${query.project}/`) : null
    const where = ['re IS NULL', 'deleted = 0', ...(scope ? [scope.sql] : []), ...(project ? [project.sql] : [])]
    add(
      db
        .prepare(`SELECT id AS root FROM board_messages WHERE ${where.join(' AND ')} ORDER BY COALESCE(at, id) DESC, id DESC LIMIT ?`)
        .all(...(scope ? scope.params : []), ...(project ? project.params : []), limit) as Array<{ root: number }>,
    )
  }

  const inScope = (channel: string): boolean => {
    if (query.project !== undefined && projectOfChannel(channel) !== query.project) return false
    if (query.channel !== undefined) {
      if (query.channel.endsWith('/')) {
        const base = query.channel.slice(0, -1)
        if (channel !== base && !channel.startsWith(`${base}/`)) return false
      } else if (channel !== query.channel) return false
    }
    return true
  }

  const taskStates = new Map<number, TaskState>()
  for (const row of db.prepare('SELECT task_id, state FROM board_tasks WHERE root_deleted = 0').all() as Array<{ task_id: number; state: TaskState }>) {
    taskStates.set(Number(row.task_id), row.state)
  }

  let total = 0
  const projectStats = new Map<string, { threads: number; lastAtMs: number }>()
  for (const stat of db
    .prepare(
      `SELECT channel,
              SUM(CASE WHEN re IS NULL THEN 1 ELSE 0 END) AS threads,
              MAX(created_at) AS last_at_ms
       FROM board_messages
       WHERE deleted = 0
       GROUP BY channel`,
    )
    .all() as Array<{ channel: string; threads: number; last_at_ms: number | null }>) {
    if (!inScope(stat.channel) || !access.readable(stat.channel)) continue
    const threadCount = Number(stat.threads ?? 0)
    total += threadCount
    const slug = projectOfChannel(stat.channel)
    if (slug === null) continue
    const lastMs = stat.last_at_ms !== null ? Number(stat.last_at_ms) : 0
    const prev = projectStats.get(slug)
    if (prev) {
      prev.threads += threadCount
      if (lastMs > prev.lastAtMs) prev.lastAtMs = lastMs
    } else {
      projectStats.set(slug, { threads: threadCount, lastAtMs: lastMs })
    }
  }

  const built: ThreadBuild[] = []
  for (const rootId of roots) {
    const thread = buildThread(host, access, caller, rootId, nowMs, taskStates)
    if (thread && inScope(thread.row.channel)) built.push(thread)
  }

  const counts = Object.fromEntries(INBOX_SECTIONS.map((section) => [section, 0])) as Record<InboxSection, number>
  const makeProjectEntry = (slug: string): { slug: string; name: string; waiting: number; unread: number; threads: number; lastAt: string | null } => {
    const stat = projectStats.get(slug)
    return {
      slug,
      name: slug,
      waiting: 0,
      unread: 0,
      threads: stat?.threads ?? 0,
      lastAt: stat && stat.lastAtMs > 0 ? new Date(stat.lastAtMs).toISOString() : null,
    }
  }
  const projects = new Map<string, { slug: string; name: string; waiting: number; unread: number; threads: number; lastAt: string | null }>()
  for (const thread of built) {
    counts[thread.row.section] += 1
    const slug = thread.row.project
    if (slug === null) continue
    const entry = projects.get(slug) ?? makeProjectEntry(slug)
    if (thread.row.section === 'stopped' || thread.row.section === 'holding' || thread.row.section === 'waiting') entry.waiting += 1
    if (thread.row.section === 'new') entry.unread += 1
    projects.set(slug, entry)
  }
  // Every project that has channels is listed, even with nothing waiting.
  if (query.project === undefined && query.channel === undefined) {
    const channels = db.prepare("SELECT path FROM board_channels WHERE substr(path, 1, 6) = 'repos/' ORDER BY path ASC LIMIT 2000").all() as Array<{ path: string }>
    for (const { path } of channels) {
      const slug = projectOfChannel(path)
      if (slug !== null && !projects.has(slug) && access.readable(path)) projects.set(slug, makeProjectEntry(slug))
    }
  }

  const order = new Map(INBOX_SECTIONS.map((section, index) => [section, index]))
  built.sort((a, b) => {
    const bySection = order.get(a.row.section)! - order.get(b.row.section)!
    return bySection !== 0 ? bySection : compareInboxRows(a, b)
  })
  return {
    rows: built.slice(0, limit).map((thread) => thread.row),
    total,
    counts,
    projects: [...projects.values()].sort((a, b) => a.slug.localeCompare(b.slug)),
  }
}

// ---------------------------------------------------------------------------------------------
// digest: asks waiting and nudges
// ---------------------------------------------------------------------------------------------

function askDigest(host: CollabHost, access: Access, row: AskRow): AskDigest | null {
  const db = host.store.db
  const msg = host.loadMessage(row.message_id)
  if (!msg || msg.deleted || !access.readable(row.channel)) return null
  const artifacts = messageArtifacts(db, access, row.message_id)
  const recipients = recipientIds(db, row.message_id)
  return {
    id: String(row.message_id),
    channel: row.channel,
    root: String(row.root_id),
    kind: row.kind,
    by: handleOfActor(db, row.by_actor),
    to: recipients.map((r) => handleOfActor(db, r.recipient)),
    state: row.state,
    stopped: row.stopped !== null,
    holds: (JSON.parse(row.holds_json) as unknown[]).length,
    questions: (JSON.parse(row.questions_json) as unknown[]).length,
    artifacts: artifacts.flatMap((a) => ('unavailable' in a ? [] : [{ id: a.id, name: a.name, kind: a.kind, version: a.version }])),
    excerpt: excerptOf(msg.text, 160),
    createdAt: row.created_at,
    responders: recipients.filter((r) => r.answered_at !== null).length,
  }
}

const DIGEST_ASKS_MAX = 20
const NUDGES_MAX = 4

/**
 * What the agent inbox digest gains: asks waiting on the caller, the caller's own asks, and nudges.
 * Nudge text is built from counts, ids, handles and channel paths only: never from message text,
 * prompts, option labels or fallback text, because agents read nudges with more trust than messages.
 */
export function inboxDigest(host: CollabHost, caller: CallerContext, access: Access, channel?: string): AgentInboxCollabFields {
  const db = host.store.db
  const nowMs = host.now()
  const nowIso = new Date(nowMs).toISOString()
  const me = caller.actor.id
  const dayAgo = new Date(nowMs - 24 * HOUR_MS).toISOString()

  const asks = channelScopeSql('a.channel', channel)
  const tasks = channelScopeSql('t.channel', channel)
  const presence = channelScopeSql('channel', channel)

  // Apply scope before the cap. A burst of work in another repo must not hide
  // the only request in this one.
  const waitingRows = db.prepare(
    `SELECT a.* FROM board_asks a JOIN board_ask_recipients r ON r.message_id = a.message_id
     WHERE r.recipient = ? AND r.answered_at IS NULL AND r.declined_at IS NULL
       AND a.state = 'open' AND a.kind != 'fyi' AND ${asks.sql}
       AND a.created_at >= ?
     ORDER BY (a.stopped IS NOT NULL) DESC, (a.holds_json != '[]') DESC, a.created_at ASC, a.message_id ASC`,
  ).iterate(me, ...asks.params, dayAgo) as unknown as Iterable<AskRow>
  const waiting: AskDigest[] = []
  for (const row of waitingRows) {
    if (askIsStale(row, nowMs)) continue
    const digest = askDigest(host, access, row)
    if (digest) waiting.push(digest)
    if (waiting.length >= DIGEST_ASKS_MAX) break
  }

  const sentRows = db.prepare(
    `SELECT a.* FROM board_asks a WHERE a.by_actor = ? AND (a.state = 'open' OR a.closed_at > ?)
       AND ${asks.sql} ORDER BY a.created_at DESC, a.message_id DESC`,
  ).iterate(me, dayAgo, ...asks.params) as unknown as Iterable<AskRow>
  const mine: AskDigest[] = []
  const mineRows: AskRow[] = []
  for (const row of sentRows) {
    if (askIsStale(row, nowMs)) continue
    const digest = askDigest(host, access, row)
    if (!digest) continue
    mine.push(digest)
    mineRows.push(row)
    if (mine.length >= DIGEST_ASKS_MAX) break
  }

  const nudges: Nudge[] = []

  if (waiting.length > 0) {
    const stopping = waiting.filter((ask) => ask.stopped).length
    nudges.push({
      kind: 'answer_ask',
      text: `${waiting.length} ask${waiting.length === 1 ? ' is' : 's are'} waiting on you${stopping > 0 ? ` (${stopping} stop${stopping === 1 ? 's' : ''} a peer)` : ''}. Answer or decline ${waiting.length === 1 ? 'it' : 'them'} before starting new work.`,
      refs: waiting.map((ask) => ask.id),
    })
  }

  // The caller's own ask that nobody has answered yet.
  for (const row of mineRows) {
    if (!askIsActionable(row, nowMs)) continue
    const created = Date.parse(row.created_at)
    const ageMs = nowMs - (Number.isNaN(created) ? nowMs : created)
    if (ageMs < 10 * MINUTE_MS) continue
    if (recipientIds(db, row.message_id).some((r) => r.answered_at !== null)) continue
    const fallback = askFallback(row)
    const minutes = Math.floor(ageMs / MINUTE_MS)
    nudges.push({
      kind: 'ask_unanswered',
      text:
        fallback && ageMs >= fallback.after * 1000
          ? `Ask #${row.message_id}: its fallback time has passed. Take your fallback option, post that you did, and withdraw the ask.`
          : `Ask #${row.message_id} has had no answer for ${minutes} min. Ping another reviewer, or take your recommended option, say so in the thread and withdraw the ask.`,
      refs: [String(row.message_id)],
    })
    break
  }

  // Tasks the caller holds.
  const held = db
    .prepare(
      `SELECT t.task_id AS id, t.channel AS channel, m.created_at AS created_at FROM board_tasks t
       JOIN board_messages m ON m.id = t.task_id
       WHERE t.claim_actor = ? AND t.state = 'claimed' AND t.claim_until_ms > ? AND ${tasks.sql} ORDER BY t.task_id ASC LIMIT 20`,
    )
    .all(me, nowMs, ...tasks.params) as Array<{ id: number; channel: string; created_at: number }>
  const peers = db
    .prepare(
      `SELECT agent, handle, channel, status FROM board_presence
       WHERE expires_at > ? AND status IN ('active', 'busy') AND agent != ? AND ${presence.sql} ORDER BY updated_at DESC LIMIT 16`,
    )
    .all(nowIso, me, ...presence.params) as Array<{ agent: string; handle: string; channel: string | null; status: string }>

  if (peers.length > 0) {
    for (const task of held) {
      if (!access.readable(task.channel) || nowMs - Number(task.created_at) < 15 * MINUTE_MS) continue
      const hasArtifact = db
        .prepare(
          `SELECT 1 AS x FROM board_message_artifacts ma JOIN board_messages m ON m.id = ma.message_id
           WHERE (m.id = ? OR m.re = ?) AND m.deleted = 0 LIMIT 1`,
        )
        .get(task.id, task.id)
      const hasAsk = db.prepare('SELECT 1 AS x FROM board_asks WHERE root_id = ? AND by_actor = ? LIMIT 1').get(task.id, me)
      if (hasArtifact || hasAsk) continue
      nudges.push({
        kind: 'review_before_done',
        text: `Task #${task.id}: share your design or diff as an artifact and ask a peer to review before you complete it.`,
        refs: [String(task.id)],
      })
      break
    }
  }

  for (const task of held) {
    if (!access.readable(task.channel)) continue
    const last = db
      .prepare('SELECT MAX(created_at) AS at FROM board_messages WHERE (id = ? OR re = ?) AND by_actor = ? AND deleted = 0')
      .get(task.id, task.id, me) as { at: number | null }
    const since = Number(last.at ?? task.created_at)
    const silentMs = nowMs - since
    if (silentMs < 20 * MINUTE_MS) continue
    nudges.push({
      kind: 'silent_claim',
      text: `Task #${task.id}: you have been silent for ${Math.floor(silentMs / MINUTE_MS)} min. Post a status or release the task.`,
      refs: [String(task.id)],
    })
    break
  }

  for (const task of held) {
    const project = projectOfChannel(task.channel)
    if (project === null) continue
    const peer = peers.find((p) => p.channel !== null && projectOfChannel(p.channel) === project && access.readable(p.channel))
    if (!peer) continue
    nudges.push({
      kind: 'peer_active',
      text: `@${shortHandle(peer.handle)} is working in ${peer.channel}. Ask before changing shared interfaces.`,
      refs: [peer.agent],
    })
    break
  }

  return { asks: { waiting, mine }, nudges: nudges.slice(0, NUDGES_MAX) }
}
