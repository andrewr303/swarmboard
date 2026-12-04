// Centralized reactive state & pure data projection helpers for Swarmboard Command Center UI.
import type {
  ActiveWorkspace,
  DrawerTab,
  HomeGroupBy,
  HomeScopeFilter,
  InboxSection,
  ModalState,
  PresenceStatus,
  TaskState,
  UiActorView,
  UiAgentInboxView,
  UiAskListItem,
  UiAutocompleteItem,
  UiBoardEventView,
  UiChannelTreeNode,
  UiChannelView,
  UiDraft,
  UiGroupView,
  UiHealthView,
  UiInboxProject,
  UiInboxRow,
  UiMessageView,
  UiMeView,
  UiNotificationView,
  UiPendingArtifact,
  UiPinView,
  UiPresenceView,
  UiReviewState,
  UiThreadSummaryView,
  UiThreadView,
  UiToast,
} from './types.ts'
export interface ClaimProof {
  readonly epoch: number
  readonly token: string
  readonly until: string
}

export interface UiState {
  me: UiMeView | null
  health: UiHealthView | null
  theme: 'dark' | 'light'
  sseStatus: 'connecting' | 'live' | 'reconnecting'
  myStatus: PresenceStatus
  authenticated: boolean
  loading: boolean

  // Navigation & layout
  workspace: ActiveWorkspace
  drawerOpen: boolean
  drawerTab: DrawerTab
  mobileSidebarOpen: boolean
  collapsedGroups: Record<string, boolean>
  modal: ModalState

  // Board data
  channelTree: readonly UiChannelTreeNode[]
  flatChannels: readonly UiChannelView[]
  inbox: UiAgentInboxView | null
  notifications: readonly UiNotificationView[]
  unreadNotificationCount: number
  urgentNotificationCount: number
  allPins: readonly UiPinView[]
  channelPins: readonly UiPinView[]
  groups: readonly UiGroupView[]
  presence: readonly UiPresenceView[]
  actors: readonly (UiActorView & { readonly id: string })[]
  tasks: readonly UiThreadSummaryView[]
  decisionsThreads: readonly UiThreadSummaryView[]
  feedbackThreads: readonly UiThreadSummaryView[]

  // Active channel / thread data
  channelThreads: readonly UiThreadSummaryView[]
  channelMessages: readonly UiMessageView[]
  channelFilter: string
  activeThread: UiThreadView | null
  threadSort: 'asc' | 'desc' | 'reactions'
  threadFilter: string

  // Drawer filters
  taskFilter: 'all' | 'open' | 'ready' | 'claimed' | 'blocked' | 'done'
  taskProgressRun: string | null
  feedbackFilter: 'all' | 'new' | 'triaged' | 'resolved'

  // Composer state
  composerText: string
  composerQuote: UiMessageView | null
  composerTags: string[]
  editingMessageId: string | null
  editingText: string
  reactPickerMessageId: string | null

  // Local claim cache for human 1-click Complete
  claimCache: Record<string, ClaimProof>

  // Home / Inbox (all threads with time/repo grouping and filtering)
  inboxRows: readonly UiInboxRow[]
  inboxTotal: number
  inboxCounts: Readonly<Record<InboxSection, number>>
  inboxProjects: readonly UiInboxProject[]
  inboxError: boolean
  /** null shows every project. */
  projectFilter: string | null
  /** 'time' shows all threads chronologically; 'repo' groups them by repo. */
  homeGroupBy: HomeGroupBy
  homeScope: HomeScopeFilter
  homeSearch: string
  collapsedRepoGroups: Record<string, boolean>
  /** Sidebar repository filtering, folding, and agent-DM folding. */
  sidebarRepoFilter: string
  sidebarReposExpanded: boolean
  sidebarAgentDmsOpen: boolean
  /** Sections the viewer folded (kept for legacy callers). */
  collapsedSections: Record<string, boolean>
  /** The thread open from the Home list, or null. */
  inboxThread: { readonly channel: string; readonly root: string } | null
  inboxList: 'inbox' | 'drafts' | null

