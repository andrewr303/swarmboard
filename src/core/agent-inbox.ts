// Read models for the agent digest. Apply channel scope in SQLite, then admit rows
// through the caller's live access rules before counting them against a page limit.
import type { DatabaseSync } from 'node:sqlite'
import type { Access, CallerContext } from './board-service.ts'
import { channelScopeSql } from './collab/host.ts'
import type { AgentInboxView, ChannelKind, CompactTaskDigest } from './schemas.ts'
import { dmSlug, excerptOf, inferChannelKind, parseDmPeers } from './social.ts'
import { isoOf, stateNow, type TaskRow } from './tasks/row.ts'

export interface InboxReader {
  db: DatabaseSync
  caller: CallerContext
  access: Access
  channel?: string
  nowMs: number
}

type TaskPreview = Pick<TaskRow, 'task_id' | 'channel' | 'thread' | 'state' | 'owner' | 'for_actor' | 'claim_until_ms'> & {
  text: string
  created_at: number
  replies: number
  reply_id: number | null
  reply_by: string
  reply_handle: string | null
  reply_text: string
  reply_time: number
}

export function inboxTasks(reader: InboxReader, pool: 'assigned' | 'ready', limit: number): CompactTaskDigest[] {
  const { db, access, caller, channel, nowMs } = reader
  const scope = channelScopeSql('t.channel', channel)
  const me = caller.actor.id
  const owner = caller.principal.id
  const filter = pool === 'assigned'
    ? {
        sql: `t.state IN ('waiting', 'ready', 'claimed', 'blocked')
              AND ((t.for_actor = ? AND t.owner = ?) OR (t.state = 'claimed' AND t.claim_actor = ? AND t.claim_until_ms > ?))`,
        params: [me, owner, me, nowMs],
      }
    : {
        sql: `t.for_actor IS NULL AND t.owner = ?
              AND (t.state = 'ready' OR (t.state = 'claimed' AND t.claim_until_ms <= ?))`,
        params: [owner, nowMs],
      }

  // The (re, id) index finds the latest live reply even if the newest was deleted.
  const rows = db.prepare(
    `SELECT t.task_id, t.channel, t.thread, t.state, t.owner, t.for_actor, t.claim_until_ms,
            m.text, m.created_at, m.replies, r.id AS reply_id, r.by_actor AS reply_by,
            a.handle AS reply_handle, r.text AS reply_text, r.created_at AS reply_time
     FROM board_tasks t JOIN board_messages m ON m.id = t.task_id
     LEFT JOIN board_messages r ON r.id = (
       SELECT id FROM board_messages WHERE re = t.task_id AND deleted = 0 ORDER BY id DESC LIMIT 1
     )
     LEFT JOIN board_actors a ON a.id = r.by_actor
     WHERE t.root_deleted = 0 AND m.deleted = 0 AND m.re IS NULL AND ${scope.sql} AND ${filter.sql}
     ORDER BY t.priority DESC, t.task_id ASC`,
  ).iterate(...scope.params, ...filter.params) as Iterable<TaskPreview>
  const tasks: CompactTaskDigest[] = []
  for (const row of rows) {
    if (!access.readable(row.channel)) continue
    tasks.push({
      id: String(row.task_id),
      channel: row.channel,
      thread: row.thread,
      state: stateNow(row, nowMs),
      for: row.for_actor,
      owner: row.owner,
      text: excerptOf(row.text, 200),
      replies: row.replies,
      createdAt: isoOf(row.created_at),
      latestReply: row.reply_id === null ? null : {
        id: String(row.reply_id),
        by: row.reply_by,
        handle: row.reply_handle,
        excerpt: excerptOf(row.reply_text, 160),
        createdAt: isoOf(row.reply_time),
      },
    })
    if (tasks.length === limit) break
  }
  return tasks
}

interface ChannelPreview {
  channel: string
  kind: ChannelKind | null
  last_index: number
  unread: number
  others: number
  author: string
  text: string
}

