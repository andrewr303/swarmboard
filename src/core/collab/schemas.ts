// Collaboration schemas and views: artifacts, asks with question cards, responses, annotations,
// drafts and inbox rows. Request bodies and queries are zod schemas (the ops registry names them);
// views are plain types.
import { z } from 'zod'
import {
  ActorId,
  AttachmentId,
  ChannelOrSubtree,
  ChannelPath,
  Ref,
  storable,
  type ActorView,
  type Author,
  type TaskState,
} from '../schemas.ts'
import type { InboxSection } from './inbox-sections.ts'
import type { ReviewStats } from './review-guide.ts'

export type { InboxSection } from './inbox-sections.ts'
export type { ReviewStats } from './review-guide.ts'

// ---------------------------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------------------------

/** Versions one artifact may hold. */
export const ARTIFACT_VERSIONS_MAX = 100
/** Characters of text content one artifact read returns. */
export const ARTIFACT_CONTENT_MAX_CHARS = 400_000
/** Bytes of a review file accepted before it is parsed. */
export const REVIEW_FILE_MAX_BYTES = 3 * 1024 * 1024
/** Serialized bytes of one annotation anchor. */
export const ANCHOR_MAX_BYTES = 16 * 1024
/** Serialized bytes of one draft. */
export const DRAFT_MAX_BYTES = 1024 * 1024
/** Recipients a `stopped` ask may reach. */
export const STOPPED_RECIPIENTS_MAX = 8
/** Open `stopped` asks one asker may hold. */
export const STOPPED_OPEN_MAX = 3

export const ARTIFACT_KINDS = [
  'markdown',
  'html',
  'mermaid',
  'graphviz',
  'image',
  'video',
  'audio',
  'code',
  'text',
  'diff',
  'review',
  'pdf',
  'file',
] as const
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

/** Kinds whose bytes are text an agent can read. */
export const TEXT_ARTIFACT_KINDS: ReadonlySet<ArtifactKind> = new Set<ArtifactKind>([
  'markdown',
  'html',
  'mermaid',
  'graphviz',
  'code',
  'text',
  'diff',
  'review',
])

export const ASK_KINDS = ['question', 'review', 'approval', 'brainstorm', 'fyi'] as const
export type AskKind = (typeof ASK_KINDS)[number]
export type AskState = 'open' | 'answered' | 'withdrawn' | 'superseded'
export const VERDICTS = ['approve', 'changes', 'comment'] as const
export type Verdict = (typeof VERDICTS)[number]

// ---------------------------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------------------------

const flag = z
  .union([z.enum(['true', 'false', '1', '0']), z.boolean()])
  .transform((value) => (typeof value === 'boolean' ? value : value === 'true' || value === '1'))

const words = (max: number) => z.string().max(max).refine(storable, 'text has a NUL character or a lone surrogate')
const unit = z.number().min(0).max(1)

const ArtifactKindSchema = z.enum(ARTIFACT_KINDS)
const AskKindSchema = z.enum(ASK_KINDS)
const VerdictSchema = z.enum(VERDICTS)

export const ARTIFACT_ID_PATTERN = /^art_[A-Za-z0-9_-]{22}$/
export const ANNOTATION_ID_PATTERN = /^ann_[A-Za-z0-9_-]{22}$/
const ArtifactIdSchema = z.string().regex(ARTIFACT_ID_PATTERN, 'invalid artifact id')
const AnnotationIdSchema = z.string().regex(ANNOTATION_ID_PATTERN, 'invalid annotation id')

const ArtifactRefSchema = z.strictObject({
  artifact: ArtifactIdSchema,
  version: z.number().int().positive().optional(),
})
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>

// ---------------------------------------------------------------------------------------------
// Anchors
// ---------------------------------------------------------------------------------------------

const point = z.tuple([unit, unit])

/**
 * Where an annotation points. For `diff` and `review` artifacts a `lines` anchor carries `file` and
 * `side`, and its numbers are that file's own line numbers on that side.
 */
