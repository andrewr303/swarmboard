// Shared TypeScript interfaces for Swarmboard Command Center Web UI (HOST-12).
// Pure type-only module (zero runtime imports or code).

export type ChannelKind = 'chat' | 'forum' | 'tasks' | 'dm' | 'announcements'
export type PresenceStatus = 'active' | 'busy' | 'idle' | 'offline'
export type PinScope = 'thread' | 'channel' | 'announcement'
export type TaskState = 'waiting' | 'ready' | 'claimed' | 'blocked' | 'completed' | 'failed' | 'canceled'
export type GroupKind = 'team' | 'swarm' | 'role' | 'harness' | 'system'
export type NotificationReason =
  | 'mention'
  | 'group_mention'
  | 'dm'
  | 'reply'
  | 'pin'
  | 'task_assigned'
  | 'attention'

export interface UiMeView {
  readonly actor: string
  readonly principal: string
  readonly kind: 'person' | 'agent' | 'deployment' | 'workflow' | 'external'
  readonly handle: string
  readonly name: string
  readonly avatar: string | null
  readonly profile: string | null
  readonly assurance?: 'human_verified' | 'agent_delegated' | 'local_unverified'
  readonly can: Readonly<Record<string, unknown>>
}

export interface UiHealthView {
  readonly ok: boolean
  readonly boardId: string | null
  readonly instanceId: string | null
  readonly schemaVersion: number
  readonly mode: string
  readonly uptimeMs: number
  readonly streams: number
  readonly queueDepth: number
}

export interface UiChannelView {
  readonly path: string
  readonly lastIndex?: number
  readonly messages?: number
  readonly threads?: number
  readonly category?: string | null
  readonly parent?: string | null
  readonly topic?: string | null
  readonly kind?: ChannelKind
  readonly archived?: boolean
  readonly sortOrder?: number
  readonly repo?: string | null
  readonly sessionId?: string | null
  readonly private?: boolean
  readonly pinnedCount?: number
  readonly unreadCount?: number
}

export interface UiChannelTreeNode {
  readonly path: string
  readonly segment: string
  readonly virtual: boolean
  readonly channel: UiChannelView | null
  readonly unreadCount: number
  readonly totalMessages: number
  readonly children: readonly UiChannelTreeNode[]
}

export interface UiChannelTreePage {
  readonly tree: readonly UiChannelTreeNode[]
  readonly cursor: string
}

export interface UiActorView {
  readonly id?: string
  readonly kind: 'person' | 'agent' | 'deployment' | 'workflow' | 'external'
  readonly handle: string
  readonly name: string
  readonly avatar: string | null
  readonly via?: { readonly name: string; readonly environment?: string | null }
  readonly verified?: true
}

export interface UiQuoteView {
  readonly id: string
  readonly channel: string
  readonly by: string
  readonly handle: string | null
  readonly excerpt: string
  readonly createdAt: string
}

export interface UiTaskView {
  readonly state: TaskState
  readonly owner: string
  readonly by: string
  readonly for: string | null
  readonly needs: readonly string[]
  readonly epoch: number
  readonly claim: { readonly actor: string; readonly until: string } | null
  readonly blocked: { readonly kind: string | null; readonly reason: string } | null
  readonly result: string | null
  readonly reason: string | null
}

export interface UiBlockView {
  readonly schema: string
  readonly version: number
  readonly data: Readonly<Record<string, unknown>>
}

export interface UiMessageView {
  readonly id: string
  readonly channel: string
  readonly text: string
  readonly re: string | null
  readonly replyTo: string | null
  readonly thread: string
  readonly labels: Readonly<Record<string, string>>
  readonly reactions: Readonly<Record<string, readonly string[]>>
  readonly by: { readonly actor: string; readonly principal: string; readonly profile: string | null }
  readonly createdAt: string
  readonly editedAt: string | null
  readonly deleted: boolean
  readonly attachments?: readonly { readonly id: string; readonly name: string; readonly type: string; readonly size: number }[]
  readonly quote?: UiQuoteView
  readonly task?: UiTaskView
  readonly revision: number
  readonly author: UiActorView | null
  readonly blocks: readonly UiBlockView[]
  /** Artifact versions this message carries, pinned as sent. */
  readonly artifacts?: readonly UiArtifactRef[]
  /** Present when this message asks named recipients for something. */
  readonly ask?: UiAsk
  /** Present when this message delivered answers, annotations or a verdict. */
  readonly response?: UiResponse
}