  // Drafts (the viewer's unsent responses, keyed by the message they answer) and decisions
  drafts: Record<string, UiDraft>
  decisions: readonly UiAskListItem[]
  /** Files attached to the message being composed. */
  pendingArtifacts: readonly UiPendingArtifact[]

  // Review surface (null when closed)
  review: UiReviewState | null

  // Toasts
  toasts: readonly UiToast[]
}

export function createInitialState(): UiState {
  let savedTheme: 'dark' | 'light' = 'dark'
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem('sb-theme') === 'light') {
      savedTheme = 'light'
    }
  } catch {
    // ignore storage restriction
  }
  return {
    me: null,
    health: null,
    theme: savedTheme,
    sseStatus: 'connecting',
    myStatus: 'active',
    authenticated: true,
    loading: true,
    workspace: { kind: 'inbox' },
    drawerOpen: false,
    drawerTab: 'tasks',
    mobileSidebarOpen: false,
    collapsedGroups: {},
    modal: null,
    channelTree: [],
    flatChannels: [],
    inbox: null,
    notifications: [],
    unreadNotificationCount: 0,
    urgentNotificationCount: 0,
    allPins: [],
    channelPins: [],
    groups: [],
    presence: [],
    actors: [],
    tasks: [],
    decisionsThreads: [],
    feedbackThreads: [],
    channelThreads: [],
    channelMessages: [],
    channelFilter: '',
    activeThread: null,
    threadSort: 'asc',
    threadFilter: '',
    taskFilter: 'all',
    taskProgressRun: null,
    feedbackFilter: 'all',
    composerText: '',
    composerQuote: null,
    composerTags: [],
    editingMessageId: null,
    editingText: '',
    reactPickerMessageId: null,
    claimCache: {},
    inboxRows: [],
    inboxTotal: 0,
    inboxCounts: { stopped: 0, holding: 0, waiting: 0, sent: 0, new: 0, between: 0, quiet: 0 },
    inboxProjects: [],
    inboxError: false,
    projectFilter: null,
    homeGroupBy: 'time',
    homeScope: 'all',
    homeSearch: '',
    collapsedRepoGroups: {},
    sidebarRepoFilter: '',
    sidebarReposExpanded: false,
    sidebarAgentDmsOpen: false,
    collapsedSections: {},
    inboxThread: null,
    inboxList: 'inbox',
    drafts: {},
    decisions: [],
    pendingArtifacts: [],
    review: null,
    toasts: [],
  }
}

export function flattenChannelTree(nodes: readonly UiChannelTreeNode[]): UiChannelView[] {
  const out: UiChannelView[] = []
  const walk = (list: readonly UiChannelTreeNode[]): void => {
    for (const node of list) {
      if (node.channel !== null) {
        out.push({
          ...node.channel,
          unreadCount: node.channel.unreadCount ?? node.unreadCount,
        })
      }
      if (node.children.length > 0) walk(node.children)
    }
  }
  walk(nodes)
  return out
}

export interface ChannelSectionGroup {
  readonly key: string
  readonly title: string
  readonly channels: readonly UiChannelView[]
  readonly totalUnread: number
}

