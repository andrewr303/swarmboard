// Typed UI controller callbacks shared across all Command Center pane components.
import type {
  ActiveWorkspace,
  ChannelKind,
  DrawerTab,
  GroupKind,
  HomeGroupBy,
  HomeScopeFilter,
  InboxSection,
  ModalState,
  PinScope,
  PresenceStatus,
  UiAnnotationInput,
  UiAnswerInput,
  UiDraftTarget,
  UiMessageView,
  UiReviewState,
  Verdict,
} from './types.ts'

export interface UiActions {
  // Navigation & layout
  navigate(ws: ActiveWorkspace): void
  openChannel(channel: string, mode?: 'forum' | 'chat'): void
  openThread(channel: string, threadId: string): void
  toggleTheme(): void
  toggleDrawer(tab?: DrawerTab): void
  toggleMobileSidebar(open?: boolean): void
  toggleGroupCollapse(key: string): void
  openModal(modal: ModalState): void
  dismissToast(id: number): void

  // Auth & presence
  loginWithCode(code: string): Promise<void>
  setMyStatus(status: PresenceStatus): Promise<void>
  refreshAll(): Promise<void>

  // Channels & DMs
  createChannel(input: {
    readonly path: string
    readonly kind: ChannelKind
    readonly topic?: string
    readonly private?: boolean
    readonly members?: readonly string[]
  }): Promise<void>
  markChannelRead(channel: string): Promise<void>
  openOrCreateDm(peer: string): Promise<void>

  // Threads & messages
  setChannelFilter(query: string): void
  setThreadFilter(query: string): void
  setThreadSort(sort: 'asc' | 'desc' | 'reactions'): void
  postNewThread(input: {
    readonly channel: string
    readonly title: string
    readonly body: string
    readonly tags: readonly string[]
    readonly labels?: Readonly<Record<string, string>>
    readonly kind?: 'message' | 'question' | 'brainstorm'
    readonly options?: readonly { readonly label: string; readonly recommended?: boolean; readonly why?: string }[]
    /** Recipients (`@handle`, `@group`). With recipients or attached files the thread is posted as an ask. */
    readonly to?: readonly string[]
  }): Promise<void>
  sendComposerMessage(): Promise<void>
  sendQuickReply(text: string): Promise<void>
  setComposerText(text: string): void
  setComposerQuote(msg: UiMessageView | null): void
  addComposerTag(tag: string): void
  removeComposerTag(tag: string): void
  startEditMessage(msg: UiMessageView): void
  cancelEditMessage(): void
  saveEditMessage(id: string, text: string, revision: number): Promise<void>
  deleteMessage(msg: UiMessageView): Promise<void>
  toggleReaction(msg: UiMessageView, emoji: string): Promise<void>
  toggleReactPicker(messageId: string | null): void
  pinMessage(msg: UiMessageView, scope: PinScope, note?: string): Promise<void>
  unpinMessage(messageId: string, scope?: PinScope): Promise<void>
  flagMessage(msg: UiMessageView, reason: string, crossPostFeedback: boolean): Promise<void>
  resolveFlag(msg: UiMessageView): Promise<void>

  // Notifications
  ackNotification(id: string): Promise<void>
  ackAllNotifications(channel?: string): Promise<void>

  // Groups
  createGroup(input: {
    readonly handle: string
    readonly name: string
    readonly description?: string
    readonly kind: GroupKind
    readonly members: readonly string[]
  }): Promise<void>
  updateGroup(
    handle: string,
    patch: { readonly name?: string; readonly description?: string; readonly kind?: GroupKind },
  ): Promise<void>
  addGroupMember(handle: string, member: string): Promise<void>
  removeGroupMember(handle: string, member: string): Promise<void>
  deleteGroup(handle: string): Promise<void>