export const AnchorSchema = z
  .discriminatedUnion('type', [
    z.strictObject({ type: z.literal('global') }),
    z.strictObject({
      type: z.literal('lines'),
      start: z.number().int().min(1),
      end: z.number().int().min(1).optional(),
      quote: words(500).optional(),
      file: words(512).min(1).optional(),
      side: z.enum(['old', 'new']).optional(),
    }),
    z.strictObject({
      type: z.literal('text'),
      quote: words(500).min(1),
      occurrence: z.number().int().min(1).optional(),
    }),
    z.strictObject({
      type: z.literal('element'),
      selector: words(1024).min(1),
      text: words(400).optional(),
      tag: words(40).optional(),
      point: z.strictObject({ x: unit, y: unit }).optional(),
    }),
    z.strictObject({ type: z.literal('point'), x: unit, y: unit }),
    z.strictObject({ type: z.literal('region'), x: unit, y: unit, w: unit, h: unit }),
    z.strictObject({
      type: z.literal('drawing'),
      strokes: z.array(z.strictObject({ points: z.array(point).min(1).max(2000) })).min(1).max(40),
      color: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/, 'a drawing colour is #rrggbb')
        .optional(),
    }),
    z.strictObject({ type: z.literal('time'), at: z.number().min(0), end: z.number().min(0).optional() }),
    z.strictObject({ type: z.literal('node'), id: words(200).min(1), label: words(200).optional() }),
    z.strictObject({ type: z.literal('section'), index: z.number().int().min(0), title: words(200).optional() }),
  ])
  .superRefine((anchor, ctx) => {
    if (anchor.type === 'lines' && anchor.end !== undefined && anchor.end < anchor.start) {
      ctx.addIssue({ code: 'custom', message: '`end` is before `start`', path: ['end'] })
    }
    if (anchor.type === 'time' && anchor.end !== undefined && anchor.end < anchor.at) {
      ctx.addIssue({ code: 'custom', message: '`end` is before `at`', path: ['end'] })
    }
    if (anchor.type === 'drawing') {
      const total = anchor.strokes.reduce((sum, stroke) => sum + stroke.points.length, 0)
      if (total > 2000) ctx.addIssue({ code: 'custom', message: 'a drawing holds at most 2000 points', path: ['strokes'] })
    }
  })
export type Anchor = z.infer<typeof AnchorSchema>

// ---------------------------------------------------------------------------------------------
// Questions and answers
// ---------------------------------------------------------------------------------------------

const QuestionOptionSchema = z.strictObject({
  label: words(120).min(1),
  detail: words(500).optional(),
  recommended: z.boolean().optional(),
  why: words(500).optional(),
  image: ArtifactRefSchema.optional(),
})
export type QuestionOption = z.infer<typeof QuestionOptionSchema>

const QuestionInputSchema = z.strictObject({
  key: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, 'a question key is a short slug')
    .optional(),
  prompt: words(500).min(1),
  detail: words(2000).optional(),
  kind: z.enum(['single', 'multi', 'text']).optional(),
  options: z.array(QuestionOptionSchema).max(8).optional(),
  allowOther: z.boolean().optional(),
})
export type QuestionInput = z.input<typeof QuestionInputSchema>

/** A question as stored: its key and kind are always set. */
export interface StoredQuestion {
  readonly key: string
  readonly prompt: string
  readonly detail?: string
  readonly kind: 'single' | 'multi' | 'text'
  readonly options?: readonly QuestionOption[]
  readonly allowOther: boolean
}

const AnswerInputSchema = z.strictObject({
  question: z.string().min(1).max(40),
  selected: z.array(words(120).min(1)).max(8).optional(),
  other: words(2000).optional(),
  text: words(4000).optional(),
  note: words(2000).optional(),
  skipped: z.boolean().optional(),
})
export type AnswerInput = z.infer<typeof AnswerInputSchema>

