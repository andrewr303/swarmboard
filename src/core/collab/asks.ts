// Asks, responses and drafts.
//
// An ask is a message addressed to named recipients that wants something back. A response is the one
// reply that delivers words, answers, annotations, attachments and a verdict. A draft is a response a
// person is still building: it is private to its owner and nothing in it reaches anyone until it is sent.
import type { DatabaseSync } from 'node:sqlite'
import { badRequest, conflict, duplicateId, forbidden, notFound } from '../errors.ts'
import type { Access, CallerContext, StoredMessage } from '../board-service.ts'
import { MESSAGE_TEXT_MAX, type MessageView } from '../schemas.ts'
import { excerptOf, GROUP_FANOUT_MAX, recipientAliases, recipientKeysOf, resolveActorRow, resolveMessageId } from '../social.ts'
import { renderAskText, renderResponseText, type AnchorLike } from './feedback-format.ts'
import {
  artifactNotFound,
  askNotFound,
  authorOfActor,
  authorOfCaller,
  handleOfActor,
  isoOf,
  isPrivateChannel,
  loadArtifactRow,
  loadVersionRow,
  messageArtifacts,
  messageNotFound,
  newCollabId,
  readableArtifact,
  type ArtifactRow,
  type CollabHost,
} from './host.ts'
import { isAskStale } from './inbox-sections.ts'
import {
  ANCHOR_MAX_BYTES,
  AnchorSchema,
  AskBodySchema,
  DRAFT_MAX_BYTES,
  DraftsQuerySchema,
  RespondBodySchema,
  type RespondInput,
  STOPPED_OPEN_MAX,
  STOPPED_RECIPIENTS_MAX,
  type Anchor,
  type AnswerInput,
  type ArtifactRef,
  type AskFallback,
  type AskInput,
  type AskKind,
  type AskRecipientView,
  type AskState,
  type AskView,
  type DraftBody,
  type DraftView,
  type MessageCollabFields,
  type QuestionAnswerView,
  type QuestionInput,
  type ResponseView,
  type StoredQuestion,
  type Verdict,
} from './schemas.ts'

// ---------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------

export interface AskRow {
  readonly message_id: number
  readonly channel: string
  readonly root_id: number
  readonly kind: AskKind
  readonly by_actor: string
  readonly by_principal: string
  readonly to_json: string
  readonly stopped: string | null
  readonly holds_json: string
  readonly records_decision: number
  readonly quorum: number
  readonly fallback_json: string | null
  readonly questions_json: string
  readonly source_text: string | null
  readonly state: AskState
  readonly closed_at: string | null
  readonly closed_by: string | null
  readonly created_at: string
}

interface RecipientRow {
  readonly recipient: string
  readonly answered_at: string | null
  readonly declined_at: string | null
}

interface ResponseRow {
  readonly message_id: number
  readonly ask_id: number | null
  readonly root_id: number
  readonly by_actor: string
  readonly by_kind: string
  readonly assurance: string | null
  readonly counted: number
  readonly overrides: number
  readonly verdict: Verdict | null
  readonly answers_json: string
  readonly created_at: string
}

function parseJson<T>(json: string | null, fallback: T): T {
  if (json === null) return fallback
  try {
    return JSON.parse(json) as T
  } catch {
    return fallback
  }
}

export function loadAskRow(db: DatabaseSync, messageId: number): AskRow | null {
  const row = db.prepare('SELECT * FROM board_asks WHERE message_id = ?').get(messageId) as AskRow | undefined
  return row ?? null
}

function recipientsOf(db: DatabaseSync, messageId: number): RecipientRow[] {
  return db
    .prepare('SELECT recipient, answered_at, declined_at FROM board_ask_recipients WHERE message_id = ? ORDER BY recipient ASC')
    .all(messageId) as unknown as RecipientRow[]
}

export function askFallback(row: AskRow): AskFallback | null {
  return parseJson<AskFallback | null>(row.fallback_json, null)
}

export function askIsStale(row: AskRow, nowMs: number): boolean {
  if (row.state !== 'open') return false
  const created = Date.parse(row.created_at)
  return isAskStale(Number.isNaN(created) ? nowMs : created, askFallback(row)?.after ?? null, nowMs)
}

/** Open, not `fyi`, not stale: an ask that still wants something from someone. */
export function askIsActionable(row: AskRow, nowMs: number): boolean {
  return row.state === 'open' && row.kind !== 'fyi' && !askIsStale(row, nowMs)
}

/** A recipient, or the person who owns the asking agent. There is no wider "any person" privilege. */
export function mayDecide(caller: CallerContext, row: AskRow, recipients: readonly RecipientRow[]): boolean {
  if (recipients.some((r) => r.recipient === caller.actor.id)) return true
  return caller.actor.kind === 'person' && row.by_principal === caller.principal.id
}

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

export function askView(host: CollabHost, row: AskRow, viewer?: CallerContext): AskView {
  const db = host.store.db
  const nowMs = host.now()
  const recipients = recipientsOf(db, row.message_id)
  const questions = parseJson<StoredQuestion[]>(row.questions_json, [])
  const responses = db
    .prepare('SELECT * FROM board_responses WHERE ask_id = ? ORDER BY created_at ASC, message_id ASC')
    .all(row.message_id) as unknown as ResponseRow[]

  const answersByKey = new Map<string, QuestionAnswerView[]>()
  for (const response of responses) {
    for (const answer of parseJson<AnswerInput[]>(response.answers_json, [])) {
      const list = answersByKey.get(answer.question) ?? []
      list.push({
        by: authorOfActor(response.by_actor),
        selected: answer.selected ?? [],
        ...(answer.other !== undefined ? { other: answer.other } : {}),
        ...(answer.text !== undefined ? { text: answer.text } : {}),
        ...(answer.note !== undefined ? { note: answer.note } : {}),
        ...(answer.skipped ? { skipped: true } : {}),
        ...(response.overrides === 1 ? { overrides: true } : {}),
        at: response.created_at,
      })
      answersByKey.set(answer.question, list)
    }
  }

  const stale = askIsStale(row, nowMs)
  const mine = viewer ? recipients.find((r) => r.recipient === viewer.actor.id) : undefined
  const viewerResponded = viewer ? responses.some((r) => r.by_actor === viewer.actor.id) : false
  const fallback = askFallback(row)
  return {
    id: String(row.message_id),
    kind: row.kind,
    by: authorOfActor(row.by_actor),
    to: parseJson<string[]>(row.to_json, []),
    state: row.state,
    stale,
    stopped: row.stopped,
    holds: parseJson<string[]>(row.holds_json, []),
    decision: row.records_decision === 1,
    quorum: Number(row.quorum),
    ...(fallback ? { fallback } : {}),
    questions: questions.map((question) => ({ ...question, answers: answersByKey.get(question.key) ?? [] })),
    ...(row.source_text != null ? { sourceText: row.source_text } : {}),
    responders: recipients.filter((r) => r.answered_at !== null).length,
    declined: recipients.filter((r) => r.declined_at !== null).length,
    closedAt: row.closed_at,
    waitingOnViewer:
      mine !== undefined && mine.answered_at === null && mine.declined_at === null && row.state === 'open' && row.kind !== 'fyi' && !stale,
    viewerAnswered: (mine !== undefined && mine.answered_at !== null) || viewerResponded,
    viewerMayDecide: viewer ? mayDecide(viewer, row, recipients) : false,
  }
}