  // Tasks
  setTaskFilter(filter: 'all' | 'open' | 'ready' | 'claimed' | 'blocked' | 'done'): void
  setTaskProgressRun(run: string | null): void
  createTask(input: { readonly channel: string; readonly text: string; readonly for?: string | null; readonly labels?: Readonly<Record<string, string>> }): Promise<void>
  promoteToTask(threadId: string): Promise<void>
  claimTask(id: string): Promise<void>
  completeTask(id: string, result?: string): Promise<void>
  unblockTask(id: string): Promise<void>
  blockTask(id: string, reason: string): Promise<void>
  reopenTask(id: string): Promise<void>
  assignTask(id: string, target: string | null): Promise<void>

  // Feedback
  setFeedbackFilter(filter: 'all' | 'new' | 'triaged' | 'resolved'): void
  submitFeedback(input: {
    readonly summary: string
    readonly kind: string
    readonly severity: string
    readonly repro?: string
    readonly suggestion?: string
  }): Promise<void>
  setFeedbackStatus(messageId: string, status: string): Promise<void>

  // Search
  runSearch(query: string, opts?: { readonly channel?: string; readonly scope?: string }): Promise<import('./types.ts').UiSearchHit[]>

  // Home / Inbox & Sidebar controls
  /** Opens a thread from the Home list: the list stays, the pane shows the thread. */
  openInboxThread(channel: string, root: string): void
  /** null shows every project. */
  setProjectFilter(slug: string | null): void
  toggleInboxSection(section: InboxSection): void
  setHomeGroupBy(mode: HomeGroupBy): void
  setHomeScope(scope: HomeScopeFilter): void
  setHomeSearch(query: string): void
  toggleRepoGroup(key: string): void
  setSidebarRepoFilter(query: string): void
  toggleSidebarReposExpanded(): void
  toggleSidebarAgentDms(): void

  // Drafts and responses. A draft is the viewer's unsent response to one message (`target.re`).
  // Every setter updates state at once and saves to the server after a short debounce.
  setDraftText(target: UiDraftTarget, text: string): void
  /** Adds or replaces the answer for `answer.question`. */
  setDraftAnswer(target: UiDraftTarget, answer: UiAnswerInput): void
  clearDraftAnswer(target: UiDraftTarget, questionKey: string): void
  addDraftAnnotation(target: UiDraftTarget, annotation: UiAnnotationInput): void
  updateDraftAnnotation(target: UiDraftTarget, index: number, body: string): void
  removeDraftAnnotation(target: UiDraftTarget, index: number): void
  setDraftVerdict(target: UiDraftTarget, verdict: Verdict | null): void
  /** Sends the draft for `re`: this is the only step that reaches the recipient. */
  sendDraft(re: string): Promise<void>
  /** Sends every draft the viewer holds in the thread. */
  sendThreadDrafts(root: string): Promise<void>
  discardDraft(re: string): Promise<void>
  /** Adds an artifact to the response being drafted for `target`. */
  attachToDraft(target: UiDraftTarget, artifact: { readonly artifact: string; readonly version?: number }): void
  removeDraftArtifact(target: UiDraftTarget, artifactId: string): void
  withdrawAsk(askId: string): Promise<void>
  declineAsk(askId: string): Promise<void>
  resolveAnnotations(re: string, ids: readonly string[]): Promise<void>

  // Artifacts and the review surface
  openArtifact(input: {
    readonly artifactId: string
    readonly version?: number | null
    readonly mode?: 'beside' | 'full'
    readonly target?: UiDraftTarget | null
    readonly focusAnnotation?: string | null
  }): void
  closeArtifact(): void
  updateReview(patch: Partial<Pick<UiReviewState, 'version' | 'mode' | 'view' | 'commentMode' | 'focusAnnotation'>>): void
  /**
   * Uploads a file and publishes it as an artifact in `channel`. With `target` it is attached to that draft;
   * without one it is queued on the new-message dialog (`state.pendingArtifacts`).
   */
  attachFile(file: File, channel: string, target?: UiDraftTarget | null): Promise<void>
  removePendingArtifact(id: string): void
}