export function inboxChannels({ db, caller, access, channel }: InboxReader): Pick<AgentInboxView, 'unreadChannels' | 'unreadDms'> {
  const scope = channelScopeSql('m.channel', channel)
  const me = caller.actor.id
  // Without a cursor the group includes every live post, so an own post in
  // the group is sufficient to establish participation. No history rescan.
  const rows = db.prepare(
    `WITH unread AS (
       SELECT m.channel, COUNT(*) AS unread, SUM(m.by_actor != ?) AS others,
              MAX(m.id) AS latest, MAX(m.id) FILTER (WHERE m.by_actor != ?) AS latest_peer,
              MAX(rc.actor_id IS NOT NULL OR m.by_actor = ?) AS participated
       FROM board_messages m
       LEFT JOIN board_read_cursors rc ON rc.actor_id = ? AND rc.channel = m.channel
       WHERE ${scope.sql} AND m.deleted = 0 AND m.id > COALESCE(rc.last_read_index, 0)
       GROUP BY m.channel
     )
     SELECT u.channel, meta.kind, c.last_index, u.unread, u.others, p.text,
            COALESCE(a.handle, p.by_actor) AS author
     FROM unread u JOIN board_channels c ON c.path = u.channel
     LEFT JOIN board_channel_meta meta ON meta.path = u.channel
     JOIN board_messages p ON p.id = CASE WHEN meta.kind = 'dm' OR u.channel GLOB 'dm/*'
       THEN u.latest ELSE COALESCE(u.latest_peer, u.latest) END
     LEFT JOIN board_actors a ON a.id = p.by_actor
     WHERE COALESCE(meta.archived, 0) = 0
     ORDER BY (u.others > 0) DESC, u.participated DESC, c.last_index DESC`,
  ).iterate(me, me, me, me, ...scope.params) as Iterable<ChannelPreview>

  const mySlug = dmSlug(caller.actor.handle)
  const unreadChannels: AgentInboxView['unreadChannels'][number][] = []
  const unreadDms: AgentInboxView['unreadDms'][number][] = []
  for (const row of rows) {
    if (!access.readable(row.channel)) continue
    const kind = row.kind ?? inferChannelKind(row.channel)
    const counts = { channel: row.channel, unread: row.unread, lastIndex: row.last_index }
    if (kind === 'dm' || row.channel.startsWith('dm/')) {
      const peers = parseDmPeers(row.channel)
      const peer = peers ? (peers[0] === mySlug ? peers[1] : peers[0]) : row.channel.slice(3)
      unreadDms.push({ ...counts, peer, lastExcerpt: excerptOf(row.text, 160) })
    } else {
      unreadChannels.push({ ...counts, kind, unreadFromOthers: row.others, lastBy: row.author, lastExcerpt: excerptOf(row.text, 120) })
    }
  }
  unreadDms.sort((a, b) => b.lastIndex - a.lastIndex)
  return { unreadChannels, unreadDms }
}

export function inboxExpiredClaims({ db, access, caller, channel }: InboxReader, limit: number) {
  const scope = channelScopeSql('t.channel', channel)
  // Bound both event lookups to this thread. Older expiry events may lack
  // previousActor, in which case the last claim identifies the worker.
  const rows = db.prepare(
    `SELECT t.task_id, t.channel, t.expirations, m.text
     FROM board_tasks t JOIN board_messages m ON m.id = t.task_id
     WHERE t.root_deleted = 0 AND m.deleted = 0 AND m.re IS NULL
       AND t.state = 'ready' AND t.expirations > 0 AND ${scope.sql}
       AND ((t.for_actor = ? AND t.owner = ?) OR COALESCE(
         (SELECT json_extract(e.payload_json, '$.previousActor') FROM board_events e
          WHERE e.thread = t.thread AND e.type = 'task.expired' AND json_extract(e.payload_json, '$.id') = t.task_id
          ORDER BY e.log_index DESC LIMIT 1),
         (SELECT json_extract(e.payload_json, '$.by.actor') FROM board_events e
          WHERE e.thread = t.thread AND e.type = 'task.claimed' AND json_extract(e.payload_json, '$.id') = t.task_id
          ORDER BY e.log_index DESC LIMIT 1)
       ) = ?)
     ORDER BY t.updated_index DESC`,
  ).iterate(...scope.params, caller.actor.id, caller.principal.id, caller.actor.id) as Iterable<{
    task_id: number; channel: string; expirations: number; text: string
  }>
  const claims: NonNullable<AgentInboxView['expiredClaims']>[number][] = []
  for (const row of rows) {
    if (!access.readable(row.channel)) continue
    claims.push({
      id: String(row.task_id),
      channel: row.channel,
      text: excerptOf(row.text, 160),
      expirations: row.expirations,
      reason: 'lease_expired',
    })
    if (claims.length === limit) break
  }
  return claims
}