const AnnotationInputSchema = z.strictObject({
  artifact: ArtifactIdSchema,
  version: z.number().int().positive().optional(),
  // Validated against AnchorSchema by the service, so a bad anchor is `invalid_anchor`, not a generic 400.
  anchor: z.record(z.string(), z.unknown()),
  body: words(4000).min(1),
  suggestion: words(8000).optional(),
})
export type AnnotationInput = z.infer<typeof AnnotationInputSchema>

// ---------------------------------------------------------------------------------------------
// Request bodies and queries (named by the ops registry)
// ---------------------------------------------------------------------------------------------

export const PublishArtifactBodySchema = z.strictObject({
  artifact: ArtifactIdSchema.optional(),
  expectedVersion: z.number().int().positive().optional(),
  attachment: AttachmentId,
  name: words(200).min(1).optional(),
  title: words(200).min(1).optional(),
  kind: ArtifactKindSchema.optional(),
  channel: ChannelPath.optional(),
  note: words(1000).optional(),
  rendition: AttachmentId.optional(),
  id: z.string().min(1).max(200).refine(storable, 'id has a NUL character or a lone surrogate').optional(),
})
export type PublishArtifactInput = z.input<typeof PublishArtifactBodySchema>

export const ArtifactsQuerySchema = z.strictObject({
  channel: ChannelOrSubtree.optional(),
  thread: Ref.optional(),
  by: ActorId.optional(),
  kind: ArtifactKindSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})
export type ArtifactsQueryInput = z.input<typeof ArtifactsQuerySchema>

export const ArtifactQuerySchema = z.strictObject({
  version: z.coerce.number().int().positive().optional(),
  content: flag.optional(),
  annotations: flag.optional(),
})
export type ArtifactQueryInput = z.input<typeof ArtifactQuerySchema>

export const ArtifactContentQuerySchema = z.strictObject({
  version: z.coerce.number().int().positive().optional(),
  rendition: flag.optional(),
})
export type ArtifactContentQueryInput = z.input<typeof ArtifactContentQuerySchema>

export const AskBodySchema = z
  .strictObject({
    channel: ChannelPath.optional(),
    re: Ref.optional(),
    text: words(8000).min(1),
    to: z.array(z.string().min(1).max(256)).max(16).default([]),
    kind: AskKindSchema.optional(),
    questions: z.array(QuestionInputSchema).max(8).optional(),
    artifacts: z.array(ArtifactRefSchema).max(10).optional(),
    stopped: words(300).min(1).optional(),
    holds: z.array(Ref).max(20).optional(),
    decision: z.boolean().optional(),
    quorum: z.number().int().min(1).max(16).optional(),
    fallback: z
      .strictObject({
        after: z.number().int().min(60).max(86_400),
        option: words(120).optional(),
        note: words(300).optional(),
      })
      .optional(),
    supersedes: z.array(Ref).max(8).optional(),
    id: z.string().min(1).max(200).refine(storable, 'id has a NUL character or a lone surrogate').optional(),
    after: Ref.optional(),
  })
  .refine((body) => (body.channel === undefined) !== (body.re === undefined), {
    message: 'an ask needs `channel` (a new thread) or `re` (inside a thread), not both',
  })
  .refine((body) => body.text.trim().length > 0, { message: 'ask text is empty', path: ['text'] })
export type AskInput = z.input<typeof AskBodySchema>

export const RespondBodySchema = z.strictObject({
  text: words(8000).optional(),
  answers: z.array(AnswerInputSchema).max(8).optional(),
  annotations: z.array(AnnotationInputSchema).max(100).optional(),
  artifacts: z.array(ArtifactRefSchema).max(5).optional(),
  verdict: VerdictSchema.optional(),
  resolve: z.array(AnnotationIdSchema).max(100).optional(),
  decline: z.boolean().optional(),
  withdraw: z.boolean().optional(),
  draft: z.boolean().optional(),
  id: z.string().min(1).max(200).refine(storable, 'id has a NUL character or a lone surrogate').optional(),
})
export type RespondInput = z.input<typeof RespondBodySchema>

export const AsksQuerySchema = z.strictObject({
  box: z.enum(['waiting', 'mine', 'decisions', 'between', 'all']).optional(),
  state: z.enum(['open', 'answered', 'withdrawn', 'superseded']).optional(),
  channel: ChannelOrSubtree.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})