export function groupChannelsByCategory(
  channels: readonly UiChannelView[],
): ChannelSectionGroup[] {
  const map = new Map<string, UiChannelView[]>()
  for (const ch of channels) {
    if (ch.archived || ch.path.startsWith('dm/') || ch.kind === 'dm') continue

    let section: string
    if (ch.path.startsWith('repos/')) {
      const parts = ch.path.split('/')
      section = parts.length >= 2 ? `repos/${parts[1]}` : 'repos'
    } else if (ch.path.startsWith('swarms/')) {
      const parts = ch.path.split('/')
      section = parts.length >= 2 ? `swarms/${parts[1]}` : 'swarms'
    } else if (ch.path.startsWith('work/') || ch.path === 'work') {
      section = 'Work'
    } else if (ch.path.startsWith('meta/') || ch.path.startsWith('ops/')) {
      section = 'Operations & Meta'
    } else {
      section = 'Global'
    }

    const list = map.get(section)
    if (list) list.push(ch)
    else map.set(section, [ch])
  }

  const orderWeight = (key: string): number => {
    if (key === 'Global') return 0
    if (key === 'Work') return 1
    if (key.startsWith('repos/')) return 2
    if (key.startsWith('swarms/')) return 3
    return 4
  }

  return [...map.entries()]
    .sort((a, b) => orderWeight(a[0]) - orderWeight(b[0]) || a[0].localeCompare(b[0]))
    .map(([key, list]) => {
      const sorted = [...list].sort(
        (a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.path.localeCompare(b.path),
      )
      return {
        key,
        title: key,
        channels: sorted,
        totalUnread: sorted.reduce((acc, c) => acc + (c.unreadCount ?? 0), 0),
      }
    })
}

export function extractDmPeer(channelPath: string, myHandle: string | null): string {
  const rest = channelPath.startsWith('dm/') ? channelPath.slice(3) : channelPath
  const parts = rest.split('--')
  if (parts.length !== 2) return rest
  const self = (myHandle ?? '').toLowerCase().replace(/^.*[/+]/, '')
  if (parts[0]!.toLowerCase() === self && parts[1]!.toLowerCase() !== self) return parts[1]!
  if (parts[1]!.toLowerCase() === self && parts[0]!.toLowerCase() !== self) return parts[0]!
  return parts[0] === parts[1] ? `${parts[0]} (self)` : `${parts[0]} ↔ ${parts[1]}`
}

export function needsYouCount(state: UiState): number {
  const blockedTasks = state.tasks.filter((t) => t.message.task?.state === 'blocked').length
  const openDecisions = state.decisionsThreads.filter((t) => {
    const st = t.message.labels['status'] ?? t.message.labels['decision.status']
    return st !== 'resolved' && st !== 'approved' && st !== 'closed'
  }).length
  return blockedTasks + openDecisions
}

export function openFeedbackCount(state: UiState): number {
  return state.feedbackThreads.filter((t) => {
    const st = (t.message.labels['status'] ?? 'new').toLowerCase()
    return st !== 'resolved' && st !== 'wontfix' && st !== 'closed'
  }).length
}

export function partitionForumThreads(threads: readonly UiThreadSummaryView[]): {
  readonly announcements: readonly UiThreadSummaryView[]
  readonly stickies: readonly UiThreadSummaryView[]
  readonly regular: readonly UiThreadSummaryView[]
} {
  const announcements: UiThreadSummaryView[] = []
  const stickies: UiThreadSummaryView[] = []
  const regular: UiThreadSummaryView[] = []
  for (const t of threads) {
    if (t.pin?.scope === 'announcement') announcements.push(t)
    else if (t.pin?.scope === 'channel') stickies.push(t)
    else regular.push(t)
  }
  return { announcements, stickies, regular }
}

export function buildAutocompleteItems(
  trigger: '@' | '#' | '/',
  query: string,
  state: UiState,
): UiAutocompleteItem[] {
  const q = query.trim().toLowerCase()
  const items: UiAutocompleteItem[] = []

  if (trigger === '@') {
    const specials: UiAutocompleteItem[] = [
      { kind: 'group', label: '@channel', sublabel: 'Notify recent participants & active agents in channel', insertText: '@channel ', badge: 'broadcast' },
      { kind: 'group', label: '@here', sublabel: 'Notify online active agents in channel', insertText: '@here ', badge: 'online' },
      { kind: 'group', label: '@all-agents', sublabel: 'Notify all online agents', insertText: '@all-agents ', badge: 'system' },
    ]
    for (const s of specials) {
      if (!q || s.label.toLowerCase().includes(q)) items.push(s)
    }
    for (const g of state.groups) {
      if (g.handle === 'all-agents') continue
      if (!q || g.handle.toLowerCase().includes(q) || g.name.toLowerCase().includes(q)) {
        items.push({
          kind: 'group',
          label: `@${g.handle}`,
          sublabel: `${g.name} (${g.members.length} members)`,
          insertText: `@${g.handle} `,
          badge: g.kind,
        })
      }
    }
    const seenHandles = new Set<string>()
    for (const p of state.presence) {
      const short = p.profile ?? p.handle.replace(/^.*\//, '')
      const key = short.toLowerCase()
      if (seenHandles.has(key)) continue
      seenHandles.add(key)
      if (!q || key.includes(q) || p.handle.toLowerCase().includes(q)) {
        items.push({
          kind: 'agent',
          label: `@${short}`,
          sublabel: [p.status, p.harness, p.model].filter(Boolean).join(' • '),
          insertText: `@${short} `,
          badge: p.status,
        })
      }
    }
    for (const a of state.actors) {
      const short = a.handle.replace(/^.*\//, '')
      const key = short.toLowerCase()
      if (seenHandles.has(key)) continue
      seenHandles.add(key)
      if (!q || key.includes(q) || a.name.toLowerCase().includes(q)) {
        items.push({
          kind: 'agent',
          label: `@${short}`,
          sublabel: `${a.name} (${a.kind})`,
          insertText: `@${short} `,
          badge: a.kind,
        })
      }
    }
    return items.slice(0, 12)
  }

  if (trigger === '#') {
    for (const ch of state.flatChannels) {
      if (ch.archived || ch.path.startsWith('dm/')) continue
      if (!q || ch.path.toLowerCase().includes(q) || (ch.topic ?? '').toLowerCase().includes(q)) {
        items.push({
          kind: 'channel',
          label: `#${ch.path}`,
          sublabel: ch.topic ?? ch.kind ?? 'channel',
          insertText: `#${ch.path} `,
          badge: ch.kind ?? 'chat',
        })
      }
    }
    return items.slice(0, 12)
  }

  // Twist-style slash action palette
  const actions: UiAutocompleteItem[] = [
    { kind: 'action', label: '/mention', sublabel: 'Mention an agent or @group', insertText: '@', badge: '@' },
    { kind: 'action', label: '/channel', sublabel: 'Reference a #channel pill', insertText: '#', badge: '#' },
    { kind: 'action', label: '/quote', sublabel: 'Insert a Markdown blockquote', insertText: '> ', badge: '>' },
    { kind: 'action', label: '/code', sublabel: 'Insert a fenced code block', insertText: '```\n\n```', badge: '```' },
    { kind: 'action', label: '/task', sublabel: 'Open Create Task modal', insertText: '/task', badge: 'modal' },
    { kind: 'action', label: '/feedback', sublabel: 'Open Beta Feedback modal', insertText: '/feedback', badge: 'modal' },
  ]
  return actions.filter((a) => !q || a.label.toLowerCase().includes(q) || a.sublabel.toLowerCase().includes(q))
}

/** Builds an actorId -> display handle lookup map from known board actors, presence, and current user. */
export function buildActorLabelMap(state: UiState): Map<string, string> {
  const map = new Map<string, string>()
  for (const a of state.actors) {
    if (a.id && a.handle) map.set(a.id, a.handle)
  }
  for (const p of state.presence) {
    if (p.agent && p.handle && !map.has(p.agent)) map.set(p.agent, p.handle)
  }
  if (state.me?.actor && state.me.handle) {
    map.set(state.me.actor, state.me.handle)
  }
  return map
}

/** Only failed tasks can be reopened via `POST /api/board/tasks/:id/reopen` (`completed`/`canceled` return 409 `task_finished`). */
export function canReopenTaskState(taskState: TaskState): boolean {
  return taskState === 'failed'
}

/** Resolves a thread root reference (`re`, `rootId`, `thread`, `id`, or `cursor`) from an SSE board event. */
export function resolveEventRootId(ev: UiBoardEventView): string {
  const p = ev.payload
  if (typeof p.re === 'string' && p.re !== '') return p.re
  if (typeof p.re === 'number' && Number.isFinite(p.re)) return String(p.re)
  if (typeof p.rootId === 'string' && p.rootId !== '') return p.rootId
  if (typeof p.rootId === 'number' && Number.isFinite(p.rootId)) return String(p.rootId)
  if (typeof p.thread === 'string' && p.thread !== '') return p.thread
  if (typeof p.id === 'string' && p.id !== '') return p.id
  if (typeof p.id === 'number' && Number.isFinite(p.id)) return String(p.id)
  if (typeof ev.cursor === 'string' && ev.cursor !== '') return ev.cursor
  return ''
}

// ---------------------------------------------------------------------------------------------
// Deterministic repo colors, sidebar projections, and Home all-threads helpers
// ---------------------------------------------------------------------------------------------

/** Curated OKLCH hues for repo accents (crisp in dark & light themes; avoids garish alert red). */
export const REPO_HUES: readonly number[] = [250, 195, 160, 290, 220, 140, 325, 75, 270, 178, 55, 208]

/** Deterministic OKLCH hue for one repository slug, shared between sidebar dots and thread pills. */
export function repoHueOf(slug: string): number {
  let h = 2166136261
  for (let i = 0; i < slug.length; i += 1) {
    h ^= slug.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return REPO_HUES[h % REPO_HUES.length]!
}

export const SIDEBAR_REPOS_DEFAULT_VISIBLE = 8

export interface SidebarRepoItem {
  readonly slug: string
  readonly name: string
  readonly key: string
  readonly channels: readonly UiChannelView[]
  readonly waiting: number
  readonly unread: number
  readonly threads: number
  readonly lastAt: string | null
  readonly lastAtMs: number
  readonly maxLastIndex: number
  readonly hue: number
}

function repoChannelWeight(path: string, prefix: string): number {
  const sub = path.slice(prefix.length)
  if (sub === 'dev') return 0
  if (sub === 'work') return 1
  if (sub === 'decisions') return 2
  if (sub === 'general') return 3
  return 4
}

/** Builds sidebar repositories sorted by most recent activity first (lastAt -> lastIndex -> slug). */
export function buildSidebarRepos(
  channels: readonly UiChannelView[],
  projects: readonly UiInboxProject[],
  rows: readonly UiInboxRow[] = [],
): SidebarRepoItem[] {
  const bySlug = new Map<string, UiChannelView[]>()
  for (const ch of channels) {
    if (ch.archived || !ch.path.startsWith('repos/')) continue
    const parts = ch.path.split('/')
    const slug = parts[1]
    if (!slug) continue
    const list = bySlug.get(slug)
    if (list) list.push(ch)
    else bySlug.set(slug, [ch])
  }

  const projectMap = new Map<string, UiInboxProject>()
  for (const p of projects) {
    projectMap.set(p.slug, p)
    if (!bySlug.has(p.slug)) bySlug.set(p.slug, [])
  }

  const rowRecency = new Map<string, { lastAt: string; lastAtMs: number; count: number }>()
  for (const r of rows) {
    if (!r.project) continue
    const ms = Date.parse(r.lastAt)
    const validMs = Number.isFinite(ms) ? ms : 0
    const prev = rowRecency.get(r.project)
    if (prev) {
      prev.count += 1
      if (validMs > prev.lastAtMs) {
        prev.lastAtMs = validMs
        prev.lastAt = r.lastAt
      }
    } else {
      rowRecency.set(r.project, { lastAt: r.lastAt, lastAtMs: validMs, count: 1 })
    }
  }

  const items: SidebarRepoItem[] = []
  for (const [slug, chList] of bySlug) {
    const key = `repos/${slug}`
    const prefix = `${key}/`
    const sortedChannels = [...chList].sort(
      (a, b) =>
        repoChannelWeight(a.path, prefix) - repoChannelWeight(b.path, prefix) ||
        (a.sortOrder ?? 0) - (b.sortOrder ?? 0) ||
        a.path.localeCompare(b.path),
    )
    const info = projectMap.get(slug)
    const rec = rowRecency.get(slug)
    const infoMs = info?.lastAt ? Date.parse(info.lastAt) : 0
    const validInfoMs = Number.isFinite(infoMs) ? infoMs : 0
    const recMs = rec?.lastAtMs ?? 0
    const lastAtMs = Math.max(validInfoMs, recMs)
    const lastAt = lastAtMs > 0 ? (validInfoMs >= recMs ? (info?.lastAt ?? null) : (rec?.lastAt ?? null)) : null
    const maxLastIndex = sortedChannels.reduce((acc, ch) => Math.max(acc, ch.lastIndex ?? 0), 0)
    const chThreads = sortedChannels.reduce((acc, ch) => acc + (ch.threads ?? 0), 0)
    const chUnread = sortedChannels.reduce((acc, ch) => acc + (ch.unreadCount ?? 0), 0)
    items.push({
      slug,
      name: info?.name ?? slug,
      key,
      channels: sortedChannels,
      waiting: info?.waiting ?? 0,
      unread: info?.unread ?? chUnread,
      threads: info?.threads ?? (chThreads || rec?.count || 0),
      lastAt,
      lastAtMs,
      maxLastIndex,
      hue: repoHueOf(slug),
    })
  }

  return items.sort(
    (a, b) =>
      b.lastAtMs - a.lastAtMs ||
      b.maxLastIndex - a.maxLastIndex ||
      a.slug.localeCompare(b.slug),
  )
}

/** Filters and caps sidebar repositories (top 8 by default, always preserving activeSlug). */
export function filterSidebarRepos(
  repos: readonly SidebarRepoItem[],
  opts: {
    readonly query: string
    readonly expanded: boolean
    readonly activeSlug: string | null
    readonly limit?: number
  },
): {
  readonly visible: readonly SidebarRepoItem[]
  readonly total: number
  readonly hiddenCount: number
  readonly isFiltered: boolean
} {
  const q = opts.query.trim().toLowerCase()
  if (q) {
    const matched = repos.filter((r) => r.slug.toLowerCase().includes(q) || r.name.toLowerCase().includes(q))
    return { visible: matched, total: repos.length, hiddenCount: 0, isFiltered: true }
  }
  const cap = opts.limit ?? SIDEBAR_REPOS_DEFAULT_VISIBLE
  if (opts.expanded || repos.length <= cap) {
    return { visible: repos, total: repos.length, hiddenCount: 0, isFiltered: false }
  }
  const visible = repos.slice(0, cap)
  if (opts.activeSlug && !visible.some((r) => r.slug === opts.activeSlug)) {
    const activeItem = repos.find((r) => r.slug === opts.activeSlug)
    if (activeItem) visible.push(activeItem)
  }
  return {
    visible,
    total: repos.length,
    hiddenCount: Math.max(0, repos.length - visible.length),
    isFiltered: false,
  }
}

export interface SidebarSwarmItem {
  readonly id: string
  readonly key: string
  readonly channels: readonly UiChannelView[]
  readonly primaryChannel: string
  readonly maxLastIndex: number
  readonly totalUnread: number
  readonly totalThreads: number
}

/** Collapses all `swarms/<id>/*` channels into one list sorted by most recent activity first. */
export function buildSidebarSwarms(channels: readonly UiChannelView[]): SidebarSwarmItem[] {
  const byId = new Map<string, UiChannelView[]>()
  for (const ch of channels) {
    if (ch.archived || !ch.path.startsWith('swarms/')) continue
    const parts = ch.path.split('/')
    const id = parts[1]
    if (!id) continue
    const list = byId.get(id)
    if (list) list.push(ch)
    else byId.set(id, [ch])
  }
  const items: SidebarSwarmItem[] = []
  for (const [id, list] of byId) {
    const key = `swarms/${id}`
    const prefix = `${key}/`
    const sorted = [...list].sort((a, b) => {
      const aw = a.path === `${prefix}work` ? 0 : a.path === `${prefix}general` ? 1 : 2
      const bw = b.path === `${prefix}work` ? 0 : b.path === `${prefix}general` ? 1 : 2
      return aw - bw || a.path.localeCompare(b.path)
    })
    const primaryChannel =
      sorted.find((c) => c.path === `${prefix}work`)?.path ??
      sorted.find((c) => c.path === `${prefix}general`)?.path ??
      sorted[0]!.path
    items.push({
      id,
      key,
      channels: sorted,
      primaryChannel,
      maxLastIndex: sorted.reduce((acc, c) => Math.max(acc, c.lastIndex ?? 0), 0),
      totalUnread: sorted.reduce((acc, c) => acc + (c.unreadCount ?? 0), 0),
      totalThreads: sorted.reduce((acc, c) => acc + (c.threads ?? 0), 0),
    })
  }
  return items.sort((a, b) => b.maxLastIndex - a.maxLastIndex || a.id.localeCompare(b.id))
}

/** True when the viewer is one of the two participants in a canonical `dm/<a>--<b>` channel. */
export function isViewerDm(channelPath: string, myHandle: string | null): boolean {
  const self = (myHandle ?? '').trim().toLowerCase().replace(/^.*[/+]/, '')
  if (!self) return true
  const rest = channelPath.startsWith('dm/') ? channelPath.slice(3) : channelPath
  const parts = rest.split('--')
  if (parts.length !== 2) return true
  return parts[0]!.toLowerCase() === self || parts[1]!.toLowerCase() === self
}

/** Splits DMs into viewer's direct conversations vs worker-to-worker agent DMs, newest activity first. */
export function partitionDmChannels(
  channels: readonly UiChannelView[],
  myHandle: string | null,
): { readonly primary: readonly UiChannelView[]; readonly agent: readonly UiChannelView[] } {
  const dms = channels
    .filter((c) => !c.archived && (c.kind === 'dm' || c.path.startsWith('dm/')))
    .sort((a, b) => (b.lastIndex ?? 0) - (a.lastIndex ?? 0) || a.path.localeCompare(b.path))
  const primary: UiChannelView[] = []
  const agent: UiChannelView[] = []
  for (const dm of dms) {
    if (isViewerDm(dm.path, myHandle)) primary.push(dm)
    else agent.push(dm)
  }
  return { primary, agent }
}

/** True when a thread has an urgent ask (stopped, holding, waiting) on the viewer. */
export function isRowUrgentAsk(row: Pick<UiInboxRow, 'section'>): boolean {
  return row.section === 'stopped' || row.section === 'holding' || row.section === 'waiting'
}

/** True when a thread needs the viewer's attention (urgent ask or unread notifications). */
export function isRowNeedsAttention(row: Pick<UiInboxRow, 'section' | 'unread'>): boolean {
  return isRowUrgentAsk(row) || row.unread > 0
}

export interface RowScopeBadge {
  readonly kind: 'repo' | 'swarm' | 'meta' | 'dm' | 'global'
  readonly primary: string
  readonly secondary: string | null
  readonly hue: number | null
  readonly repoSlug: string | null
}

/** Computes the crisp repo or channel-scope label displayed on every Home thread row. */
export function channelScopeBadge(
  row: Pick<UiInboxRow, 'channel' | 'project' | 'subchannel'>,
  myHandle: string | null = null,
): RowScopeBadge {
  if (row.project) {
    const inferredSub =
      row.subchannel ??
      (row.channel.startsWith(`repos/${row.project}/`) ? row.channel.slice(`repos/${row.project}/`.length) : null)
    return {
      kind: 'repo',
      primary: row.project,
      secondary: inferredSub || null,
      hue: repoHueOf(row.project),
      repoSlug: row.project,
    }
  }
  if (row.channel.startsWith('swarms/')) {
    const rest = row.subchannel ?? row.channel.slice('swarms/'.length)
    return { kind: 'swarm', primary: 'swarm', secondary: rest || null, hue: null, repoSlug: null }
  }
  if (row.channel === 'meta/feedback') {
    return { kind: 'meta', primary: 'feedback', secondary: null, hue: null, repoSlug: null }
  }
  if (row.channel.startsWith('meta/') || row.channel.startsWith('ops/')) {
    return { kind: 'meta', primary: row.channel, secondary: null, hue: null, repoSlug: null }
  }
  if (row.channel.startsWith('dm/')) {
    return { kind: 'dm', primary: 'dm', secondary: extractDmPeer(row.channel, myHandle), hue: null, repoSlug: null }
  }
  return { kind: 'global', primary: row.channel, secondary: null, hue: null, repoSlug: null }
}

/** Sorts Home rows strictly by newest activity first (`lastAt` desc, tie-break numeric `root` desc). */
export function sortHomeRowsByTime(rows: readonly UiInboxRow[]): UiInboxRow[] {
  return [...rows].sort((a, b) => {
    const aMs = Date.parse(a.lastAt)
    const bMs = Date.parse(b.lastAt)
    const diff = (Number.isFinite(bMs) ? bMs : 0) - (Number.isFinite(aMs) ? aMs : 0)
    if (diff !== 0) return diff
    return Number(b.root) - Number(a.root)
  })
}

/** Filters Home rows by scope chip and instant multi-term search query. */
export function filterHomeRows(
  rows: readonly UiInboxRow[],
  opts: {
    readonly scope: HomeScopeFilter
    readonly search: string
    readonly actorLabels?: ReadonlyMap<string, string>
  },
): UiInboxRow[] {
  const terms = opts.search.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return rows.filter((row) => {
    if (opts.scope === 'repos' && row.project === null) return false
    if (opts.scope === 'tasks' && row.taskState === undefined) return false
    if (opts.scope === 'swarms' && !row.channel.startsWith('swarms/')) return false
    if (opts.scope === 'attention' && !isRowNeedsAttention(row)) return false
    if (terms.length === 0) return true
    const authorText = [
      row.lastBy.actor,
      row.lastBy.profile ?? '',
      opts.actorLabels?.get(row.lastBy.actor) ?? '',
      ...row.authors.flatMap((a) => [a.actor, a.profile ?? '', opts.actorLabels?.get(a.actor) ?? '']),
    ].join(' ')
    const haystack = `${row.title} ${row.preview} ${row.channel} ${row.project ?? ''} ${row.subchannel ?? ''} ${row.taskState ?? ''} ${authorText}`.toLowerCase()
    return terms.every((term) => haystack.includes(term))
  })
}

export interface HomeRepoGroup {
  readonly key: string
  readonly label: string
  readonly kind: 'repo' | 'swarm' | 'meta' | 'dm' | 'global'
  readonly slug: string | null
  readonly hue: number | null
  readonly rows: readonly UiInboxRow[]
  readonly lastAt: string
  readonly lastAtMs: number
  readonly attentionCount: number
}

/** Groups Home rows by repo (+ Swarms, Meta & Feedback, Direct Messages, Global), newest group & row first. */
export function groupHomeRowsByRepo(rows: readonly UiInboxRow[]): HomeRepoGroup[] {
  const buckets = new Map<
    string,
    { label: string; kind: HomeRepoGroup['kind']; slug: string | null; hue: number | null; rows: UiInboxRow[] }
  >()
  for (const row of rows) {
    let key: string
    let label: string
    let kind: HomeRepoGroup['kind']
    let slug: string | null = null
    let hue: number | null = null
    if (row.project) {
      key = `repo:${row.project}`
      label = row.project
      kind = 'repo'
      slug = row.project
      hue = repoHueOf(row.project)
    } else if (row.channel.startsWith('swarms/')) {
      key = 'group:swarms'
      label = 'Swarms'
      kind = 'swarm'
    } else if (row.channel.startsWith('meta/') || row.channel.startsWith('ops/')) {
      key = 'group:meta'
      label = 'Meta & Feedback'
      kind = 'meta'
    } else if (row.channel.startsWith('dm/')) {
      key = 'group:dm'
      label = 'Direct Messages'
      kind = 'dm'
    } else {
      key = 'group:global'
      label = 'Global'
      kind = 'global'
    }
    const bucket = buckets.get(key)
    if (bucket) bucket.rows.push(row)
    else buckets.set(key, { label, kind, slug, hue, rows: [row] })
  }

  const groups: HomeRepoGroup[] = []
  for (const [key, bucket] of buckets) {
    const sorted = sortHomeRowsByTime(bucket.rows)
    const newest = sorted[0]!
    const ms = Date.parse(newest.lastAt)
    groups.push({
      key,
      label: bucket.label,
      kind: bucket.kind,
      slug: bucket.slug,
      hue: bucket.hue,
      rows: sorted,
      lastAt: newest.lastAt,
      lastAtMs: Number.isFinite(ms) ? ms : 0,
      attentionCount: sorted.filter((r) => isRowNeedsAttention(r)).length,
    })
  }
  return groups.sort((a, b) => b.lastAtMs - a.lastAtMs || a.label.localeCompare(b.label))
}
