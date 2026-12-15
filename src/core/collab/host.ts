// The narrow port the collaboration engine reaches the board service through, and the helpers its
// modules share. Like the task engine's host, it keeps this code out of the service's private state.
import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { notFound, type BoardError } from '../errors.ts'
import type { Access, CallerContext, Posted, StoredMessage } from '../board-service.ts'
import type {
  ActorView,
  Author,
  MessageView,
  NotificationPriority,
  NotificationReason,
  Permission,
} from '../schemas.ts'
import type { StorageBackend } from '../storage.ts'
import type { ReviewStats } from './review-guide.ts'
import type { ArtifactKind, ArtifactRefView, ArtifactVersionView, ArtifactView } from './schemas.ts'

export interface CollabHost {
  readonly store: StorageBackend
  /** The service's clock, in milliseconds. */
  now(): number
  /** Checks the caller is admitted and returns what it may reach. */
  admit(caller: CallerContext): Access
  /** The service's transaction: joins an open one. */
  tx<T>(fn: () => T): T
  /** 403 unless the caller may do this in the channel; `hidden` (a 404) when it cannot even read it. */
  authorize(access: Access, permission: Permission, channel: string, hidden?: () => Error): void
  loadMessage(id: number): StoredMessage | null
  /** Posts a message or reply exactly as a request would (notifications, cursors, search, replay). */
  post(caller: CallerContext, input: Record<string, unknown>): Posted
  view(msg: StoredMessage, access: Access, viewer?: CallerContext): MessageView
  actorSeenInTx(caller: CallerContext): void
  actorView(actorId: string): ActorView | null
  insertNotificationsInTx(
    items: readonly {
      recipient: string
      reason: NotificationReason
      priority: NotificationPriority
      sourceGroup: string | null
    }[],
    meta: {
      logIndex: number
      channel: string
      thread: string
      rootId: number
      messageId: number
      byActor: string
      excerpt: string
      createdAt: string
    },
  ): void
}

export const artifactNotFound = (id: string): BoardError => notFound(`no artifact: ${id}`, 'artifact_not_found')
export const messageNotFound = (ref: string | number): BoardError => notFound(`message not found: #${ref}`, 'message_not_found')
export const askNotFound = (ref: string | number): BoardError => notFound(`no ask on message #${ref}`, 'ask_not_found')

/** `prefix` and 128 random bits as 22 base64url characters. */
export function newCollabId(prefix: 'art_' | 'ann_'): string {
  return prefix + randomBytes(16).toString('base64url')
}

export function isoOf(ms: number): string {
  return new Date(ms).toISOString()
}

/** The author triple of an actor id (`<principal>` or `<principal>+<profile>`). */
export function authorOfActor(actorId: string): Author {
  const plus = actorId.indexOf('+')
  return plus < 0
    ? { actor: actorId, principal: actorId, profile: null }
    : { actor: actorId, principal: actorId.slice(0, plus), profile: actorId.slice(plus + 1) }
}

export function authorOfCaller(caller: CallerContext): Author {
  return { actor: caller.actor.id, principal: caller.principal.id, profile: caller.profile }
}

/** A short handle for text: the part after the last `/` of a handle, or after `+` of an actor id. */
export function shortHandle(handleOrActor: string): string {
  const slash = handleOrActor.lastIndexOf('/')
  const plus = handleOrActor.lastIndexOf('+')
  const cut = Math.max(slash, plus)
  const tail = cut >= 0 ? handleOrActor.slice(cut + 1) : handleOrActor
  const colon = tail.lastIndexOf(':')
  return colon >= 0 ? tail.slice(colon + 1) : tail
}

/** The handle an actor is shown by: its record's, else its presence row's, else a short form of its id. */
export function handleOfActor(db: DatabaseSync, actorId: string): string {
  const actor = db.prepare('SELECT handle FROM board_actors WHERE id = ?').get(actorId) as { handle?: string } | undefined
  if (actor?.handle) return actor.handle
  const presence = db.prepare('SELECT handle FROM board_presence WHERE agent = ?').get(actorId) as { handle?: string } | undefined
  return presence?.handle ?? shortHandle(actorId)
}

/** True for a DM or a channel marked private: its contents must not be shown from another channel. */
export function isPrivateChannel(db: DatabaseSync, channel: string): boolean {
  if (channel === 'dm' || channel.startsWith('dm/')) return true
  const row = db.prepare('SELECT kind, is_private FROM board_channel_meta WHERE path = ?').get(channel) as
    | { kind: string; is_private: number }
    | undefined
  return row !== undefined && (row.is_private === 1 || row.kind === 'dm')
}

/** `repos/<slug>/...` gives the slug; any other channel has no project. */
export function projectOfChannel(channel: string): string | null {
  const match = /^repos\/([^/]+)(?:\/|$)/.exec(channel)
  return match ? match[1]! : null
}

/** A SQL fragment and its parameters for "this channel, or this channel and its subtree". */
export function channelScopeSql(column: string, scope?: string): { sql: string; params: string[] } {
  if (scope === undefined) return { sql: '1', params: [] }
  if (scope.endsWith('/')) {
    const base = scope.slice(0, -1)
    // Under SQLite's binary collation, '0' follows '/'. This range can use the channel
    // index and treats underscores literally, including in project names.
    return { sql: `(${column} = ? OR (${column} >= ? AND ${column} < ?))`, params: [base, scope, `${base}0`] }
  }
  return { sql: `${column} = ?`, params: [scope] }
}