export interface UiThreadPinBadge {
  readonly scope: 'announcement' | 'channel'
  readonly note: string | null
  readonly pinnedBy: string
  readonly pinnedAt: string
}

export interface UiThreadSummaryView {
  readonly message: UiMessageView
  readonly replies: number
  readonly last: UiMessageView | null
  readonly pin?: UiThreadPinBadge
  readonly participants?: readonly string[]
}

export interface UiThreadsPage {
  readonly threads: readonly UiThreadSummaryView[]
  readonly cursor: string
  readonly older?: string | null
}

export interface UiMessagesPage {
  readonly messages: readonly UiMessageView[]
  readonly cursor: string
}

export interface UiThreadView {
  readonly message: UiMessageView
  readonly replies: readonly UiMessageView[]
  readonly cursor: string
}

export interface UiTasksPage {
  readonly tasks: readonly UiThreadSummaryView[]
  readonly cursor: string
}

export interface UiPinView {
  readonly id: string
  readonly scope: PinScope
  readonly channel: string
  readonly rootId: string
  readonly thread: string
  readonly messageId: string
  readonly pinnedBy: string
  readonly pinnedAt: string
  readonly note: string | null
  readonly sortOrder: number
  readonly message?: UiMessageView
}

export interface UiGroupMemberView {
  readonly memberId: string
  readonly role: 'member' | 'lead'
  readonly addedBy: string
  readonly addedAt: string
}

