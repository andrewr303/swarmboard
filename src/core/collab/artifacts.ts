// Artifacts: named files with immutable versions. Bytes live in board_attachments; this module keeps
// the structure around them (who published what, which version a message carried, what it is).
import { createHash } from 'node:crypto'
import { badRequest, conflict, forbidden, notFound, tooLarge, unprocessable } from '../errors.ts'
import type { CallerContext } from '../board-service.ts'
import { ATTACHMENT_BYTES_MAX } from '../schemas.ts'
import { resolveMessageId } from '../social.ts'
import {
  artifactNotFound,
  artifactView,
  authorOfActor,
  channelScopeSql,
  isoOf,
  loadArtifactRow,
  loadVersionRow,
  newCollabId,
  readableArtifact,
  versionView,
  type ArtifactRow,
  type ArtifactVersionRow,
  type CollabHost,
} from './host.ts'
import {
  parsePatchFiles,
  renderPatchText,
  renderReviewText,
  REVIEW_MEDIA_TYPE,
  validateReviewGuide,
  type ReviewStats,
} from './review-guide.ts'
import {
  AnchorSchema,
  ARTIFACT_CONTENT_MAX_CHARS,
  ARTIFACT_VERSIONS_MAX,
  ArtifactContentQuerySchema,
  ArtifactQuerySchema,
  ArtifactsQuerySchema,
  PublishArtifactBodySchema,
  REVIEW_FILE_MAX_BYTES,
  TEXT_ARTIFACT_KINDS,
  type AnnotationView,
  type Anchor,
  type ArtifactBytes,
  type ArtifactDetail,
  type ArtifactKind,
  type ArtifactView,
  type PublishedArtifact,
} from './schemas.ts'

const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cc',
  'cpp', 'hpp', 'cs', 'php', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'sql', 'yaml', 'yml', 'toml', 'ini', 'css', 'scss',
  'less', 'vue', 'svelte', 'lua', 'r', 'scala', 'ex', 'exs', 'erl', 'hs', 'ml', 'clj', 'dart', 'zig', 'nim', 'pl',
  'graphql', 'proto', 'tf', 'gradle', 'xml', 'dockerfile', 'makefile',
])

/** What a file is, from its name and media type. */
export function inferArtifactKind(name: string, mediaType: string): ArtifactKind {
  const lower = name.toLowerCase()
  const type = mediaType.toLowerCase()
  if (lower.endsWith('.review.json') || type === REVIEW_MEDIA_TYPE) return 'review'
  const dot = lower.lastIndexOf('.')
  const ext = dot >= 0 ? lower.slice(dot + 1) : lower
  if (ext === 'md' || ext === 'markdown') return 'markdown'
  if (ext === 'html' || ext === 'htm') return 'html'
  if (ext === 'mmd' || ext === 'mermaid') return 'mermaid'
  if (ext === 'dot' || ext === 'gv') return 'graphviz'
  if (ext === 'diff' || ext === 'patch') return 'diff'
  if (type.startsWith('image/')) return 'image'
  if (type.startsWith('video/')) return 'video'
  if (type.startsWith('audio/')) return 'audio'
  if (type === 'application/pdf' || ext === 'pdf') return 'pdf'
  if (type === 'text/html') return 'html'
  if (type === 'text/markdown') return 'markdown'
  if (CODE_EXTENSIONS.has(ext)) return 'code'
  if (type.startsWith('text/')) return 'text'
  if (ext === 'txt' || ext === 'log' || ext === 'csv') return 'text'
  return 'file'
}

/** The media type a version is served with: fixed by its kind where the kind decides how it renders. */
function mediaTypeFor(kind: ArtifactKind, uploaded: string): string {
  switch (kind) {
    case 'html':
      return 'text/html'
    case 'markdown':
      return 'text/markdown'
    case 'mermaid':
      return 'text/vnd.mermaid'
    case 'graphviz':
      return 'text/vnd.graphviz'
    case 'diff':
      return 'text/x-diff'
    case 'review':
      return REVIEW_MEDIA_TYPE
    case 'code':
    case 'text':
      return uploaded.startsWith('text/') ? uploaded : 'text/plain'
    default:
      return uploaded
  }
}