function responseView(db: DatabaseSync, row: ResponseRow): ResponseView {
  const annotations = db.prepare('SELECT COUNT(*) AS n FROM board_annotations WHERE message_id = ?').get(row.message_id) as { n: number }
  return {
    ask: row.ask_id === null ? null : String(row.ask_id),
    verdict: row.verdict,
    counted: row.counted === 1,
    overrides: row.overrides === 1,
    byKind: row.by_kind,
    assurance: row.assurance,
    answers: parseJson<AnswerInput[]>(row.answers_json, []),
    annotations: Number(annotations.n),
  }
}

export function decidingResponses(db: DatabaseSync, row: AskRow): (ResponseView & { by: ReturnType<typeof authorOfActor> })[] {
  const response = db.prepare(
    'SELECT * FROM board_responses WHERE ask_id = ? AND (counted = 1 OR overrides = 1 OR ' +
    "(by_kind = 'person' AND by_actor = ? AND (verdict IS NOT NULL OR answers_json != '[]'))) " +
    'ORDER BY overrides DESC, message_id DESC LIMIT 1',
  ).get(row.message_id, row.closed_by) as ResponseRow | undefined
  return response ? [{ ...responseView(db, response), by: authorOfActor(response.by_actor) }] : []
}

/** What a message gains from the collaboration tables: its artifacts, its ask, the response it delivered. */
export function messageCollabFields(host: CollabHost, msg: StoredMessage, access: Access, viewer?: CallerContext): MessageCollabFields {
  if (msg.deleted) return {}
  const db = host.store.db
  const artifacts = messageArtifacts(db, access, msg.id)
  const ask = loadAskRow(db, msg.id)
  const response = db.prepare('SELECT * FROM board_responses WHERE message_id = ?').get(msg.id) as ResponseRow | undefined
  return {
    ...(artifacts.length > 0 ? { artifacts } : {}),
    ...(ask ? { ask: askView(host, ask, viewer) } : {}),
    ...(response ? { response: responseView(db, response) } : {}),
  }
}

// ---------------------------------------------------------------------------------------------
// Recipients
// ---------------------------------------------------------------------------------------------

interface ResolvedRecipient {
  readonly actor: string
  readonly handle: string
}

const ASK_PROFILE_RE = /^[a-z][a-z0-9-]{0,31}$/i

function resolvePreRegisteredMember(
  caller: CallerContext,
  raw: string,
): ResolvedRecipient | null {
  const bare = (raw.startsWith('@') ? raw.slice(1) : raw).replace(/^handle:/, '').trim()
  if (bare === '') return null
  // Only the caller's own workers: a success for someone else's would reveal tasks the caller cannot read.
  if (bare.includes(':')) {
    const own = `${caller.principal.id}+`
    const profile = bare.startsWith(own) ? bare.slice(own.length) : ''
    return ASK_PROFILE_RE.test(profile) ? { actor: bare, handle: `${caller.principal.handle}/${profile}` } : null
  }
  if (ASK_PROFILE_RE.test(bare)) {
    const lower = bare.toLowerCase()
    return {
      actor: `${caller.principal.id}+${lower}`,
      handle: `${caller.principal.handle}/${lower}`,
    }
  }
  const slash = bare.indexOf('/')
  if (slash > 0 && slash === bare.lastIndexOf('/')) {
    const principalPart = bare.slice(0, slash).toLowerCase()
    const profilePart = bare.slice(slash + 1)
    if (principalPart === caller.principal.handle.toLowerCase() && ASK_PROFILE_RE.test(profilePart)) {
      const lower = profilePart.toLowerCase()
      return {
        actor: `${caller.principal.id}+${lower}`,
        handle: `${caller.principal.handle}/${lower}`,
      }
    }
  }
  return null
}

function knownActor(db: DatabaseSync, raw: string, caller?: CallerContext): ResolvedRecipient | null {
  const actor = resolveActorRow(db, raw)
  if (actor) return { actor: actor.id, handle: actor.handle }
  const bare = (raw.startsWith('@') ? raw.slice(1) : raw).replace(/^handle:/, '')
  if (bare === '') return null
  const lower = bare.toLowerCase()
  // An agent that has connected but not posted yet is known by its presence row.
  const rows = db
    .prepare(
      `SELECT agent, handle FROM board_presence
       WHERE agent = ? OR lower(handle) = ? OR lower(profile) = ?
          OR (instr(handle, '/') > 0 AND lower(substr(handle, instr(handle, '/') + 1)) = ?)
       ORDER BY updated_at DESC`,
    )
    .all(bare, lower, lower, lower) as Array<{ agent: string; handle: string }>
  const distinct = [...new Map(rows.map((row) => [row.agent, row])).values()]
  if (distinct.length === 1) return { actor: distinct[0]!.agent, handle: distinct[0]!.handle }
  if (distinct.length > 1) return null

  // An assigned worker or swarm-group member can receive queued asks before its first connection.
  const candidate = caller ? resolvePreRegisteredMember(caller, raw) : null
  if (candidate) {
    const assigned = db
      .prepare('SELECT for_actor FROM board_tasks WHERE root_deleted = 0 AND for_actor = ? LIMIT 1')
      .get(candidate.actor) as { for_actor: string } | undefined
    if (assigned) return candidate

    const shortProfile = candidate.actor.includes('+') ? candidate.actor.slice(candidate.actor.indexOf('+') + 1) : lower
    const grouped = db
      .prepare(
        `SELECT member_id FROM board_group_members
         WHERE lower(member_id) = ? OR lower(member_id) = ? OR lower(member_id) = ?
         LIMIT 1`,
      )
      .get(candidate.actor.toLowerCase(), shortProfile.toLowerCase(), candidate.handle.toLowerCase()) as
      | { member_id: string }
      | undefined
    if (grouped) return candidate
  }
  return null
}

function onlinePeerHandles(db: DatabaseSync, nowIso: string, selfActor: string): string[] {
  const rows = db
    .prepare(
      `SELECT handle FROM board_presence WHERE expires_at > ? AND status != 'offline' AND agent != ?
       ORDER BY updated_at DESC LIMIT 8`,
    )
    .all(nowIso, selfActor) as Array<{ handle: string }>
  return rows.map((row) => row.handle)
}

/**
 * Who an ask is addressed to, as actor ids. Every entry must name someone the board knows: an actor that
 * has posted, an agent with a presence row, a worker assigned a task or listed in a group, a group with
 * members, or `human` (the caller's own person). A typo is refused instead of leaving the asker waiting on nobody.
 */