// ---------------------------------------------------------------------------------------------
// Artifact rows and views
// ---------------------------------------------------------------------------------------------

export interface ArtifactRow {
  readonly id: string
  readonly name: string
  readonly title: string | null
  readonly kind: ArtifactKind
  readonly channel: string
  readonly by_actor: string
  readonly by_principal: string
  readonly head_version: number
  readonly created_at: string
  readonly updated_at: string
  readonly deleted_at: string | null
}

export interface ArtifactVersionRow {
  readonly artifact_id: string
  readonly version: number
  readonly attachment_id: string
  readonly rendition_id: string | null
  readonly sha256: string
  readonly size: number
  readonly media_type: string
  readonly by_actor: string
  readonly note: string | null
  readonly meta_json: string
  readonly client_id: string | null
  readonly created_at: string
}

export function loadArtifactRow(db: DatabaseSync, id: string): ArtifactRow | null {
  const row = db.prepare('SELECT * FROM board_artifacts WHERE id = ? AND deleted_at IS NULL').get(id) as ArtifactRow | undefined
  return row ?? null
}

/** The artifact when it exists and the caller can read its home channel; otherwise the 404 a missing one gets. */
export function readableArtifact(db: DatabaseSync, access: Access, id: string): ArtifactRow {
  const row = loadArtifactRow(db, id)
  if (!row || !access.readable(row.channel)) throw artifactNotFound(id)
  return row
}

export function loadVersionRow(db: DatabaseSync, artifactId: string, version: number): ArtifactVersionRow | null {
  const row = db
    .prepare('SELECT * FROM board_artifact_versions WHERE artifact_id = ? AND version = ?')
    .get(artifactId, version) as ArtifactVersionRow | undefined
  return row ?? null
}

function reviewStatsOf(metaJson: string): ReviewStats | undefined {
  try {
    const meta = JSON.parse(metaJson) as { review?: ReviewStats }
    return meta.review
  } catch {
    return undefined
  }
}

export function versionView(row: ArtifactVersionRow): ArtifactVersionView {
  const review = reviewStatsOf(row.meta_json)
  return {
    version: Number(row.version),
    size: Number(row.size),
    mediaType: row.media_type,
    sha256: row.sha256,
    by: authorOfActor(row.by_actor),
    note: row.note,
    createdAt: row.created_at,
    attachment: row.attachment_id,
    rendition: row.rendition_id,
    ...(review ? { review } : {}),
  }
}

/** Sent annotations on an artifact that live in channels the viewer can read. */
export function readableAnnotationCount(db: DatabaseSync, access: Access, artifactId: string): number {
  const rows = db
    .prepare('SELECT channel, COUNT(*) AS n FROM board_annotations WHERE artifact_id = ? GROUP BY channel')
    .all(artifactId) as Array<{ channel: string; n: number }>
  let total = 0
  for (const row of rows) if (access.readable(row.channel)) total += Number(row.n)
  return total
}

export function artifactView(db: DatabaseSync, access: Access, row: ArtifactRow): ArtifactView {
  return {
    id: row.id,
    name: row.name,
    title: row.title,
    kind: row.kind,
    channel: row.channel,
    by: authorOfActor(row.by_actor),
    headVersion: Number(row.head_version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    versions: Number(row.head_version),
    annotations: readableAnnotationCount(db, access, row.id),
  }
}

/** The artifacts a message carries, each pinned at the version that was sent. */
export function messageArtifacts(db: DatabaseSync, access: Access, messageId: number): ArtifactRefView[] {
  const rows = db
    .prepare(
      `SELECT ma.artifact_id AS id, ma.version AS version, a.name AS name, a.title AS title, a.kind AS kind,
              a.channel AS channel, a.head_version AS head_version, a.deleted_at AS deleted_at,
              v.size AS size, v.media_type AS media_type, v.meta_json AS meta_json
       FROM board_message_artifacts ma
       JOIN board_artifacts a ON a.id = ma.artifact_id
       JOIN board_artifact_versions v ON v.artifact_id = ma.artifact_id AND v.version = ma.version
       WHERE ma.message_id = ? ORDER BY ma.pos ASC`,
    )
    .all(messageId) as Array<{
    id: string
    version: number
    name: string
    title: string | null
    kind: ArtifactKind
    channel: string
    head_version: number
    deleted_at: string | null
    size: number
    media_type: string
    meta_json: string
  }>
  return rows.map((row): ArtifactRefView => {
    if (row.deleted_at !== null || !access.readable(row.channel)) return { id: row.id, unavailable: true }
    const review = reviewStatsOf(row.meta_json)
    return {
      id: row.id,
      name: row.name,
      title: row.title,
      kind: row.kind,
      version: Number(row.version),
      headVersion: Number(row.head_version),
      editedSinceSent: Number(row.head_version) > Number(row.version),
      size: Number(row.size),
      mediaType: row.media_type,
      annotations: readableAnnotationCount(db, access, row.id),
      ...(review ? { review } : {}),
    }
  })
}