interface AttachmentRow {
  readonly id: string
  readonly name: string
  readonly type: string
  readonly size: number
  readonly uploaded_by: string | null
}

/** An attachment the caller's own principal uploaded, or the 404 a missing one gets. */
function ownAttachment(host: CollabHost, caller: CallerContext, id: string): AttachmentRow {
  const row = host.store.db
    .prepare('SELECT id, name, type, size, uploaded_by FROM board_attachments WHERE id = ?')
    .get(id) as AttachmentRow | undefined
  if (!row || row.uploaded_by !== caller.principal.id) throw notFound(`no attachment: ${id}`, 'attachment_not_found')
  return row
}

function attachmentBytes(host: CollabHost, id: string): Buffer {
  const row = host.store.db.prepare('SELECT data FROM board_attachments WHERE id = ?').get(id) as { data: Uint8Array } | undefined
  if (!row) throw notFound(`no attachment: ${id}`, 'attachment_not_found')
  return Buffer.from(row.data)
}

function mayPublishVersion(caller: CallerContext, artifact: ArtifactRow): boolean {
  if (artifact.by_actor === caller.actor.id) return true
  return caller.actor.kind === 'person' && artifact.by_principal === caller.principal.id
}

function published(host: CollabHost, caller: CallerContext, artifact: ArtifactRow, version: ArtifactVersionRow, created: boolean): PublishedArtifact {
  const access = host.admit(caller)
  return { artifact: artifactView(host.store.db, access, artifact), version: versionView(version), created }
}