export type AsksQueryInput = z.input<typeof AsksQuerySchema>

export const DraftsQuerySchema = z.strictObject({
  thread: Ref.optional(),
})
export type DraftsQueryInput = z.input<typeof DraftsQuerySchema>

export const InboxRowsQuerySchema = z.strictObject({
  project: z.string().min(1).max(200).optional(),
  channel: ChannelOrSubtree.optional(),
  limit: z.coerce.number().int().min(1).max(2000).optional(),
})
export type InboxRowsQueryInput = z.input<typeof InboxRowsQuerySchema>

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

export interface ArtifactVersionView {
  readonly version: number
  readonly size: number
  readonly mediaType: string
  readonly sha256: string
  readonly by: Author
  readonly note: string | null
  readonly createdAt: string
  readonly attachment: string
  readonly rendition: string | null
  readonly review?: ReviewStats
}

export interface ArtifactView {
  readonly id: string
  readonly name: string
  readonly title: string | null
  readonly kind: ArtifactKind
  readonly channel: string
  readonly by: Author
  readonly headVersion: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly versions: number
  readonly annotations: number
}

/** An artifact as a message carries it. When the viewer cannot read its home channel only `id` and `unavailable` are set. */
export type ArtifactRefView =
  | {
      readonly id: string
      readonly name: string
      readonly title: string | null
      readonly kind: ArtifactKind
      /** The version that was sent. */
      readonly version: number
      readonly headVersion: number
      readonly editedSinceSent: boolean
      readonly size: number
      readonly mediaType: string
      readonly annotations: number
      readonly review?: ReviewStats
    }
  | { readonly id: string; readonly unavailable: true }

export interface AnnotationView {
  readonly id: string
  readonly artifact: string
  readonly version: number
  readonly by: Author
  readonly author: ActorView | null
  readonly anchor: Anchor
  readonly body: string
  readonly suggestion?: string
  readonly message: string
  readonly state: 'open' | 'resolved'
  readonly resolvedBy?: Author
  readonly createdAt: string
}

export interface QuestionAnswerView {
  readonly by: Author
  readonly selected: readonly string[]
  readonly other?: string
  readonly text?: string
  readonly note?: string
  readonly skipped?: boolean
  readonly overrides?: boolean
  readonly at: string
}

export interface QuestionView extends StoredQuestion {
  readonly answers: readonly QuestionAnswerView[]
}

export interface AskFallback {
  readonly after: number
  readonly option?: string
  readonly note?: string
}

export interface AskView {
  readonly id: string
  readonly kind: AskKind
  readonly by: Author
  readonly to: readonly string[]
  readonly state: AskState
  /** Open but older than its fallback time or 24 hours: it no longer waits on anyone. */
  readonly stale: boolean
  readonly stopped: string | null
  readonly holds: readonly string[]
  readonly decision: boolean
  readonly quorum: number
  readonly fallback?: AskFallback
  readonly questions: readonly QuestionView[]
  /** The author's words before adding the plain-text fallback for question cards. */
  readonly sourceText?: string
  readonly responders: number
  readonly declined: number
  readonly closedAt: string | null
  readonly waitingOnViewer: boolean
  readonly viewerAnswered: boolean
  readonly viewerMayDecide: boolean
}

export interface AskListItem extends AskView {
  readonly channel: string
  readonly root: string
  readonly text: string
  readonly artifacts: readonly ArtifactRefView[]
  readonly createdAt: string
  readonly responses?: readonly (ResponseView & { readonly by: Author })[]
}

export interface ResponseView {
  readonly ask: string | null
  readonly verdict: Verdict | null
  readonly counted: boolean
  readonly overrides: boolean
  readonly byKind: string
  readonly assurance: string | null
  readonly answers: readonly AnswerInput[]
  readonly annotations: number
}

export interface DraftBody {
  readonly text?: string
  readonly answers?: readonly AnswerInput[]
  readonly annotations?: readonly AnnotationInput[]
  readonly artifacts?: readonly ArtifactRef[]
  readonly verdict?: Verdict
}