function resolveRecipients(db: DatabaseSync, caller: CallerContext, to: readonly string[], nowIso: string): ResolvedRecipient[] {
  const found = new Map<string, ResolvedRecipient>()
  const unknown: string[] = []
  for (const raw of to) {
    const entry = raw.trim()
    if (entry === '') continue
    if (entry === 'human' || entry === '@human') {
      found.set(caller.principal.id, { actor: caller.principal.id, handle: caller.principal.handle })
      continue
    }
    const bare = (entry.startsWith('@') ? entry.slice(1) : entry).toLowerCase()
    const group = db.prepare('SELECT handle FROM board_groups WHERE handle = ?').get(bare) as { handle: string } | undefined
    if (group) {
      const members = db
        .prepare('SELECT member_id FROM board_group_members WHERE group_handle = ? ORDER BY member_id ASC')
        .all(group.handle) as Array<{ member_id: string }>
      let added = 0
      for (const member of members) {
        const resolved = knownActor(db, member.member_id, caller)
        if (!resolved) continue
        found.set(resolved.actor, resolved)
        added += 1
      }
      if (added === 0) unknown.push(entry)
      continue
    }
    const resolved = knownActor(db, entry, caller)
    if (resolved) found.set(resolved.actor, resolved)
    else unknown.push(entry)
  }
  if (unknown.length > 0) {
    throw badRequest(`nobody on this board is called ${unknown.join(', ')}: an ask needs recipients that exist`, 'invalid_request', {
      details: { unknown, peers: onlinePeerHandles(db, nowIso, caller.actor.id) },
      hint: 'Name an agent that has connected, an assigned task worker, a group with members, or `human` for your own person.',
    })
  }
  found.delete(caller.actor.id)
  const recipients = [...found.values()]
  if (recipients.length > GROUP_FANOUT_MAX) {
    throw badRequest(`an ask reaches at most ${GROUP_FANOUT_MAX} recipients, and this one names ${recipients.length}`)
  }
  return recipients
}

function presenceStatus(db: DatabaseSync, actorId: string, nowIso: string): AskRecipientView['status'] {
  const row = db.prepare('SELECT status, expires_at FROM board_presence WHERE agent = ?').get(actorId) as
    | { status: 'active' | 'busy' | 'idle' | 'offline'; expires_at: string }
    | undefined
  if (!row) return 'unknown'
  return row.expires_at > nowIso ? row.status : 'offline'
}

// ---------------------------------------------------------------------------------------------
// Shared checks
// ---------------------------------------------------------------------------------------------

function normalizeQuestions(input: readonly QuestionInput[] | undefined): StoredQuestion[] {
  const questions: StoredQuestion[] = []
  const seen = new Set<string>()
  ;(input ?? []).forEach((question, index) => {
    const key = question.key ?? `q${index + 1}`
    if (seen.has(key)) throw badRequest(`two questions share the key "${key}"`)
    seen.add(key)
    const options = question.options ?? []
    const labels = new Set<string>()
    for (const option of options) {
      const label = option.label.trim().toLowerCase()
      if (labels.has(label)) throw badRequest(`question "${key}" lists the option "${option.label}" twice`)
      labels.add(label)
    }
    const kind = question.kind ?? (options.length === 0 ? 'text' : 'single')
    if (kind !== 'text' && options.length === 0) throw badRequest(`question "${key}" offers no options: give it options or make it a text question`)
    questions.push({
      key,
      prompt: question.prompt,
      ...(question.detail !== undefined ? { detail: question.detail } : {}),
      kind,
      ...(options.length > 0 ? { options } : {}),
      allowOther: question.allowOther ?? true,
    })
  })
  return questions
}

interface PinnedArtifact {
  readonly row: ArtifactRow
  readonly version: number
}

/**
 * An artifact a message in `channel` may carry: one the caller can read, whose home is that channel or a
 * channel that is not private. A private channel's artifact shown elsewhere would leak its name.
 */
function carriableArtifact(db: DatabaseSync, access: Access, ref: ArtifactRef, channel: string): PinnedArtifact {
  const row = readableArtifact(db, access, ref.artifact)
  if (row.channel !== channel && isPrivateChannel(db, row.channel)) {
    throw badRequest(`artifact ${row.id} lives in a private channel and cannot be attached in ${channel}`)
  }
  const version = ref.version ?? Number(row.head_version)
  if (!loadVersionRow(db, row.id, version)) throw artifactNotFound(`${row.id} version ${version}`)
  return { row, version }
}

function ackCaller(db: DatabaseSync, caller: CallerContext, messageId: number, rootId: number, nowIso: string): void {
  const keys = recipientKeysOf(caller)
  db.prepare(
    `UPDATE board_notifications SET read_at = COALESCE(read_at, ?), acked_at = COALESCE(acked_at, ?)
     WHERE acked_at IS NULL AND (message_id = ? OR root_id = ?) AND recipient IN (${keys.map(() => '?').join(',')})`,
  ).run(nowIso, nowIso, messageId, rootId, ...keys)
}

/** Once an ask is closed nobody is waiting on it: the recipients' reminders are cleared. */
function ackAttention(db: DatabaseSync, askId: number, nowIso: string): void {
  db.prepare(
    `UPDATE board_notifications SET read_at = COALESCE(read_at, ?), acked_at = COALESCE(acked_at, ?)
     WHERE acked_at IS NULL AND message_id = ? AND reason = 'attention'`,
  ).run(nowIso, nowIso, askId)
}

function closeAsk(host: CollabHost, row: AskRow, state: AskState, by: string, nowIso: string, extra: Record<string, unknown> = {}): void {
  const db = host.store.db
  db.prepare('UPDATE board_asks SET state = ?, closed_at = ?, closed_by = ? WHERE message_id = ?').run(state, nowIso, by, row.message_id)
  ackAttention(db, row.message_id, nowIso)
  const msg = host.loadMessage(row.message_id)
  host.store.appendEvent({
    type: state === 'answered' ? 'ask.answered' : 'ask.closed',
    channel: row.channel,
    thread: msg?.thread ?? null,
    createdAt: nowIso,
    payload: { id: row.message_id, ask: row.message_id, state, by: authorOfActor(by), ...extra },
  })
}

/** A message that carries an open ask was deleted: the ask goes with it. Runs inside the delete's transaction. */
export function withdrawAskOfDeletedMessageInTx(host: CollabHost, messageId: number, byActor: string): void {
  const row = loadAskRow(host.store.db, messageId)
  if (!row || row.state !== 'open') return
  closeAsk(host, row, 'withdrawn', byActor, isoOf(host.now()), { reason: 'message_deleted' })
}

// ---------------------------------------------------------------------------------------------
// ask
// ---------------------------------------------------------------------------------------------