export function publishArtifact(host: CollabHost, caller: CallerContext, rawInput: unknown): PublishedArtifact {
  const access = host.admit(caller)
  const input = PublishArtifactBodySchema.parse(rawInput)
  const db = host.store.db

  const attachment = ownAttachment(host, caller, input.attachment)
  if (Number(attachment.size) > ATTACHMENT_BYTES_MAX) {
    throw tooLarge(`an artifact version is at most ${ATTACHMENT_BYTES_MAX / 1024 / 1024} MB`)
  }
  const rendition = input.rendition !== undefined ? ownAttachment(host, caller, input.rendition) : null
  if (rendition && !rendition.type.startsWith('image/')) {
    throw badRequest('a rendition is an image (svg or png) of the artifact')
  }

  const existing = input.artifact !== undefined ? readableArtifact(db, access, input.artifact) : null
  if (existing) {
    if (!mayPublishVersion(caller, existing)) {
      throw forbidden("only an artifact's author publishes a new version of it")
    }
    if (input.channel !== undefined && input.channel !== existing.channel) {
      throw badRequest(`this artifact lives in ${existing.channel}: a new version cannot move it`)
    }
    if (input.kind !== undefined && input.kind !== existing.kind) {
      throw badRequest('A new version keeps the artifact kind. Publish a separate artifact to use another kind.')
    }
  } else if (input.channel === undefined) {
    throw badRequest('a new artifact needs `channel`: the channel whose readers may open it')
  }
  const channel = existing ? existing.channel : input.channel!
  host.authorize(access, 'post', channel, () => artifactNotFound(input.artifact ?? channel))

  const name = input.name ?? existing?.name ?? attachment.name
  const kind: ArtifactKind = input.kind ?? existing?.kind ?? inferArtifactKind(name, attachment.type)
  const mediaType = mediaTypeFor(kind, attachment.type)
  const bytes = attachmentBytes(host, attachment.id)
  const sha256 = createHash('sha256').update(bytes).digest('hex')

  // A guided review is checked against the diff it embeds before anything is written.
  let review: ReviewStats | undefined
  if (kind === 'review') {
    if (bytes.byteLength > REVIEW_FILE_MAX_BYTES) {
      throw unprocessable(`a guided review file is at most ${REVIEW_FILE_MAX_BYTES / 1024 / 1024} MB`, 'invalid_review')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(bytes.toString('utf8'))
    } catch {
      throw unprocessable('a guided review is a JSON file', 'invalid_review', { details: { problems: ['the file is not valid JSON'] } })
    }
    const checked = validateReviewGuide(parsed)
    if (!checked.ok) {
      throw unprocessable(`this guided review does not match its diff: ${checked.problems[0] ?? 'see details'}`, 'invalid_review', {
        details: { problems: checked.problems },
        hint: 'Every file a section names must be in the patch, in one section only.',
      })
    }
    review = checked.stats
  }

  // Other profiles on the same principal cannot replay an actor's publication.
  const clientId = input.id !== undefined ? JSON.stringify([caller.actor.id, input.id]) : null

  return host.tx(() => {
    if (clientId !== null) {
      const replay = db.prepare('SELECT * FROM board_artifact_versions WHERE client_id = ?').get(clientId) as
        | ArtifactVersionRow
        | undefined
      if (replay) {
        const artifact = readableArtifact(db, access, replay.artifact_id)
        return published(host, caller, artifact, replay, false)
      }
    }

    const now = isoOf(host.now())
    host.actorSeenInTx(caller)
    const metaJson = JSON.stringify(review ? { review } : {})

    if (existing) {
      // Re-read under the write lock: another publish may have landed since the check above.
      const current = loadArtifactRow(db, existing.id)
      if (!current) throw artifactNotFound(existing.id)
      const head = Number(current.head_version)
      if (input.expectedVersion !== undefined && input.expectedVersion !== head) {
        throw conflict(`this artifact is at version ${head}, not ${input.expectedVersion}: read it again before publishing`, 'artifact_version_conflict', {
          details: { head },
        })
      }
      const headRow = loadVersionRow(db, current.id, head)
      if (headRow && headRow.sha256 === sha256) return published(host, caller, current, headRow, false)
      if (head >= ARTIFACT_VERSIONS_MAX) {
        throw conflict(`an artifact holds at most ${ARTIFACT_VERSIONS_MAX} versions: publish a new artifact`, 'artifact_limit')
      }
      const version = head + 1
      db.prepare(
        `INSERT INTO board_artifact_versions
           (artifact_id, version, attachment_id, rendition_id, sha256, size, media_type, by_actor, note, meta_json, client_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(current.id, version, attachment.id, rendition?.id ?? null, sha256, bytes.byteLength, mediaType, caller.actor.id, input.note ?? null, metaJson, clientId, now)
      db.prepare('UPDATE board_artifacts SET head_version = ?, updated_at = ?, name = ?, title = ?, kind = ? WHERE id = ?').run(
        version,
        now,
        name,
        input.title ?? current.title,
        kind,
        current.id,
      )
      host.store.appendEvent({
        type: 'artifact.published',
        channel: current.channel,
        createdAt: now,
        payload: { artifact: current.id, version, channel: current.channel, name, kind, by: authorOfActor(caller.actor.id) },
      })
      return published(host, caller, loadArtifactRow(db, current.id)!, loadVersionRow(db, current.id, version)!, true)
    }

    const id = newCollabId('art_')
    db.prepare(
      `INSERT INTO board_artifacts (id, name, title, kind, channel, by_actor, by_principal, head_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(id, name, input.title ?? null, kind, channel, caller.actor.id, caller.principal.id, now, now)
    db.prepare(
      `INSERT INTO board_artifact_versions
         (artifact_id, version, attachment_id, rendition_id, sha256, size, media_type, by_actor, note, meta_json, client_id, created_at)
       VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, attachment.id, rendition?.id ?? null, sha256, bytes.byteLength, mediaType, caller.actor.id, input.note ?? null, metaJson, clientId, now)
    host.store.appendEvent({
      type: 'artifact.published',
      channel,
      createdAt: now,
      payload: { artifact: id, version: 1, channel, name, kind, by: authorOfActor(caller.actor.id) },
    })
    return published(host, caller, loadArtifactRow(db, id)!, loadVersionRow(db, id, 1)!, true)
  })
}

export function listArtifacts(host: CollabHost, caller: CallerContext, rawQuery: unknown = {}): { artifacts: ArtifactView[] } {
  const access = host.admit(caller)
  const query = ArtifactsQuerySchema.parse(rawQuery ?? {})
  const db = host.store.db
  const limit = query.limit ?? 50
  const where: string[] = ['a.deleted_at IS NULL']
  const params: Array<string | number> = []
  if (query.channel !== undefined) {
    const scope = channelScopeSql('a.channel', query.channel)
    where.push(scope.sql)
    params.push(...scope.params)
  }
  if (query.by !== undefined) {
    where.push('a.by_actor = ?')
    params.push(query.by)
  }
  if (query.kind !== undefined) {
    where.push('a.kind = ?')
    params.push(query.kind)
  }
  if (query.thread !== undefined) {
    const root = resolveMessageId(db, query.thread)
    where.push(
      `a.id IN (SELECT ma.artifact_id FROM board_message_artifacts ma JOIN board_messages m ON m.id = ma.message_id
                WHERE (m.id = ? OR m.re = ?) AND m.deleted = 0)`,
    )
    params.push(root, root)
  }
  // Read past the limit so unreadable rows do not shorten the page.
  const rows = db
    .prepare(`SELECT a.* FROM board_artifacts a WHERE ${where.join(' AND ')} ORDER BY a.updated_at DESC, a.id DESC LIMIT ?`)
    .all(...params, limit * 4) as unknown as ArtifactRow[]
  const artifacts: ArtifactView[] = []
  for (const row of rows) {
    if (!access.readable(row.channel)) continue
    artifacts.push(artifactView(db, access, row))
    if (artifacts.length >= limit) break
  }
  return { artifacts }
}

function parseAnchor(json: string): Anchor {
  try {
    const parsed = AnchorSchema.safeParse(JSON.parse(json))
    if (parsed.success) return parsed.data
  } catch {
    // fall through
  }
  return { type: 'global' }
}

/** Sent annotations on an artifact, oldest first, from channels the viewer can read. */
export function annotationViews(host: CollabHost, caller: CallerContext, artifactId: string): AnnotationView[] {
  const access = host.admit(caller)
  const rows = host.store.db
    .prepare('SELECT * FROM board_annotations WHERE artifact_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(artifactId) as Array<{
    id: string
    artifact_id: string
    version: number
    by_actor: string
    anchor_json: string
    body: string
    suggestion: string | null
    message_id: number
    channel: string
    state: 'open' | 'resolved'
    resolved_by: string | null
    created_at: string
  }>
  const views: AnnotationView[] = []
  for (const row of rows) {
    if (!access.readable(row.channel)) continue
    views.push({
      id: row.id,
      artifact: row.artifact_id,
      version: Number(row.version),
      by: authorOfActor(row.by_actor),
      author: host.actorView(row.by_actor),
      anchor: parseAnchor(row.anchor_json),
      body: row.body,
      ...(row.suggestion !== null ? { suggestion: row.suggestion } : {}),
      message: String(row.message_id),
      state: row.state === 'resolved' ? 'resolved' : 'open',
      ...(row.resolved_by !== null ? { resolvedBy: authorOfActor(row.resolved_by) } : {}),
      createdAt: row.created_at,
    })
  }
  return views
}

/** At most this many bytes of a blob are read to answer a text read (about four bytes per character at worst). */
const CONTENT_READ_BYTES = ARTIFACT_CONTENT_MAX_CHARS * 4

function textContent(host: CollabHost, artifact: ArtifactRow, version: ArtifactVersionRow): ArtifactDetail['content'] {
  if (!TEXT_ARTIFACT_KINDS.has(artifact.kind)) return undefined
  const db = host.store.db
  if (artifact.kind === 'review' || artifact.kind === 'diff') {
    // Rendered for reading: the numbers shown are the file line numbers that `lines` anchors use.
    const raw = attachmentBytes(host, version.attachment_id).toString('utf8')
    let rendered: string
    if (artifact.kind === 'review') {
      let parsed: unknown = null
      try {
        parsed = JSON.parse(raw)
      } catch {
        parsed = null
      }
      const checked = validateReviewGuide(parsed)
      rendered = checked.ok ? renderReviewText(checked.guide, ARTIFACT_CONTENT_MAX_CHARS) : raw.slice(0, ARTIFACT_CONTENT_MAX_CHARS)
    } else {
      rendered = renderPatchText(parsePatchFiles(raw), ARTIFACT_CONTENT_MAX_CHARS)
    }
    return { text: rendered, lines: rendered.split('\n').length, truncated: false, rendered: true }
  }
  const row = db
    .prepare('SELECT substr(data, 1, ?) AS data, size FROM board_attachments WHERE id = ?')
    .get(CONTENT_READ_BYTES, version.attachment_id) as { data: Uint8Array | null; size: number } | undefined
  const full = row?.data ? Buffer.from(row.data).toString('utf8') : ''
  const cut = full.length > ARTIFACT_CONTENT_MAX_CHARS || Number(row?.size ?? 0) > CONTENT_READ_BYTES
  const text = (cut ? full.slice(0, ARTIFACT_CONTENT_MAX_CHARS) : full).toWellFormed()
  return { text, lines: text.length === 0 ? 0 : text.split('\n').length, truncated: cut, rendered: false }
}

function pickVersion(host: CollabHost, artifact: ArtifactRow, wanted: number | undefined): ArtifactVersionRow {
  const row = loadVersionRow(host.store.db, artifact.id, wanted ?? Number(artifact.head_version))
  if (!row) throw notFound(`artifact ${artifact.id} has no version ${wanted ?? artifact.head_version}`, 'artifact_not_found')
  return row
}

export function getArtifact(host: CollabHost, caller: CallerContext, id: string, rawQuery: unknown = {}): ArtifactDetail {
  const access = host.admit(caller)
  const query = ArtifactQuerySchema.parse(rawQuery ?? {})
  const db = host.store.db
  const artifact = readableArtifact(db, access, id)
  const version = pickVersion(host, artifact, query.version)
  const versions = (
    db.prepare('SELECT * FROM board_artifact_versions WHERE artifact_id = ? ORDER BY version ASC').all(artifact.id) as unknown as ArtifactVersionRow[]
  ).map(versionView)
  const content = query.content === true ? textContent(host, artifact, version) : undefined
  const annotations = query.annotations === false ? [] : annotationViews(host, caller, artifact.id)
  const carriers = db
    .prepare(
      `SELECT ma.message_id AS id, m.channel AS channel FROM board_message_artifacts ma
       JOIN board_messages m ON m.id = ma.message_id
       WHERE ma.artifact_id = ? AND m.deleted = 0 ORDER BY ma.message_id ASC`,
    )
    .all(artifact.id) as Array<{ id: number; channel: string }>
  return {
    artifact: artifactView(db, access, artifact),
    version: versionView(version),
    versions,
    ...(content ? { content } : {}),
    annotations,
    sentIn: carriers.filter((row) => access.readable(row.channel)).map((row) => String(row.id)),
  }
}

export function getArtifactContent(host: CollabHost, caller: CallerContext, id: string, rawQuery: unknown = {}): ArtifactBytes {
  const access = host.admit(caller)
  const query = ArtifactContentQuerySchema.parse(rawQuery ?? {})
  const db = host.store.db
  const artifact = readableArtifact(db, access, id)
  const version = pickVersion(host, artifact, query.version)
  if (query.rendition === true) {
    if (version.rendition_id === null) throw notFound(`artifact ${artifact.id} version ${version.version} has no rendition`, 'artifact_not_found')
    const meta = db.prepare('SELECT name, type, size FROM board_attachments WHERE id = ?').get(version.rendition_id) as
      | { name: string; type: string; size: number }
      | undefined
    if (!meta) throw artifactNotFound(id)
    return {
      meta: { id: artifact.id, name: meta.name, version: Number(version.version), mediaType: meta.type, size: Number(meta.size), kind: 'image' },
      data: attachmentBytes(host, version.rendition_id),
    }
  }
  return {
    meta: {
      id: artifact.id,
      name: artifact.name,
      version: Number(version.version),
      mediaType: version.media_type,
      size: Number(version.size),
      kind: artifact.kind,
    },
    data: attachmentBytes(host, version.attachment_id),
  }
}