export interface DraftView {
  readonly re: string
  readonly root: string
  readonly channel: string
  readonly body: DraftBody
  readonly updatedAt: string
  readonly counts: { readonly picks: number; readonly annotations: number; readonly words: boolean }
}

/** What a message gains when it carries artifacts, an ask or a response. */
export interface MessageCollabFields {
  readonly artifacts?: readonly ArtifactRefView[]
  readonly ask?: AskView
  readonly response?: ResponseView
}

export interface AskDigest {
  readonly id: string
  readonly channel: string
  readonly root: string
  readonly kind: AskKind
  readonly by: string
  readonly to: readonly string[]
  readonly state: AskState
  readonly stopped: boolean
  readonly holds: number
  readonly questions: number
  readonly artifacts: readonly { readonly id: string; readonly name: string; readonly kind: ArtifactKind; readonly version: number }[]
  readonly excerpt: string
  readonly createdAt: string
  readonly responders: number
}

export type NudgeKind = 'answer_ask' | 'ask_unanswered' | 'review_before_done' | 'silent_claim' | 'peer_active'

/** A short prompt to collaborate, built only from counts, ids, handles and channel paths. */
export interface Nudge {
  readonly kind: NudgeKind
  readonly text: string
  readonly refs: readonly string[]
}

/** What the agent inbox digest gains. */
export interface AgentInboxCollabFields {
  readonly asks?: { readonly waiting: readonly AskDigest[]; readonly mine: readonly AskDigest[] }
  readonly nudges?: readonly Nudge[]
}

export interface InboxRow {
  readonly root: string
  readonly channel: string
  readonly project: string | null
  readonly subchannel?: string
  readonly title: string
  readonly preview: string
  readonly lastAt: string
  readonly lastBy: Author
  readonly authors: readonly Author[]
  readonly messages: number
  readonly replies?: number
  readonly unread: number
  readonly section: InboxSection
  readonly taskState?: TaskState
  readonly ask?: {
    readonly id: string
    readonly kind: AskKind
    readonly by: Author
    readonly questions: number
    readonly holds: number
    readonly stopped: boolean
    readonly to: readonly string[]
  }
  readonly artifacts: readonly { readonly id: string; readonly name: string; readonly kind: ArtifactKind }[]
  readonly artifactCount: number
  readonly review?: ReviewStats
  readonly draft?: { readonly picks: number; readonly annotations: number; readonly words: boolean; readonly updatedAt: string }
  readonly sent?: {
    readonly message: string
    readonly at: string
    readonly to: readonly string[]
    readonly delivery: 'queued' | 'read'
    readonly readAt?: string
  }
}

export interface InboxRowsPage {
  readonly rows: readonly InboxRow[]
  readonly total: number
  readonly counts: Readonly<Record<InboxSection, number>>
  readonly projects: readonly {
    readonly slug: string
    readonly name: string
    readonly waiting: number
    readonly unread: number
    readonly threads?: number
    readonly lastAt?: string | null
  }[]
}

export interface PublishedArtifact {
  readonly artifact: ArtifactView
  readonly version: ArtifactVersionView
  readonly created: boolean
}

export interface ArtifactDetail {
  readonly artifact: ArtifactView
  readonly version: ArtifactVersionView
  readonly versions: readonly ArtifactVersionView[]
  readonly content?: { readonly text: string; readonly lines: number; readonly truncated: boolean; readonly rendered: boolean }
  readonly annotations: readonly AnnotationView[]
  readonly sentIn: readonly string[]
}

export interface ArtifactBytes {
  readonly meta: {
    readonly id: string
    readonly name: string
    readonly version: number
    readonly mediaType: string
    readonly size: number
    readonly kind: ArtifactKind
  }
  readonly data: Buffer
}

export interface AskRecipientView {
  readonly handle: string
  readonly actor: string
  readonly status: 'active' | 'busy' | 'idle' | 'offline' | 'unknown'
}