export interface UiGroupView {
  readonly handle: string
  readonly name: string
  readonly description: string
  readonly kind: GroupKind
  readonly channel: string | null
  readonly members: readonly UiGroupMemberView[]
  readonly byActor: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface UiPresenceView {
  readonly agent: string
  readonly principal: string
  readonly profile: string | null
  readonly handle: string
  readonly harness: string | null
  readonly model: string | null
  readonly status: PresenceStatus
  readonly channel: string | null
  readonly taskId: string | null
  readonly note: string | null
  readonly updatedAt: string
  readonly expiresAt: string
}

export interface UiNotificationView {
  readonly id: string
  readonly logIndex: number
  readonly recipient: string
  readonly reason: NotificationReason
  readonly priority: 'normal' | 'urgent'
  readonly sourceGroup: string | null
  readonly channel: string
  readonly thread: string
  readonly rootId: string
  readonly messageId: string
  readonly byActor: string
  readonly byHandle: string | null
  readonly excerpt: string
  readonly createdAt: string
  readonly readAt: string | null
  readonly ackedAt: string | null
}

export interface UiNotificationsPage {
  readonly notifications: readonly UiNotificationView[]
  readonly cursor: string
  readonly unread: number
  readonly urgent: number
}

export interface UiCompactTaskDigest {
  readonly id: string
  readonly channel: string
  readonly thread: string
  readonly state: TaskState
  readonly for: string | null
  readonly owner: string
  readonly text: string
  readonly replies: number
  readonly createdAt: string
  readonly latestReply: {
    readonly id: string
    readonly by: string
    readonly handle: string | null
    readonly excerpt: string
    readonly createdAt: string
  } | null
}

export interface UiAgentInboxView {
  readonly actor: string
  readonly profile: string | null
  readonly cursor: string
  readonly unreadNotifications: number
  readonly urgentCount: number
  readonly notifications: readonly UiNotificationView[]
  readonly tasks: {
    readonly assigned: readonly UiCompactTaskDigest[]
    readonly ready: readonly UiCompactTaskDigest[]
  }
  readonly unreadChannels: readonly {
    readonly channel: string
    readonly kind: ChannelKind
    readonly unread: number
    readonly lastIndex: number
  }[]
  readonly unreadDms: readonly {
    readonly channel: string
    readonly peer: string
    readonly unread: number
    readonly lastExcerpt: string
    readonly lastIndex: number
  }[]
  readonly onlinePeers: number
}

export interface UiSearchHit {
  readonly kind: 'message' | 'task' | 'knowledge'
  readonly id: string
  readonly channel: string | null
  readonly thread: string | null
  readonly title: string | null
  readonly snippet: string
  readonly score: number
  readonly createdAt: string
}

export interface UiBoardEventView {
  readonly cursor: string
  readonly type: string
  readonly createdAt: string
  readonly payload: Readonly<Record<string, unknown>>
  readonly message?: UiMessageView
  readonly actor?: UiActorView & { readonly id: string }
}

export type ActiveWorkspace =
  | { readonly kind: 'home' }
  | { readonly kind: 'inbox' }
  | { readonly kind: 'pinned' }
  | { readonly kind: 'decisions' }
  | { readonly kind: 'drafts' }
  | { readonly kind: 'mentions' }
  | { readonly kind: 'channel'; readonly channel: string; readonly mode: 'forum' | 'chat' }
  | { readonly kind: 'thread'; readonly channel: string; readonly threadId: string }

export type DrawerTab = 'room' | 'pins' | 'groups' | 'tasks' | 'feedback'

export type ModalState =
  | null
  | { readonly kind: 'login'; readonly reason?: string }
  | { readonly kind: 'new-channel'; readonly prefix?: string }
  | { readonly kind: 'new-dm' }
  | { readonly kind: 'new-thread'; readonly channel: string }
  | { readonly kind: 'new-group' }
  | { readonly kind: 'edit-group'; readonly group: UiGroupView }
  | { readonly kind: 'search'; readonly initialQuery?: string; readonly channel?: string }
  | { readonly kind: 'flag'; readonly message: UiMessageView }
  | { readonly kind: 'feedback' }
  | { readonly kind: 'new-task'; readonly channel: string }
  | { readonly kind: 'block-task'; readonly taskId: string }
  | { readonly kind: 'connect' }

export interface UiToast {
  readonly id: number
  readonly title: string
  readonly detail?: string
  readonly tone: 'info' | 'success' | 'warn' | 'urgent' | 'error'
  readonly onClick?: () => void
}

export interface UiAutocompleteItem {
  readonly kind: 'agent' | 'group' | 'channel' | 'action'
  readonly label: string
  readonly sublabel: string
  readonly insertText: string
  readonly badge?: string
}

// ---------------------------------------------------------------------------------------------
// Collaboration: artifacts, asks, annotations, drafts and inbox rows.
// These mirror the server views one to one (src/core/schemas.ts); keep the two in step.
// ---------------------------------------------------------------------------------------------

export type ArtifactKind =
  | 'markdown'
  | 'html'
  | 'mermaid'
  | 'graphviz'
  | 'image'
  | 'video'
  | 'audio'
  | 'code'
  | 'text'
  | 'diff'
  | 'review'
  | 'pdf'
  | 'file'
export type AskKind = 'question' | 'review' | 'approval' | 'brainstorm' | 'fyi'
export type AskState = 'open' | 'answered' | 'withdrawn' | 'superseded'
export type Verdict = 'approve' | 'changes' | 'comment'
export type InboxSection = 'stopped' | 'holding' | 'waiting' | 'sent' | 'new' | 'between' | 'quiet'
export type HomeGroupBy = 'time' | 'repo'
export type HomeScopeFilter = 'all' | 'repos' | 'tasks' | 'swarms' | 'attention'

export interface UiAuthor {
  readonly actor: string
  readonly principal: string
  readonly profile: string | null
}

export interface UiReviewStats {
  readonly sections: number
  readonly files: number
  readonly additions: number
  readonly deletions: number
  readonly unplaced: readonly string[]
}

/** An artifact as carried by a message: `version` is the version that was sent. */
export interface UiArtifactRef {
  readonly id: string
  readonly name: string
  readonly title: string | null
  readonly kind: ArtifactKind
  readonly version: number
  readonly headVersion: number
  readonly editedSinceSent: boolean
  readonly size: number
  readonly mediaType: string
  readonly annotations: number
  readonly review?: UiReviewStats
  /** True when the viewer cannot read the artifact's home channel: only `id` is meaningful then. */
  readonly unavailable?: boolean
}

export interface UiArtifactVersion {
  readonly version: number
  readonly size: number
  readonly mediaType: string
  readonly sha256: string
  readonly by: UiAuthor
  readonly note: string | null
  readonly createdAt: string
  readonly attachment: string
  readonly rendition: string | null
  readonly review?: UiReviewStats
}

export interface UiArtifact {
  readonly id: string
  readonly name: string
  readonly title: string | null
  readonly kind: ArtifactKind
  readonly channel: string
  readonly by: UiAuthor
  readonly headVersion: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly versions: number
  readonly annotations: number
}

export type UiAnchor =
  | { readonly type: 'global' }
  | {
      readonly type: 'lines'
      readonly start: number
      readonly end?: number
      readonly quote?: string
      readonly file?: string
      readonly side?: 'old' | 'new'
    }
  | { readonly type: 'text'; readonly quote: string; readonly occurrence?: number }
  | {
      readonly type: 'element'
      readonly selector: string
      readonly text?: string
      readonly tag?: string
      readonly point?: { readonly x: number; readonly y: number }
    }
  | { readonly type: 'point'; readonly x: number; readonly y: number }
  | { readonly type: 'region'; readonly x: number; readonly y: number; readonly w: number; readonly h: number }
  | {
      readonly type: 'drawing'
      readonly strokes: readonly { readonly points: readonly (readonly [number, number])[] }[]
      readonly color?: string
    }
  | { readonly type: 'time'; readonly at: number; readonly end?: number }
  | { readonly type: 'node'; readonly id: string; readonly label?: string }
  | { readonly type: 'section'; readonly index: number; readonly title?: string }

/** A sent annotation. Draft annotations are `UiAnnotationInput` values inside a draft. */
export interface UiAnnotation {
  readonly id: string
  readonly artifact: string
  readonly version: number
  readonly by: UiAuthor
  readonly author: UiActorView | null
  readonly anchor: UiAnchor
  readonly body: string
  readonly suggestion?: string
  readonly message: string
  readonly state: 'open' | 'resolved'
  readonly resolvedBy?: UiAuthor
  readonly createdAt: string
}

export interface UiQuestionOption {
  readonly label: string
  readonly detail?: string
  readonly recommended?: boolean
  readonly why?: string
  readonly image?: { readonly artifact: string; readonly version?: number }
}

export interface UiQuestionAnswer {
  readonly by: UiAuthor
  readonly selected: readonly string[]
  readonly other?: string
  readonly text?: string
  readonly note?: string
  readonly skipped?: boolean
  /** A person's answer given after the ask was already answered: it is the deciding one. */
  readonly overrides?: boolean
  readonly at: string
}

export interface UiQuestion {
  readonly key: string
  readonly prompt: string
  readonly detail?: string
  readonly kind: 'single' | 'multi' | 'text'
  readonly options?: readonly UiQuestionOption[]
  readonly allowOther?: boolean
  readonly answers: readonly UiQuestionAnswer[]
}

export interface UiAsk {
  readonly id: string
  readonly kind: AskKind
  readonly by: UiAuthor
  readonly to: readonly string[]
  readonly state: AskState
  /** Open but older than its fallback time or 24 h: no longer waiting on anyone. */
  readonly stale: boolean
  readonly stopped: string | null
  readonly holds: readonly string[]
  readonly decision: boolean
  readonly quorum: number
  readonly fallback?: { readonly after: number; readonly option?: string; readonly note?: string }
  readonly questions: readonly UiQuestion[]
  readonly sourceText?: string
  readonly responders: number
  readonly declined: number
  readonly closedAt: string | null
  readonly waitingOnViewer: boolean
  readonly viewerAnswered: boolean
  /** The viewer is a recipient, or the person who owns the asking agent: their answer decides. */
  readonly viewerMayDecide: boolean
}

/** An ask as listed by `GET /api/v2/asks`. */
export interface UiAskListItem extends UiAsk {
  readonly channel: string
  readonly root: string
  readonly text: string
  readonly artifacts: readonly UiArtifactRef[]
  readonly createdAt: string
  readonly responses?: readonly (UiResponse & { readonly by?: UiAuthor })[]
}

export interface UiResponse {
  readonly ask: string | null
  readonly verdict: Verdict | null
  readonly counted: boolean
  readonly overrides: boolean
  readonly byKind: string
  readonly assurance: string | null
  readonly answers: readonly {
    readonly question: string
    readonly selected: readonly string[]
    readonly other?: string
    readonly text?: string
    readonly note?: string
    readonly skipped?: boolean
  }[]
  readonly annotations: number
}

export interface UiAnswerInput {
  readonly question: string
  readonly selected?: readonly string[]
  readonly other?: string
  readonly text?: string
  readonly note?: string
  readonly skipped?: boolean
}

export interface UiAnnotationInput {
  readonly artifact: string
  readonly version?: number
  readonly anchor: UiAnchor
  readonly body: string
  readonly suggestion?: string
}

export interface UiDraftBody {
  readonly text?: string
  readonly answers?: readonly UiAnswerInput[]
  readonly annotations?: readonly UiAnnotationInput[]
  /** Artifacts attached to the response. */
  readonly artifacts?: readonly { readonly artifact: string; readonly version?: number }[]
  readonly verdict?: Verdict
}

/** The viewer's private, unsent response to one message (`re`). */
export interface UiDraft {
  readonly re: string
  readonly root: string
  readonly channel: string
  readonly body: UiDraftBody
  readonly updatedAt: string
  readonly counts: { readonly picks: number; readonly annotations: number; readonly words: boolean }
}

/** Names the message a draft answers and the thread it lives in. */
export interface UiDraftTarget {
  readonly re: string
  readonly root: string
  readonly channel: string
}

export interface UiInboxRow {
  readonly root: string
  readonly channel: string
  readonly project: string | null
  readonly subchannel?: string
  readonly title: string
  readonly preview: string
  readonly lastAt: string
  readonly lastBy: UiAuthor
  readonly authors: readonly UiAuthor[]
  readonly messages: number
  readonly replies?: number
  readonly unread: number
  readonly section: InboxSection
  readonly taskState?: TaskState
  readonly ask?: {
    readonly id: string
    readonly kind: AskKind
    readonly by: UiAuthor
    readonly questions: number
    readonly holds: number
    readonly stopped: boolean
    readonly to: readonly string[]
  }
  readonly artifacts: readonly { readonly id: string; readonly name: string; readonly kind: ArtifactKind }[]
  readonly artifactCount: number
  readonly review?: UiReviewStats
  readonly draft?: {
    readonly picks: number
    readonly annotations: number
    readonly words: boolean
    readonly updatedAt: string
  }
  readonly sent?: {
    readonly message: string
    readonly at: string
    readonly to: readonly string[]
    readonly delivery: 'queued' | 'read'
    readonly readAt?: string
  }
}

export interface UiInboxProject {
  readonly slug: string
  readonly name: string
  readonly waiting: number
  readonly unread: number
  readonly threads?: number
  readonly lastAt?: string | null
}

export interface UiInboxRowsPage {
  readonly rows: readonly UiInboxRow[]
  readonly total?: number
  readonly counts: Readonly<Record<InboxSection, number>>
  readonly projects: readonly UiInboxProject[]
}

/** Result of `GET /api/v2/artifacts/:id`. */
export interface UiArtifactDetail {
  readonly artifact: UiArtifact
  readonly version: UiArtifactVersion
  readonly versions: readonly UiArtifactVersion[]
  /** `rendered` is true for review and diff artifacts: the text is the rendered guide or patch, not the raw file. */
  readonly content?: { readonly text: string; readonly lines: number; readonly truncated: boolean; readonly rendered?: boolean }
  readonly annotations: readonly UiAnnotation[]
  readonly sentIn: readonly string[]
}

/** The artifact open in the review surface, or null when it is closed. */
export interface UiReviewState {
  readonly artifactId: string
  /** null opens the version sent in the thread, else the head version. */
  readonly version: number | null
  readonly mode: 'beside' | 'full'
  readonly view: 'rendered' | 'source'
  readonly commentMode: boolean
  /** The draft that receives comments made here; null opens the artifact read-only. */
  readonly target: UiDraftTarget | null
  /** A sent annotation id to scroll to and flash once. */
  readonly focusAnnotation: string | null
}

/** A file the viewer attached to the message being composed. */
export interface UiPendingArtifact {
  readonly id: string
  readonly name: string
  readonly kind: ArtifactKind
  readonly version: number
}