function askKindOf(input: AskInput): AskKind {
  if (input.kind) return input.kind
  if (input.questions?.length) return 'question'
  if (input.artifacts?.length) return 'review'
  // A directed prompt expects a free-text answer. Broadcasts remain informational.
  return input.to?.length ? 'brainstorm' : 'fyi'
}

export function postAsk(host: CollabHost, caller: CallerContext, rawInput: unknown): { message: MessageView; recipients: AskRecipientView[] } {
  const access = host.admit(caller)
  const input = AskBodySchema.parse(rawInput)
  const db = host.store.db
  const nowIso = isoOf(host.now())

  let questions = normalizeQuestions(input.questions)
  const attached = input.artifacts ?? []
  const kind = askKindOf(input)
  if (kind === 'question' && questions.length === 0) throw badRequest('a question ask needs at least one question card')
  if (kind === 'fyi') {
    const extras = [
      questions.length > 0 ? 'questions' : '',
      input.stopped !== undefined ? 'stopped' : '',
      (input.holds?.length ?? 0) > 0 ? 'holds' : '',
      input.decision ? 'decision' : '',
      input.quorum !== undefined ? 'quorum' : '',
      input.fallback !== undefined ? 'fallback' : '',
    ].filter((name) => name !== '')
    if (extras.length > 0) throw badRequest(`an fyi asks for nothing back, so it takes no ${extras.join(', ')}`)
  }

  // Where it goes.
  let channel: string
  let replyTarget: number | null = null
  if (input.re !== undefined) {
    const targetId = resolveMessageId(db, input.re)
    const target = targetId > 0 ? host.loadMessage(targetId) : null
    if (!target || !access.readable(target.channel)) throw messageNotFound(input.re)
    channel = target.channel
    replyTarget = target.id
  } else {
    channel = input.channel!
  }
  host.authorize(access, 'post', channel, () => messageNotFound(input.re ?? channel))

  const findReplay = (): { message: MessageView; recipients: AskRecipientView[] } | null => {
    if (input.id === undefined) return null
    const found = db.prepare('SELECT id FROM board_messages WHERE event_id = ?').get(input.id) as { id: number } | undefined
    if (!found) return null
    const msg = host.loadMessage(Number(found.id))
    const previous = loadAskRow(db, Number(found.id))
    if (!msg || !previous || msg.deleted || msg.by.actor !== caller.actor.id ||
        msg.channel !== channel || (msg.replyTo ?? msg.re) !== replyTarget) throw duplicateId()
    return {
      message: host.view(msg, access, caller),
      recipients: recipientsOf(db, msg.id).map(({ recipient }) => ({
        actor: recipient, handle: handleOfActor(db, recipient), status: presenceStatus(db, recipient, nowIso),
      })),
    }
  }
  const replay = findReplay()
  if (replay) return replay

  // Who it is for.
  const recipients = resolveRecipients(db, caller, input.to, nowIso)
  if (kind !== 'fyi' && recipients.length === 0) {
    throw badRequest('an ask needs at least one recipient other than yourself', 'invalid_request', {
      details: { peers: onlinePeerHandles(db, nowIso, caller.actor.id) },
    })
  }
  const quorum = input.quorum ?? 1
  if (kind !== 'fyi' && quorum > recipients.length) {
    throw badRequest(`quorum ${quorum} is more than the ${recipients.length} recipient${recipients.length === 1 ? '' : 's'} this ask reaches`)
  }
  if (input.stopped !== undefined) {
    if (recipients.length > STOPPED_RECIPIENTS_MAX) {
      throw badRequest(`a stopped ask reaches at most ${STOPPED_RECIPIENTS_MAX} recipients: ask the few who can unblock you`)
    }
  }

  // Tasks that wait on the answer.
  const holds: string[] = []
  for (const ref of input.holds ?? []) {
    const taskId = resolveMessageId(db, ref)
    const task = taskId > 0 ? (db.prepare('SELECT channel FROM board_tasks WHERE task_id = ?').get(taskId) as { channel: string } | undefined) : undefined
    if (!task || !access.readable(task.channel)) throw badRequest(`#${ref} is not a task you can read`)
    if (!holds.includes(String(taskId))) holds.push(String(taskId))
  }

  // What it carries.
  const pinned = attached.map((ref) => carriableArtifact(db, access, ref, channel))
  const seenArtifacts = new Set<string>()
  for (const pin of pinned) {
    if (seenArtifacts.has(pin.row.id)) throw badRequest(`artifact ${pin.row.id} is attached twice`)
    seenArtifacts.add(pin.row.id)
  }
  questions = questions.map((question) => ({
    ...question,
    ...(question.options ? { options: question.options.map((option) => {
      if (!option.image) return option
      const pinnedImage = carriableArtifact(db, access, option.image, channel)
      return { ...option, image: { artifact: pinnedImage.row.id, version: pinnedImage.version } }
    }) } : {}),
  }))

  const text = renderAskText(
    {
      text: input.text,
      questions,
      stopped: input.stopped ?? null,
      holds,
      decision: input.decision === true,
      fallback: input.fallback ?? null,
      artifacts: pinned.map((pin) => ({ name: pin.row.name, version: pin.version })),
    },
    MESSAGE_TEXT_MAX,
  )

  return host.tx(() => {
    const replay = findReplay()
    if (replay) return replay
    if (input.stopped !== undefined) {
      const open = db
        .prepare("SELECT COUNT(*) AS n FROM board_asks WHERE by_actor = ? AND state = 'open' AND stopped IS NOT NULL")
        .get(caller.actor.id) as { n: number }
      if (Number(open.n) >= STOPPED_OPEN_MAX) {
        throw conflict('You already have ' + STOPPED_OPEN_MAX + ' open stopped asks. Withdraw one or wait for an answer.', 'ask_limit')
      }
    }
    const posted = host.post(caller, {
      ...(input.re !== undefined ? { re: input.re } : { channel }),
      text,
      ...(input.id !== undefined ? { id: input.id } : {}),
      ...(input.after !== undefined ? { after: input.after } : {}),
    })
    const messageId = Number(posted.message.id)
    const msg = host.loadMessage(messageId)
    if (!msg) throw messageNotFound(messageId)
    const recipientViews = recipients.map((r) => ({ handle: r.handle, actor: r.actor, status: presenceStatus(db, r.actor, nowIso) }))

    const rootId = msg.re ?? msg.id
    db.prepare(
      `INSERT INTO board_asks
         (message_id, channel, root_id, kind, by_actor, by_principal, to_json, stopped, holds_json, records_decision,
          quorum, fallback_json, questions_json, source_text, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
    ).run(
      messageId,
      channel,
      rootId,
      kind,
      caller.actor.id,
      caller.principal.id,
      JSON.stringify(input.to),
      input.stopped ?? null,
      JSON.stringify(holds),
      input.decision === true ? 1 : 0,
      kind === 'fyi' ? 1 : quorum,
      input.fallback ? JSON.stringify(input.fallback) : null,
      JSON.stringify(questions),
      input.text,
      nowIso,
    )
    const addRecipient = db.prepare('INSERT OR IGNORE INTO board_ask_recipients (message_id, recipient) VALUES (?, ?)')
    for (const recipient of recipients) addRecipient.run(messageId, recipient.actor)
    const addArtifact = db.prepare('INSERT OR IGNORE INTO board_message_artifacts (message_id, artifact_id, version, pos) VALUES (?, ?, ?, ?)')
    pinned.forEach((pin, pos) => addArtifact.run(messageId, pin.row.id, pin.version, pos))

    // Older asks of the caller that this one replaces.
    for (const ref of input.supersedes ?? []) {
      const oldId = resolveMessageId(db, ref)
      const old = oldId > 0 ? loadAskRow(db, oldId) : null
      if (!old || old.by_actor !== caller.actor.id || old.state !== 'open' || old.message_id === messageId) continue
      closeAsk(host, old, 'superseded', caller.actor.id, nowIso, { by_ask: messageId })
    }

    const event = host.store.appendEvent({
      type: 'ask.opened',
      channel,
      thread: msg.thread,
      createdAt: nowIso,
      payload: {
        id: messageId,
        ask: messageId,
        kind,
        to: recipients.map((r) => r.actor),
        stopped: input.stopped !== undefined,
        by: authorOfCaller(caller),
      },
    })

    // One reminder per recipient: the mention rows the post created for them are folded into it.
    if (recipients.length > 0) {
      const removeMention = db.prepare(
        "DELETE FROM board_notifications WHERE message_id = ? AND reason IN ('mention', 'group_mention') AND recipient = ?",
      )
      for (const recipient of recipients) {
        for (const key of recipientAliases(db, recipient.actor)) removeMention.run(messageId, key)
      }
      host.insertNotificationsInTx(
        recipients.map((r) => ({
          recipient: r.actor,
          reason: 'attention' as const,
          priority: input.stopped !== undefined ? ('urgent' as const) : ('normal' as const),
          sourceGroup: null,
        })),
        {
          logIndex: event.index,
          channel,
          thread: msg.thread,
          rootId,
          messageId,
          byActor: caller.actor.id,
          excerpt: excerptOf(input.text, 200),
          createdAt: nowIso,
        },
      )
    }

    return { message: host.view(host.loadMessage(messageId)!, access, caller), recipients: recipientViews }
  })
}

// ---------------------------------------------------------------------------------------------
// respond
// ---------------------------------------------------------------------------------------------

export interface RespondResult {
  readonly sent: boolean
  readonly message?: MessageView
  readonly ask?: AskView
  readonly draft?: DraftView | null
  readonly counted?: boolean
  readonly resolved?: number
  readonly warning?: string
}

interface CheckedAnnotation {
  readonly artifact: ArtifactRow
  readonly version: number
  readonly anchor: Anchor
  readonly body: string
  readonly suggestion?: string
}

function checkAnswers(questions: readonly StoredQuestion[], answers: readonly AnswerInput[]): AnswerInput[] {
  const byKey = new Map(questions.map((question) => [question.key, question]))
  const seen = new Set<string>()
  const checked: AnswerInput[] = []
  for (const answer of answers) {
    const question = byKey.get(answer.question)
    if (!question) {
      throw badRequest(`this ask has no question "${answer.question}"`, 'invalid_answer', {
        details: { questions: questions.map((q) => q.key) },
      })
    }
    if (seen.has(question.key)) throw badRequest(`question "${question.key}" is answered twice`, 'invalid_answer')
    seen.add(question.key)
    const labels = new Map((question.options ?? []).map((option) => [option.label.trim().toLowerCase(), option.label]))
    const selected: string[] = []
    for (const raw of answer.selected ?? []) {
      const label = labels.get(raw.trim().toLowerCase())
      if (label === undefined) {
        throw badRequest(`"${raw}" is not an option of question "${question.key}"`, 'invalid_answer', {
          details: { options: [...labels.values()] },
          hint: question.allowOther ? 'Use `other` for an answer that is not one of the options.' : undefined,
        })
      }
      if (!selected.includes(label)) selected.push(label)
    }
    if (question.kind === 'single' && selected.length > 1) {
      throw badRequest(`question "${question.key}" takes one option`, 'invalid_answer')
    }
    if (question.kind === 'text' && selected.length > 0) {
      throw badRequest(`question "${question.key}" takes text, not an option`, 'invalid_answer')
    }
    if (answer.other !== undefined && !question.allowOther) {
      throw badRequest(`question "${question.key}" takes only its listed options`, 'invalid_answer')
    }
    const empty = selected.length === 0 && !answer.other && !answer.text && !answer.skipped
    if (empty) throw badRequest(`the answer to "${question.key}" is empty: pick an option, write one, or skip it`, 'invalid_answer')
    checked.push({
      question: question.key,
      ...(selected.length > 0 ? { selected } : {}),
      ...(answer.other ? { other: answer.other } : {}),
      ...(answer.text ? { text: answer.text } : {}),
      ...(answer.note ? { note: answer.note } : {}),
      ...(answer.skipped ? { skipped: true } : {}),
    })
  }
  return checked
}

/** The version of an artifact that the thread of `rootId` carries (the newest sent one), if any. */
function versionSentInThread(db: DatabaseSync, artifactId: string, rootId: number): number | null {
  const row = db
    .prepare(
      `SELECT ma.version AS version FROM board_message_artifacts ma JOIN board_messages m ON m.id = ma.message_id
       WHERE ma.artifact_id = ? AND (m.id = ? OR m.re = ?) AND m.deleted = 0 ORDER BY ma.message_id DESC LIMIT 1`,
    )
    .get(artifactId, rootId, rootId) as { version: number } | undefined
  return row ? Number(row.version) : null
}

function checkAnnotations(
  db: DatabaseSync,
  access: Access,
  annotations: readonly { artifact: string; version?: number | undefined; anchor: unknown; body: string; suggestion?: string | undefined }[],
  rootId: number,
  channel: string,
): CheckedAnnotation[] {
  return annotations.map((annotation, index) => {
    const artifact = readableArtifact(db, access, annotation.artifact)
    if (artifact.channel !== channel && isPrivateChannel(db, artifact.channel)) {
      throw badRequest(`artifact ${artifact.id} lives in a private channel: annotate it in a thread of that channel`)
    }
    const version = annotation.version ?? versionSentInThread(db, artifact.id, rootId) ?? Number(artifact.head_version)
    if (!loadVersionRow(db, artifact.id, version)) throw artifactNotFound(`${artifact.id} version ${version}`)
    const parsed = AnchorSchema.safeParse(annotation.anchor)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      throw badRequest(`annotation ${index + 1} has a bad anchor: ${issue ? `${issue.path.join('.') || 'anchor'}: ${issue.message}` : 'unknown shape'}`, 'invalid_anchor')
    }
    if (Buffer.byteLength(JSON.stringify(parsed.data), 'utf8') > ANCHOR_MAX_BYTES) {
      throw badRequest(`annotation ${index + 1} has an anchor over ${ANCHOR_MAX_BYTES / 1024} KiB`, 'invalid_anchor')
    }
    if ((artifact.kind === 'diff' || artifact.kind === 'review') && parsed.data.type === 'lines' && (!parsed.data.file || !parsed.data.side)) {
      throw badRequest(`annotation ${index + 1}: a line comment on a ${artifact.kind} names the file and the side (old or new)`, 'invalid_anchor')
    }
    return {
      artifact,
      version,
      anchor: parsed.data,
      body: annotation.body,
      ...(annotation.suggestion !== undefined ? { suggestion: annotation.suggestion } : {}),
    }
  })
}

function draftCounts(body: DraftBody): DraftView['counts'] {
  return {
    picks: (body.answers ?? []).length,
    annotations: (body.annotations ?? []).length,
    words: (body.text ?? '').trim().length > 0,
  }
}

function draftView(row: { re_id: number; root_id: number; channel: string; body_json: string; updated_at: string }): DraftView {
  const body = parseJson<DraftBody>(row.body_json, {})
  return { re: String(row.re_id), root: String(row.root_id), channel: row.channel, body, updatedAt: row.updated_at, counts: draftCounts(body) }
}

function mayResolve(caller: CallerContext, artifact: ArtifactRow): boolean {
  if (artifact.by_actor === caller.actor.id) return true
  return caller.actor.kind === 'person' && artifact.by_principal === caller.principal.id
}

/** Annotation ids the caller may resolve (their artifact's author), each readable; anything else is refused. */
function checkResolves(db: DatabaseSync, access: Access, caller: CallerContext, ids: readonly string[]): string[] {
  const checked: string[] = []
  for (const id of ids) {
    const row = db.prepare('SELECT id, artifact_id, channel FROM board_annotations WHERE id = ?').get(id) as
      | { id: string; artifact_id: string; channel: string }
      | undefined
    const artifact = row ? loadArtifactRow(db, row.artifact_id) : null
    if (!row || !artifact || !access.readable(row.channel) || !access.readable(artifact.channel)) {
      throw notFound(`no annotation: ${id}`, 'annotation_not_found')
    }
    if (!mayResolve(caller, artifact)) throw forbidden("only an artifact's author resolves the annotations on it")
    if (!checked.includes(row.id)) checked.push(row.id)
  }
  return checked
}

function resolveInTx(host: CollabHost, caller: CallerContext, ids: readonly string[], channel: string, nowIso: string): number {
  if (ids.length === 0) return 0
  const db = host.store.db
  const update = db.prepare("UPDATE board_annotations SET state = 'resolved', resolved_by = ?, resolved_at = ? WHERE id = ? AND state = 'open'")
  let changed = 0
  for (const id of ids) changed += Number(update.run(caller.actor.id, nowIso, id).changes)
  if (changed > 0) {
    host.store.appendEvent({
      type: 'annotation.resolved',
      channel,
      createdAt: nowIso,
      payload: { annotations: [...ids], by: authorOfCaller(caller) },
    })
  }
  return changed
}

export function respondToAsk(host: CollabHost, caller: CallerContext, askRef: string | number, rawInput: unknown): RespondResult {
  const access = host.admit(caller)
  const input = RespondBodySchema.parse(rawInput ?? {})
  // A file-mode writer may close an ask from another process. Read its state and apply
  // the response under the same write lock so quorum and overrides use the current state.
  return host.tx(() => applyResponse(host, caller, access, askRef, input))
}

function uncountedResponseWarning(db: DatabaseSync, ask: AskRow, actor: string, isRecipient: boolean): string | undefined {
  if (ask.by_actor === actor) {
    return 'Your response did not count because you asked it. A subagent must answer with its own profile.'
  }
  if (!isRecipient) {
    return `Your response did not count because you are not one of its recipients (${handleOfActor(db, actor)}). A subagent must answer with its own profile.`
  }
  if (ask.kind === 'review' || ask.kind === 'approval') {
    return 'Your response did not count yet. A review or approval needs a verdict (approve, changes or comment).'
  }
  if (ask.kind === 'question' || ask.kind === 'brainstorm') {
    return 'Your comment was posted. Answer a question card to count toward the requested decision.'
  }
}

function applyResponse(
  host: CollabHost,
  caller: CallerContext,
  access: Access,
  askRef: string | number,
  input: RespondInput,
): RespondResult {
  const db = host.store.db
  const targetId = resolveMessageId(db, askRef)
  const target = targetId > 0 ? host.loadMessage(targetId) : null
  if (!target || !access.readable(target.channel)) throw messageNotFound(askRef)
  if (target.deleted) throw badRequest('message was deleted', 'message_deleted')
  const channel = target.channel
  const rootId = target.re ?? target.id
  const ask = loadAskRow(db, targetId)
  const nowIso = isoOf(host.now())

  const answersIn = input.answers ?? []
  const annotationsIn = input.annotations ?? []
  const attachedIn = input.artifacts ?? []
  const resolveIn = input.resolve ?? []
  const wordsIn = (input.text ?? '').trim()
  const hasContent = wordsIn.length > 0 || answersIn.length > 0 || annotationsIn.length > 0 || attachedIn.length > 0 || input.verdict !== undefined

  // ---- A private draft: validated like a send, delivered to nobody.
  if (input.draft === true) {
    if (input.withdraw || input.decline || resolveIn.length > 0) throw badRequest('a draft holds words, answers, annotations, attachments and a verdict only')
    if (ask) checkAnswers(parseJson<StoredQuestion[]>(ask.questions_json, []), answersIn)
    else if (answersIn.length > 0) throw badRequest('this message carries no ask to answer', 'invalid_answer')
    checkAnnotations(db, access, annotationsIn, rootId, channel)
    for (const ref of attachedIn) carriableArtifact(db, access, ref, channel)
    const body: DraftBody = {
      ...(input.text !== undefined && input.text.length > 0 ? { text: input.text } : {}),
      ...(answersIn.length > 0 ? { answers: answersIn } : {}),
      ...(annotationsIn.length > 0 ? { annotations: annotationsIn } : {}),
      ...(attachedIn.length > 0 ? { artifacts: attachedIn } : {}),
      ...(input.verdict !== undefined ? { verdict: input.verdict } : {}),
    }
    const json = JSON.stringify(body)
    if (Buffer.byteLength(json, 'utf8') > DRAFT_MAX_BYTES) throw badRequest('a draft holds at most 1 MiB: send part of it')
    return host.tx(() => {
      if (!hasContent) {
        db.prepare('DELETE FROM board_drafts WHERE owner = ? AND re_id = ?').run(caller.actor.id, targetId)
        return { sent: false, draft: null }
      }
      db.prepare(
        `INSERT INTO board_drafts (owner, re_id, root_id, channel, body_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner, re_id) DO UPDATE SET body_json = excluded.body_json, updated_at = excluded.updated_at`,
      ).run(caller.actor.id, targetId, rootId, channel, json, nowIso)
      return { sent: false, draft: draftView({ re_id: targetId, root_id: rootId, channel, body_json: json, updated_at: nowIso }) }
    })
  }

  // ---- The asker takes the ask back.
  if (input.withdraw === true) {
    if (!ask) throw askNotFound(askRef)
    if (hasContent || input.decline || resolveIn.length > 0) throw badRequest('withdraw takes nothing else')
    const owner = ask.by_actor === caller.actor.id || (caller.actor.kind === 'person' && ask.by_principal === caller.principal.id)
    if (!owner) throw forbidden('only the asker withdraws an ask')
    if (ask.state !== 'open') throw conflict(`this ask is already ${ask.state}`, 'ask_closed')
    return host.tx(() => {
      closeAsk(host, ask, 'withdrawn', caller.actor.id, nowIso)
      return { sent: false, ask: askView(host, loadAskRow(db, targetId)!, caller) }
    })
  }

  // ---- The author marks annotations as addressed, with nothing else to say: no message, no notification.
  if (resolveIn.length > 0 && !hasContent && !input.decline) {
    const ids = checkResolves(db, access, caller, resolveIn)
    return host.tx(() => ({ sent: false, resolved: resolveInTx(host, caller, ids, channel, nowIso) }))
  }

  // ---- A repeated client id: that response is already recorded, so nothing is checked or written again.
  if (input.id !== undefined) {
    const prior = db
      .prepare(
        `SELECT r.message_id AS id, r.counted AS counted FROM board_responses r
         JOIN board_messages m ON m.id = r.message_id WHERE m.event_id = ? AND r.by_actor = ?`,
      )
      .get(input.id, caller.actor.id) as { id: number; counted: number } | undefined
    const landed = prior ? host.loadMessage(Number(prior.id)) : null
    if (prior && landed && !landed.deleted && landed.channel === channel && (landed.replyTo ?? landed.re) === targetId) {
      const current = ask ? loadAskRow(db, targetId) : null
      return {
        sent: true,
        message: host.view(landed, access, caller),
        ...(current ? { ask: askView(host, current, caller) } : {}),
        counted: prior.counted === 1,
      }
    }
    if (db.prepare('SELECT 1 FROM board_messages WHERE event_id = ?').get(input.id)) throw duplicateId()
  }

  const recipients = ask ? recipientsOf(db, targetId) : []
  const isRecipient = recipients.some((r) => r.recipient === caller.actor.id)

  // ---- A recipient says "not me".
  if (input.decline === true) {
    if (!ask) throw askNotFound(askRef)
    if (answersIn.length || annotationsIn.length || attachedIn.length || resolveIn.length || input.verdict !== undefined) {
      throw badRequest('A decline accepts optional text only.')
    }
    if (!isRecipient) throw forbidden('only a recipient of an ask declines it')
    if (ask.state !== 'open') throw conflict(`this ask is already ${ask.state}`, 'ask_closed')
    host.authorize(access, 'post', channel, () => messageNotFound(askRef))
    return host.tx(() => {
      const current = loadAskRow(db, targetId)!
      if (current.state !== 'open') throw conflict('This ask is already ' + current.state, 'ask_closed')
      if (wordsIn.length === 0) {
        db.prepare('UPDATE board_ask_recipients SET declined_at = COALESCE(declined_at, ?) WHERE message_id = ? AND recipient = ?').run(nowIso, targetId, caller.actor.id)
        const left = recipientsOf(db, targetId).some((row) => row.answered_at === null && row.declined_at === null)
        if (!left) closeAsk(host, current, 'answered', caller.actor.id, nowIso, { reason: 'all_settled' })
        else host.store.appendEvent({ type: 'ask.declined', channel, thread: target.thread, createdAt: nowIso, payload: { ask: targetId, by: authorOfCaller(caller) } })
        ackCaller(db, caller, targetId, rootId, nowIso)
        db.prepare('DELETE FROM board_drafts WHERE owner = ? AND re_id = ?').run(caller.actor.id, targetId)
        return { sent: false, ask: askView(host, loadAskRow(db, targetId)!, caller), counted: false }
      }
      const posted = host.post(caller, {
        re: String(targetId),
        text: renderResponseText({ text: wordsIn, declined: true }, MESSAGE_TEXT_MAX),
        ...(input.id !== undefined ? { id: input.id } : {}),
      })
      const messageId = Number(posted.message.id)
      if (!db.prepare('SELECT 1 FROM board_responses WHERE message_id = ?').get(messageId)) {
        db.prepare(
          `INSERT INTO board_responses (message_id, ask_id, root_id, by_actor, by_kind, assurance, counted, overrides, verdict, answers_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, 0, NULL, '[]', ?)`,
        ).run(messageId, targetId, rootId, caller.actor.id, caller.actor.kind, caller.principal.assurance ?? null, nowIso)
        db.prepare('UPDATE board_ask_recipients SET declined_at = COALESCE(declined_at, ?) WHERE message_id = ? AND recipient = ?').run(
          nowIso,
          targetId,
          caller.actor.id,
        )
        const left = recipientsOf(db, targetId).filter((r) => r.answered_at === null && r.declined_at === null)
        if (left.length === 0) closeAsk(host, ask, 'answered', caller.actor.id, nowIso, { reason: 'all_settled' })
        ackCaller(db, caller, targetId, rootId, nowIso)
        db.prepare('DELETE FROM board_drafts WHERE owner = ? AND re_id = ?').run(caller.actor.id, targetId)
      }
      return {
        sent: true,
        message: host.view(host.loadMessage(messageId)!, access, caller),
        ask: askView(host, loadAskRow(db, targetId)!, caller),
        counted: false,
      }
    })
  }

  // ---- Send.
  if (!hasContent) throw badRequest('a response needs words, answers, annotations, an attachment or a verdict')
  host.authorize(access, 'post', channel, () => messageNotFound(askRef))
  const decides = answersIn.length > 0 || input.verdict !== undefined
  if (decides && !ask) throw badRequest('this message carries no ask to answer', 'invalid_answer')
  const allowed = ask ? mayDecide(caller, ask, recipients) : false
  let overrides = false
  if (ask && decides) {
    if (!allowed) {
      throw forbidden('only a recipient of this ask, or the person who owns the asking agent, answers it: send words or annotations instead')
    }
    if (ask.state === 'withdrawn' || ask.state === 'superseded') throw conflict(`this ask was ${ask.state}`, 'ask_closed')
    if (ask.state === 'answered') {
      if (caller.actor.kind !== 'person') throw conflict('this ask was already answered', 'ask_closed')
      overrides = true
    }
  }
  const questions = ask ? parseJson<StoredQuestion[]>(ask.questions_json, []) : []
  const answers = ask ? checkAnswers(questions, answersIn) : []
  const annotations = checkAnnotations(db, access, annotationsIn, rootId, channel)
  const attached = attachedIn.map((ref) => carriableArtifact(db, access, ref, channel))
  const resolves = checkResolves(db, access, caller, resolveIn)

  // Whether this response settles the caller's part of the ask.
  let counted = false
  if (ask && ask.state === 'open' && isRecipient) {
    if (ask.kind === 'review' || ask.kind === 'approval') counted = input.verdict !== undefined
    else if (ask.kind === 'question' || ask.kind === 'brainstorm') counted = decides || questions.length === 0
  }
  const personDecides = ask !== null && decides && caller.actor.kind === 'person' && allowed

  const groups = new Map<string, { artifact: string; name: string; version: number; items: { anchor: AnchorLike; body: string; suggestion?: string }[] }>()
  for (const annotation of annotations) {
    const key = `${annotation.artifact.id}@${annotation.version}`
    const group = groups.get(key) ?? { artifact: annotation.artifact.id, name: annotation.artifact.name, version: annotation.version, items: [] }
    group.items.push({
      anchor: annotation.anchor as AnchorLike,
      body: annotation.body,
      ...(annotation.suggestion !== undefined ? { suggestion: annotation.suggestion } : {}),
    })
    groups.set(key, group)
  }
  const promptOf = new Map(questions.map((question) => [question.key, question.prompt]))
  const text = renderResponseText(
    {
      text: input.text ?? '',
      answers: answers.map((answer) => ({
        prompt: promptOf.get(answer.question) ?? answer.question,
        selected: answer.selected ?? [],
        ...(answer.other !== undefined ? { other: answer.other } : {}),
        ...(answer.text !== undefined ? { text: answer.text } : {}),
        ...(answer.note !== undefined ? { note: answer.note } : {}),
        ...(answer.skipped ? { skipped: true } : {}),
      })),
      annotationGroups: [...groups.values()],
      attached: attached.map((pin) => ({ name: pin.row.name, version: pin.version })),
      verdict: input.verdict ?? null,
      overrides,
    },
    MESSAGE_TEXT_MAX,
  )

  return host.tx(() => {
    const posted = host.post(caller, { re: String(targetId), text, ...(input.id !== undefined ? { id: input.id } : {}) })
    const messageId = Number(posted.message.id)
    const replay = db.prepare('SELECT counted FROM board_responses WHERE message_id = ?').get(messageId) as { counted: number } | undefined
    if (replay) {
      // A repeated client id: the response is already recorded, so nothing is written again.
      const current = ask ? loadAskRow(db, targetId) : null
      return {
        sent: true,
        message: host.view(host.loadMessage(messageId)!, access, caller),
        ...(current ? { ask: askView(host, current, caller) } : {}),
        counted: replay.counted === 1,
      }
    }

    db.prepare(
      `INSERT INTO board_responses (message_id, ask_id, root_id, by_actor, by_kind, assurance, counted, overrides, verdict, answers_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      messageId,
      ask ? targetId : null,
      rootId,
      caller.actor.id,
      caller.actor.kind,
      caller.principal.assurance ?? null,
      counted ? 1 : 0,
      overrides ? 1 : 0,
      input.verdict ?? null,
      JSON.stringify(answers),
      nowIso,
    )
    const addAnnotation = db.prepare(
      `INSERT INTO board_annotations (id, artifact_id, version, by_actor, anchor_json, body, suggestion, message_id, channel, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
    )
    for (const annotation of annotations) {
      addAnnotation.run(
        newCollabId('ann_'),
        annotation.artifact.id,
        annotation.version,
        caller.actor.id,
        JSON.stringify(annotation.anchor),
        annotation.body,
        annotation.suggestion ?? null,
        messageId,
        channel,
        nowIso,
      )
    }
    const addArtifact = db.prepare('INSERT OR IGNORE INTO board_message_artifacts (message_id, artifact_id, version, pos) VALUES (?, ?, ?, ?)')
    attached.forEach((pin, pos) => addArtifact.run(messageId, pin.row.id, pin.version, pos))
    resolveInTx(host, caller, resolves, channel, nowIso)

    if (ask) {
      if (counted) {
        db.prepare('UPDATE board_ask_recipients SET answered_at = COALESCE(answered_at, ?) WHERE message_id = ? AND recipient = ?').run(
          nowIso,
          targetId,
          caller.actor.id,
        )
      }
      if (ask.state === 'open') {
        const now = recipientsOf(db, targetId)
        const answered = now.filter((r) => r.answered_at !== null).length
        const unsettled = now.filter((r) => r.answered_at === null && r.declined_at === null).length
        if (personDecides || answered >= Number(ask.quorum) || (now.length > 0 && unsettled === 0)) {
          closeAsk(host, ask, 'answered', caller.actor.id, nowIso, { response: messageId })
        }
      } else if (overrides) {
        const msg = host.loadMessage(targetId)
        host.store.appendEvent({
          type: 'ask.answered',
          channel,
          thread: msg?.thread ?? null,
          createdAt: nowIso,
          payload: { id: targetId, ask: targetId, state: 'answered', overrides: true, response: messageId, by: authorOfCaller(caller) },
        })
      }
    }

    ackCaller(db, caller, targetId, rootId, nowIso)
    db.prepare('DELETE FROM board_drafts WHERE owner = ? AND re_id = ?').run(caller.actor.id, targetId)

    const current = ask ? loadAskRow(db, targetId) : null
    const warning = ask?.state === 'open' && !counted && !personDecides
      ? uncountedResponseWarning(db, ask, caller.actor.id, isRecipient)
      : undefined
    return {
      sent: true,
      message: host.view(host.loadMessage(messageId)!, access, caller),
      ...(current ? { ask: askView(host, current, caller) } : {}),
      counted,
      ...(warning !== undefined ? { warning } : {}),
    }
  })
}

// ---------------------------------------------------------------------------------------------
// drafts
// ---------------------------------------------------------------------------------------------

export function listDrafts(host: CollabHost, caller: CallerContext, rawQuery: unknown = {}): { drafts: DraftView[] } {
  const access = host.admit(caller)
  const query = DraftsQuerySchema.parse(rawQuery ?? {})
  const db = host.store.db
  const root = query.thread !== undefined ? resolveMessageId(db, query.thread) : null
  const rows = (
    root === null
      ? db.prepare('SELECT re_id, root_id, channel, body_json, updated_at FROM board_drafts WHERE owner = ? ORDER BY updated_at DESC').all(caller.actor.id)
      : db
          .prepare('SELECT re_id, root_id, channel, body_json, updated_at FROM board_drafts WHERE owner = ? AND root_id = ? ORDER BY updated_at DESC')
          .all(caller.actor.id, root)
  ) as Array<{ re_id: number; root_id: number; channel: string; body_json: string; updated_at: string }>
  return { drafts: rows.filter((row) => access.readable(row.channel)).map(draftView) }
}
