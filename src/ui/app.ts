// Swarmboard Command Center Web UI entry point & controller (HOST-12).
import type { UiActions } from './actions.ts'
import { ApiError, SwarmboardApi, SwarmboardStream } from './api.ts'
import { renderRightDrawer } from './components/drawer.ts'
import { cpBodyHasContent, cpDraftCounts, cpDraftsInThread, cpRenderDraftsView } from './components/composer.ts'
import { renderForumIndex } from './components/forum.ts'
import { renderCollabInbox } from './components/inbox.ts'
import { renderSidebar } from './components/sidebar.ts'
import { renderLiveChatFeed, renderThreadView } from './components/thread.ts'
import { renderTopbar } from './components/topbar.ts'
import {
  renderDecisionsView,
  renderHomeView,
  renderInboxView,
  renderModal,
  renderPinnedView,
  renderToasts,
} from './components/views.ts'
import { clearEl, el, formatCanonicalMentionsText } from './dom.ts'
import { rvMount, rvRefresh, rvSync, rvUnmount } from './review/viewer.ts'
import { formatRoute, parseRoute, type UiRoute } from './router.ts'
import {
  buildActorLabelMap,
  createInitialState,
  flattenChannelTree,
  isViewerDm,
  resolveEventRootId,
  type UiState,
} from './state.ts'
import type {
  ActiveWorkspace,
  ChannelKind,
  DrawerTab,
  GroupKind,
  ModalState,
  PinScope,
  PresenceStatus,
  UiBoardEventView,
  UiDraftBody,
  UiDraftTarget,
  UiMessageView,
  UiNotificationView,
} from './types.ts'

export function mountCommandCenter(root: HTMLElement): () => void {
  const state: UiState = createInitialState()
  let nextToastId = 1
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let presenceTimer: ReturnType<typeof setInterval> | null = null
  let disposed = false
  let refreshSeq = 0
  let draftEpoch = 0
  let lastLocation = ''
  let acknowledgedWorkspace: ActiveWorkspace | null = null
  const draftTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const draftWrites = new Map<string, Promise<void>>()
  const dirtyDrafts = new Set<string>()
  const finishingDrafts = new Set<string>()
  const responseIds = new Map<string, string>()
  let uploading = 0
  let posting = false
  let lastPost: { body: string; id: string } | null = null

  document.documentElement.setAttribute('data-theme', state.theme)

  const pushToast = (
    title: string,
    tone: 'info' | 'success' | 'warn' | 'urgent' | 'error' = 'info',
    detail?: string,
    onClick?: () => void,
  ): void => {
    const id = nextToastId++
    state.toasts = [...state.toasts.slice(-3), { id, title, ...(detail ? { detail } : {}), tone, ...(onClick ? { onClick } : {}) }]
    render()
    setTimeout(() => {
      if (disposed) return
      state.toasts = state.toasts.filter((t) => t.id !== id)
      render()
    }, tone === 'urgent' ? 8000 : 4500)
  }

  const handleErr = (err: unknown, context: string): void => {
    if (err instanceof ApiError) {
      if (err.status === 401) {
        state.authenticated = false
        state.modal = { kind: 'login', reason: err.message }
        render()
        return
      }
      pushToast(`${context}: ${err.message}`, 'error', err.hint)
      return
    }
    pushToast(`${context}: ${err instanceof Error ? err.message : String(err)}`, 'error')
  }

  const api = new SwarmboardApi({
    onUnauthorized: () => {
      state.authenticated = false
      state.modal = { kind: 'login' }
      render()
    },
    onInstanceChanged: () => {
      pushToast('Board instance refreshed — resyncing live state', 'warn')
      void refreshAll()
    },
  })

  const scheduleRefresh = (): void => {
    if (disposed || refreshTimer !== null) return
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      void refreshWorkspaceData()
    }, 180)
  }

  const onBoardEvent = (category: string, ev: UiBoardEventView): void => {
    scheduleRefresh()
    if (category === 'collab' && ev.payload.artifact === state.review?.artifactId) rvRefresh()
    if (ev.type === 'message.posted') {
      const ch = typeof ev.payload.channel === 'string' ? ev.payload.channel : ''
      if (ch === 'decisions' || ch.endsWith('/decisions')) {
        const by = ev.actor?.handle ?? 'agent'
        const rootId = resolveEventRootId(ev)
        pushToast(`New decision request in #${ch}`, 'urgent', `Posted by ${by}`, () => {
          if (rootId) actions.openThread(ch, rootId)
          else actions.openChannel(ch, 'forum')
        })
      }
    }
  }

  const onNotification = (notif: UiNotificationView): void => {
    const exists = state.notifications.some((n) => n.id === notif.id)
    if (!exists) {
      state.notifications = [notif, ...state.notifications].slice(0, 120)
      state.unreadNotificationCount += 1
      if (notif.priority === 'urgent') state.urgentNotificationCount += 1
    }
    if (notif.priority === 'urgent' || notif.reason === 'mention' || notif.reason === 'dm' || notif.reason === 'attention') {
      pushToast(
        notif.priority === 'urgent' ? `Urgent ${notif.reason} in #${notif.channel}` : `${notif.byHandle ?? notif.byActor} (${notif.reason})`,
        notif.priority === 'urgent' ? 'urgent' : 'info',
        formatCanonicalMentionsText(notif.excerpt, buildActorLabelMap(state)),
        () => actions.openThread(notif.channel, notif.rootId),
      )
    }
    scheduleRefresh()
    render()
  }

  const stream = new SwarmboardStream({
    onStatus: (status) => {
      state.sseStatus = status
      render()
    },
    onBoardEvent,
    onNotification,
    onResyncNeeded: () => {
      void refreshAll()
    },
  })

  const loadWorkspaceView = async (): Promise<void> => {
    const ws = state.workspace
    if (ws.kind === 'channel') {
      const [threadsRes, msgsRes, pinsRes] = await Promise.all([
        api.listThreads({ channel: ws.channel, order: 'forum', includeMeta: true, limit: 100 }).catch(() => ({ threads: [], cursor: '0' })),
        ws.mode === 'chat' || ws.channel.startsWith('dm/')
          ? api.listChannelMessages(ws.channel, 100).catch(() => ({ messages: [], cursor: '0' }))
          : Promise.resolve({ messages: [], cursor: '0' }),
        api.listPins({ channel: ws.channel, includeGlobal: true, limit: 50 }).catch(() => []),
      ])
      if (state.workspace !== ws) return
      state.channelThreads = threadsRes.threads
      state.channelMessages = msgsRes.messages
      state.channelPins = pinsRes
    } else if (ws.kind === 'thread') {
      const [tv, pinsRes] = await Promise.all([
        api.getThread(ws.threadId, 500),
        api.listPins({ channel: ws.channel, includeGlobal: true, limit: 50 }).catch(() => []),
      ])
      if (state.workspace !== ws) return
      state.activeThread = tv
      state.channelPins = pinsRes
      if (acknowledgedWorkspace !== ws) {
        acknowledgedWorkspace = ws
        void api.ackThreadNotifications(ws.channel, ws.threadId).then(scheduleRefresh, (err) => {
          if (acknowledgedWorkspace === ws) acknowledgedWorkspace = null
          handleErr(err, 'Mark thread read')
        })
      }
    }
  }

  const refreshWorkspaceData = async (): Promise<void> => {
    if (!state.authenticated || disposed) return
    const seq = ++refreshSeq
    const epoch = draftEpoch
    const project = state.projectFilter
    try {
      const [tree, inbox, notifs, pins, groups, presence, tasks, decisions, feedback, rows, drafts, recorded] = await Promise.all([
        api.channelTree(true).catch(() => ({ tree: [], cursor: '0' })),
        api.agentInbox().catch(() => null),
        api.listNotifications(false, 100).catch(() => ({ notifications: [], cursor: '0', unread: 0, urgent: 0 })),
        api.listPins({ limit: 100 }).catch(() => []),
        api.listGroups().catch(() => []),
        api.listPresence(false).catch(() => []),
        api.listTasks({ state: 'all', limit: 200 }).catch(() => ({ tasks: [], cursor: '0' })),
        api.listThreads({ channel: 'decisions', order: 'forum', limit: 50 }).catch(() => ({ threads: [], cursor: '0' })),
        api.listThreads({ channel: 'meta/feedback', order: 'forum', limit: 100 }).catch(() => ({ threads: [], cursor: '0' })),
        api.inboxRows({ project, limit: 1000 }).catch(() => null),
        api.drafts().catch(() => null),
        api.asks('decisions').catch(() => null),
      ])

      if (seq !== refreshSeq || disposed || !state.authenticated) return
      state.channelTree = tree.tree
      state.flatChannels = flattenChannelTree(tree.tree)
      state.inbox = inbox
      state.notifications = notifs.notifications
      state.unreadNotificationCount = notifs.unread
      state.urgentNotificationCount = notifs.urgent
      state.allPins = pins
      state.groups = groups
      state.presence = presence
      state.tasks = tasks.tasks
      state.decisionsThreads = decisions.threads
      state.feedbackThreads = feedback.threads
      if (state.projectFilter === project) {
        state.inboxError = rows === null
        if (rows) {
          state.inboxRows = rows.rows
          state.inboxTotal = rows.total ?? rows.rows.length
          if (project === null) {
            state.inboxCounts = rows.counts
            state.inboxProjects = rows.projects
          }
        }
      }
      if (recorded) state.decisions = recorded.asks
      if (drafts && epoch === draftEpoch) {
        const next = Object.fromEntries(drafts.drafts.map((draft) => [draft.re, draft]))
        for (const re of dirtyDrafts) {
          if (state.drafts[re]) next[re] = state.drafts[re]
          else delete next[re]
        }
        state.drafts = next
      }

      await loadWorkspaceView()
    } catch (err) {
      handleErr(err, 'Sync failed')
    } finally {
      if (seq === refreshSeq) {
        state.loading = false
        render()
      }
    }
  }

  const refreshAll = async (): Promise<void> => {
    try {
      const [health, me, actors] = await Promise.all([
        api.health().catch(() => null),
        api.me(),
        api.listActors().catch(() => []),
      ])
      state.health = health
      state.me = me
      state.actors = actors
      state.authenticated = true
      if (state.modal?.kind === 'login') state.modal = null
      await refreshWorkspaceData()
      void heartbeatPresence()
      stream.connect()
    } catch (err) {
      state.loading = false
      handleErr(err, 'Connect failed')
    }
  }

  const heartbeatPresence = async (): Promise<void> => {
    if (!state.authenticated || disposed) return
    const ws = state.workspace
    const ch = ws.kind === 'channel' || ws.kind === 'thread' ? ws.channel : null
    try {
      await api.setPresence({
        status: state.myStatus,
        channel: ch,
        harness: 'command-center-ui',
        ttlS: 180,
      })
    } catch {
      // non-fatal heartbeat failure
    }
  }

  const workspaceRoute = (): UiRoute => {
    const ws = state.workspace
    if (ws.kind === 'thread') {
      return { kind: state.inboxList ?? 'channel', channel: ws.channel, root: ws.threadId }
    }
    if (ws.kind === 'home') return { kind: 'overview' }
    return ws
  }

  const setRoute = (route: UiRoute, replace = false, reviewContext?: { back: string; target: UiDraftTarget | null }): void => {
    const hash = formatRoute(route)
    if (location.hash === hash && !replace) return
    const write = replace ? window.history.replaceState.bind(window.history) : window.history.pushState.bind(window.history)
    write(reviewContext ? { swarmboardReview: reviewContext } : null, '', hash)
    lastLocation = hash
  }

  const showWorkspace = (ws: ActiveWorkspace, list: UiState['inboxList'], load = true): void => {
    state.channelMessages = []
    state.channelThreads = []
    state.activeThread = null
    state.workspace = ws
    state.inboxList = list
    state.inboxThread = list && ws.kind === 'thread' ? { channel: ws.channel, root: ws.threadId } : null
    state.review = null
    state.mobileSidebarOpen = false
    state.editingMessageId = null
    state.reactPickerMessageId = null
    state.threadFilter = ''
    state.composerQuote = null
    render()
    if (load) {
      void loadWorkspaceView().then(() => render()).catch((err) => handleErr(err, 'Load failed'))
    }
  }

  const showRoute = (route: Exclude<UiRoute, { kind: 'artifact' }>, load: boolean): void => {
    if (route.kind === 'channel' || route.kind === 'inbox' || route.kind === 'drafts') {
      const list = route.kind === 'channel' ? null : route.kind
      if (route.channel && route.root) {
        showWorkspace({ kind: 'thread', channel: route.channel, threadId: route.root }, list, load)
      } else if (route.kind === 'channel') {
        const mode = route.mode ?? (route.channel.startsWith('dm/') || state.flatChannels.find((ch) => ch.path === route.channel)?.kind === 'chat' ? 'chat' : 'forum')
        showWorkspace({ kind: 'channel', channel: route.channel, mode }, null, load)
      } else {
        showWorkspace({ kind: route.kind }, list, load)
      }
    } else {
      showWorkspace({ kind: route.kind === 'overview' ? 'home' : route.kind }, null, load)
    }
  }

  const openRoute = (load: boolean): void => {
    lastLocation = location.hash
    const route = parseRoute(lastLocation)
    if (route.kind !== 'artifact') {
      showRoute(route, load)
      return
    }
    const context = window.history.state?.swarmboardReview as { back: string; target: UiDraftTarget | null } | undefined
    const base = parseRoute(context?.back ?? '')
    showRoute(base.kind === 'artifact' ? { kind: 'inbox' } : base, load)
    state.review = {
      artifactId: route.artifactId, version: route.version ?? null, mode: context?.target ? 'beside' : 'full',
      view: 'rendered', commentMode: false, target: context?.target ?? null, focusAnnotation: null,
    }
    render()
  }

  const clearDraftTimer = (re: string): void => {
    const timer = draftTimers.get(re)
    if (timer !== undefined) clearTimeout(timer)
    draftTimers.delete(re)
  }

  const stageDraft = (target: UiDraftTarget, change: (body: UiDraftBody) => UiDraftBody): void => {
    if (finishingDrafts.has(target.re)) return
    const { re } = target
    const body = change(state.drafts[re]?.body ?? {})
    const { picks, annotations, words } = cpDraftCounts(body)
    draftEpoch += 1
    dirtyDrafts.add(re)
    responseIds.delete(re)
    if (cpBodyHasContent(body)) {
      state.drafts[re] = { ...target, body, counts: { picks, annotations, words }, updatedAt: new Date().toISOString() }
    } else {
      delete state.drafts[re]
    }
    clearDraftTimer(re)
    draftTimers.set(re, setTimeout(() => {
      draftTimers.delete(re)
      const preceding = draftWrites.get(re) ?? Promise.resolve()
      const saved = preceding.then(async () => {
        const result = await api.saveDraft(re, body)
        if (!finishingDrafts.has(re) && !draftTimers.has(re) && draftWrites.get(re) === saved) {
          if (result.draft) state.drafts[re] = result.draft
          else delete state.drafts[re]
          dirtyDrafts.delete(re)
          draftEpoch += 1
          scheduleRefresh()
        }
      }).catch((err) => handleErr(err, 'Save draft'))
      draftWrites.set(re, saved)
      void saved.then(() => {
        if (draftWrites.get(re) === saved) draftWrites.delete(re)
      })
    }, 600))
    render()
  }

  const finishDraft = async (re: string, send: boolean): Promise<boolean> => {
    const draft = state.drafts[re]
    if (!draft || finishingDrafts.has(re)) return false
    clearDraftTimer(re)
    finishingDrafts.add(re)
    dirtyDrafts.add(re)
    draftEpoch += 1
    try {
      await draftWrites.get(re)
      if (send) {
        const id = responseIds.get(re) ?? crypto.randomUUID()
        responseIds.set(re, id)
        const result = await api.respond(re, { ...draft.body, id })
        if (!result.sent) throw new Error('The response could not be sent.')
        if (result.warning) pushToast(result.warning, 'info')
        rvRefresh()
      } else {
        await api.saveDraft(re, {})
      }
      delete state.drafts[re]
      dirtyDrafts.delete(re)
      responseIds.delete(re)
      draftEpoch += 1
      await refreshWorkspaceData()
      return true
    } catch (err) {
      handleErr(err, send ? 'Send response' : 'Discard draft')
      return false
    } finally {
      finishingDrafts.delete(re)
      draftEpoch += 1
      render()
    }
  }

  const actions: UiActions = {
    navigate(ws: ActiveWorkspace) {
      showWorkspace(ws, ws.kind === 'inbox' || ws.kind === 'drafts' ? ws.kind : null)
      setRoute(workspaceRoute())
    },

    openChannel(channel: string, mode?: 'forum' | 'chat') {
      const chMeta = state.flatChannels.find((c) => c.path === channel)
      const resolvedMode = mode ?? (channel.startsWith('dm/') || chMeta?.kind === 'chat' ? 'chat' : 'forum')
      state.channelFilter = ''
      if (channel.startsWith('swarms/')) state.collapsedGroups['swarms'] = false
      if (channel.startsWith('dm/') && !isViewerDm(channel, state.me?.handle ?? null)) {
        state.sidebarAgentDmsOpen = true
      }
      actions.navigate({ kind: 'channel', channel, mode: resolvedMode })
      void heartbeatPresence()
    },

    openThread(channel: string, threadId: string) {
      actions.navigate({ kind: 'thread', channel, threadId })
    },

    openInboxThread(channel, root) {
      showWorkspace({ kind: 'thread', channel, threadId: root }, state.inboxList ?? 'inbox')
      setRoute(workspaceRoute())
    },

    setProjectFilter(slug) {
      if (state.projectFilter !== slug) {
        state.inboxRows = []
        state.inboxTotal = 0
        state.inboxError = false
        state.loading = true
      }
      state.projectFilter = slug
      if (slug !== null && state.homeScope === 'swarms') state.homeScope = 'all'
      actions.navigate({ kind: 'inbox' })
      void refreshWorkspaceData()
    },

    toggleInboxSection(section) {
      state.collapsedSections[section] = !state.collapsedSections[section]
      render()
    },

    setHomeGroupBy(mode) {
      state.homeGroupBy = mode
      render()
    },

    setHomeScope(scope) {
      state.homeScope = scope
      render()
    },

    setHomeSearch(query) {
      state.homeSearch = query
      render()
    },

    toggleRepoGroup(key) {
      state.collapsedRepoGroups[key] = !state.collapsedRepoGroups[key]
      render()
    },

    setSidebarRepoFilter(query) {
      state.sidebarRepoFilter = query
      render()
    },

    toggleSidebarReposExpanded() {
      state.sidebarReposExpanded = !state.sidebarReposExpanded
      render()
    },

    toggleSidebarAgentDms() {
      state.sidebarAgentDmsOpen = !state.sidebarAgentDmsOpen
      render()
    },

    toggleTheme() {
      state.theme = state.theme === 'dark' ? 'light' : 'dark'
      document.documentElement.setAttribute('data-theme', state.theme)
      try {
        localStorage.setItem('sb-theme', state.theme)
      } catch {
        // ignore
      }
      render()
    },

    toggleDrawer(tab?: DrawerTab) {
      if (tab === undefined) {
        state.drawerOpen = !state.drawerOpen
      } else if (state.drawerOpen && state.drawerTab === tab) {
        state.drawerOpen = false
      } else {
        state.drawerTab = tab
        state.drawerOpen = true
      }
      render()
    },

    toggleMobileSidebar(open?: boolean) {
      state.mobileSidebarOpen = open ?? !state.mobileSidebarOpen
      render()
    },

    toggleGroupCollapse(key: string) {
      if (key === 'swarms' && state.collapsedGroups[key] === undefined) {
        const ws = state.workspace
        const viewingSwarm = (ws.kind === 'channel' || ws.kind === 'thread') && ws.channel.startsWith('swarms/')
        state.collapsedGroups[key] = viewingSwarm
      } else {
        state.collapsedGroups[key] = !state.collapsedGroups[key]
      }
      render()
    },

    openModal(modal: ModalState) {
      if (state.modal !== modal && (state.modal?.kind === 'new-thread' || modal?.kind === 'new-thread')) {
        state.pendingArtifacts = []
        lastPost = null
      }
      state.modal = modal
      render()
    },

    dismissToast(id: number) {
      state.toasts = state.toasts.filter((t) => t.id !== id)
      render()
    },

    async loginWithCode(code: string) {
      await api.loginWithCode(code)
      state.authenticated = true
      state.modal = null
      pushToast('Signed in to Swarmboard', 'success')
      await refreshAll()
    },

    async setMyStatus(status: PresenceStatus) {
      state.myStatus = status
      render()
      await heartbeatPresence()
      await refreshWorkspaceData()
    },

    refreshAll,

    async createChannel(input: {
      readonly path: string
      readonly kind: ChannelKind
      readonly topic?: string
      readonly private?: boolean
      readonly members?: readonly string[]
    }) {
      try {
        await api.createChannel(input)
        state.modal = null
        pushToast(`Created #${input.path}`, 'success')
        await refreshWorkspaceData()
        actions.openChannel(input.path, input.kind === 'chat' ? 'chat' : 'forum')
      } catch (err) {
        handleErr(err, 'Create channel')
      }
    },

    async markChannelRead(channel: string) {
      try {
        await api.markChannelRead(channel)
        pushToast(`Marked #${channel} read`, 'success')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Mark read')
      }
    },

    async openOrCreateDm(peer: string) {
      try {
        const res = await api.ensureDm(peer)
        state.modal = null
        await refreshWorkspaceData()
        actions.openChannel(res.channel.path, 'chat')
      } catch (err) {
        handleErr(err, 'Open DM')
      }
    },

    setChannelFilter(query: string) {
      state.channelFilter = query
      render()
    },

    setThreadFilter(query: string) {
      state.threadFilter = query
      render()
    },

    setThreadSort(sort: 'asc' | 'desc' | 'reactions') {
      state.threadSort = sort
      render()
    },

    async postNewThread(input) {
      if (posting) return
      if (uploading > 0) {
        pushToast('Files are still uploading', 'info')
        return
      }
      const modal = state.modal
      posting = true
      try {
        const text = [input.title, input.body, input.tags.join(' ')].filter(Boolean).join('\n\n')
        const to = input.to ?? []
        const artifacts = state.pendingArtifacts.map(({ id, version }) => ({ artifact: id, version }))
        const kind = input.kind === 'question' || input.kind === 'brainstorm' ? input.kind : 'fyi'
        const payload = kind !== 'fyi' || to.length || artifacts.length
          ? {
              channel: input.channel, text, to, artifacts, kind,
              ...(kind === 'question' ? { questions: [{ prompt: input.title, ...(input.options?.length ? { options: input.options } : {}) }] } : {}),
            }
          : { channel: input.channel, text, ...(input.labels ? { labels: input.labels } : {}) }
        const body = JSON.stringify(payload)
        const id = lastPost?.body === body ? lastPost.id : crypto.randomUUID()
        lastPost = { body, id }
        const res = 'kind' in payload ? await api.postAsk({ ...payload, id }) : await api.postMessage({ ...payload, id })
        if (state.modal === modal) actions.openModal(null)
        pushToast('Posted thread #' + res.message.id, 'success')
        await refreshWorkspaceData()
        if (state.modal === null) {
          if (state.inboxList) actions.openInboxThread(input.channel, res.message.id)
          else actions.openThread(input.channel, res.message.id)
        }
      } catch (err) {
        handleErr(err, 'Post thread')
      } finally {
        posting = false
      }
    },

    setDraftText(target, text) {
      stageDraft(target, (body) => ({ ...body, text }))
    },

    setDraftAnswer(target, answer) {
      stageDraft(target, (body) => ({
        ...body,
        answers: [...(body.answers ?? []).filter((item) => item.question !== answer.question), answer],
      }))
    },

    clearDraftAnswer(target, questionKey) {
      stageDraft(target, (body) => ({ ...body, answers: body.answers?.filter((item) => item.question !== questionKey) }))
    },

    addDraftAnnotation(target, annotation) {
      if ((state.drafts[target.re]?.body.annotations?.length ?? 0) >= 100) {
        pushToast('Send the current 100 annotations before adding more', 'warn')
        return
      }
      stageDraft(target, (body) => ({ ...body, annotations: [...(body.annotations ?? []), annotation] }))
    },

    updateDraftAnnotation(target, index, value) {
      stageDraft(target, (body) => ({
        ...body, annotations: body.annotations?.map((annotation, i) => i === index ? { ...annotation, body: value } : annotation),
      }))
    },

    removeDraftAnnotation(target, index) {
      stageDraft(target, (body) => ({ ...body, annotations: body.annotations?.filter((_, i) => i !== index) }))
    },

    setDraftVerdict(target, verdict) {
      stageDraft(target, (body) => ({ ...body, verdict: verdict ?? undefined }))
    },

    async sendDraft(re) {
      await finishDraft(re, true)
    },

    async sendThreadDrafts(rootId) {
      for (const draft of cpDraftsInThread(state, rootId)) {
        if (!await finishDraft(draft.re, true)) throw new Error('A draft is still open')
      }
    },

    async discardDraft(re) {
      await finishDraft(re, false)
    },

    attachToDraft(target, artifact) {
      const current = state.drafts[target.re]?.body.artifacts ?? []
      if (current.length >= 5 && !current.some((entry) => entry.artifact === artifact.artifact)) {
        pushToast('A response can carry up to five artifacts', 'warn')
        return
      }
      stageDraft(target, (body) => ({
        ...body, artifacts: [...(body.artifacts ?? []).filter((entry) => entry.artifact !== artifact.artifact), artifact],
      }))
    },

    removeDraftArtifact(target, artifactId) {
      stageDraft(target, (body) => ({ ...body, artifacts: body.artifacts?.filter((entry) => entry.artifact !== artifactId) }))
    },

    async withdrawAsk(askId) {
      try {
        await api.respond(askId, { withdraw: true })
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Withdraw ask')
      }
    },

    async declineAsk(askId) {
      try {
        if (state.drafts[askId] && !await finishDraft(askId, false)) return
        await api.respond(askId, { decline: true })
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Decline ask')
      }
    },

    async resolveAnnotations(re, ids) {
      try {
        await api.respond(re, { resolve: ids })
        rvRefresh()
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Resolve annotation')
      }
    },

    openArtifact(input) {
      const target = input.target ?? null
      const existing = window.history.state?.swarmboardReview as { back: string; target: UiDraftTarget | null } | undefined
      const back = existing?.back ?? formatRoute(workspaceRoute())
      state.review = {
        artifactId: input.artifactId, version: input.version ?? null, mode: input.mode ?? 'beside', view: 'rendered',
        commentMode: false, target, focusAnnotation: input.focusAnnotation ?? null,
      }
      setRoute({ kind: 'artifact', artifactId: input.artifactId, version: input.version ?? undefined }, Boolean(existing), { back, target })
      render()
    },

    closeArtifact() {
      const context = window.history.state?.swarmboardReview
      state.review = null
      if (context) window.history.back()
      else setRoute(workspaceRoute(), true)
      render()
    },

    updateReview(patch) {
      if (!state.review) return
      state.review = { ...state.review, ...patch }
      if (patch.version !== undefined) {
        setRoute({ kind: 'artifact', artifactId: state.review.artifactId, version: state.review.version ?? undefined }, true,
          window.history.state?.swarmboardReview)
      }
      render()
    },

    async attachFile(file, channel, target) {
      const modal = state.modal
      if (!target && modal?.kind !== 'new-thread') return
      if (!target && state.pendingArtifacts.length + uploading >= 10) {
        pushToast('A thread can carry up to ten artifacts', 'warn')
        return
      }
      uploading += 1
      try {
        const attachment = await api.uploadAttachment(file, file.name, file.type)
        if (!target && state.modal !== modal) return
        const { artifact, version } = await api.publishArtifact({ attachment: attachment.id, channel })
        if (target) {
          actions.attachToDraft(target, { artifact: artifact.id, version: version.version })
        } else if (state.modal === modal) {
          state.pendingArtifacts = [...state.pendingArtifacts, { id: artifact.id, name: artifact.name, kind: artifact.kind, version: version.version }]
          render()
        }
      } catch (err) {
        handleErr(err, 'Attach file')
      } finally {
        uploading -= 1
      }
    },

    removePendingArtifact(id) {
      state.pendingArtifacts = state.pendingArtifacts.filter((item) => item.id !== id)
      render()
    },

    async sendComposerMessage() {
      const ws = state.workspace
      const raw = state.composerText.trim()
      if (!raw) return
      const tagSuffix =
        state.composerTags.length > 0
          ? ` ${state.composerTags.filter((t) => !raw.includes(t)).join(' ')}`
          : ''
      const text = `${raw}${tagSuffix}`.trim()
      const quoteMessageId = state.composerQuote?.id

      try {
        if (ws.kind === 'thread') {
          await api.postMessage({
            re: state.composerQuote && state.composerQuote.thread === state.activeThread?.message.thread
              ? state.composerQuote.id : ws.threadId,
            text,
            ...(quoteMessageId ? { quoteMessageId } : {}),
          })
        } else if (ws.kind === 'channel') {
          await api.postMessage({
            channel: ws.channel,
            text,
            ...(quoteMessageId ? { quoteMessageId } : {}),
          })
        } else {
          return
        }
        state.composerText = ''
        state.composerQuote = null
        state.composerTags = []
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Send message')
      }
    },

    async sendQuickReply(text: string) {
      state.composerText = text
      await actions.sendComposerMessage()
    },

    setComposerText(text: string) {
      state.composerText = text
    },

    setComposerQuote(msg: UiMessageView | null) {
      state.composerQuote = msg
      render()
    },

    addComposerTag(tag: string) {
      const norm = tag.startsWith('@') ? tag : `@${tag}`
      if (!state.composerTags.includes(norm)) {
        state.composerTags = [...state.composerTags, norm]
        render()
      }
    },

    removeComposerTag(tag: string) {
      state.composerTags = state.composerTags.filter((t) => t !== tag)
      render()
    },

    startEditMessage(msg: UiMessageView) {
      state.editingMessageId = msg.id
      state.editingText = msg.text
      render()
    },

    cancelEditMessage() {
      state.editingMessageId = null
      state.editingText = ''
      render()
    },

    async saveEditMessage(id: string, text: string, revision: number) {
      try {
        await api.editMessage(id, text, revision)
        state.editingMessageId = null
        state.editingText = ''
        pushToast('Message updated', 'success')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Edit message')
      }
    },

    async deleteMessage(msg: UiMessageView) {
      try {
        await api.deleteMessage(msg.id, msg.revision)
        pushToast(`Deleted #${msg.id}`, 'info')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Delete message')
      }
    },

    async toggleReaction(msg: UiMessageView, emoji: string) {
      try {
        const actors = msg.reactions[emoji] ?? []
        const mine = state.me !== null && actors.includes(state.me.actor)
        await api.reactMessage(msg.id, emoji, mine)
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'React')
      }
    },

    toggleReactPicker(messageId: string | null) {
      state.reactPickerMessageId = messageId
      render()
    },

    async pinMessage(msg: UiMessageView, scope: PinScope, note?: string) {
      try {
        await api.pinMessage(msg.id, scope, note)
        pushToast(`Pinned #${msg.id} (${scope})`, 'success')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Pin message')
      }
    },

    async unpinMessage(messageId: string, scope?: PinScope) {
      try {
        await api.unpinMessage(messageId, scope)
        pushToast(`Unpinned #${messageId}`, 'info')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Unpin message')
      }
    },

    async flagMessage(msg: UiMessageView, reason: string, crossPostFeedback: boolean) {
      try {
        await api.labelMessage(msg.id, {
          set: {
            'flag.status': 'open',
            'flag.reason': reason,
            'flag.by': state.me?.handle ?? 'human',
          },
        })
        if (crossPostFeedback) {
          await api.submitFeedback({
            summary: `Flagged post #${msg.id} in #${msg.channel}: ${reason}`,
            kind: 'other',
            severity: 'med',
            harness: 'command-center-ui',
          })
        }
        state.modal = null
        pushToast(`Flagged post #${msg.id}`, 'warn')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Flag post')
      }
    },

    async resolveFlag(msg: UiMessageView) {
      try {
        await api.labelMessage(msg.id, { set: { 'flag.status': 'resolved' } })
        pushToast(`Flag on #${msg.id} resolved`, 'success')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Resolve flag')
      }
    },

    async ackNotification(id: string) {
      try {
        await api.ackNotification(id)
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Ack notification')
      }
    },

    async ackAllNotifications(channel?: string) {
      try {
        await api.ackAllNotifications(channel)
        pushToast('All notifications acknowledged', 'success')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Ack all')
      }
    },

    async createGroup(input: {
      readonly handle: string
      readonly name: string
      readonly description?: string
      readonly kind: GroupKind
      readonly members: readonly string[]
    }) {
      try {
        await api.createGroup(input)
        state.modal = null
        pushToast(`Created @${input.handle}`, 'success')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Create group')
      }
    },

    async updateGroup(
      handle: string,
      patch: { readonly name?: string; readonly description?: string; readonly kind?: GroupKind },
    ) {
      try {
        await api.updateGroup(handle, patch)
        state.modal = null
        pushToast(`Updated @${handle}`, 'success')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Update group')
      }
    },

    async addGroupMember(handle: string, member: string) {
      try {
        await api.addGroupMembers(handle, [member])
        pushToast(`Added ${member} to @${handle}`, 'success')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Add member')
      }
    },

    async removeGroupMember(handle: string, member: string) {
      try {
        await api.removeGroupMembers(handle, [member])
        pushToast(`Removed ${member} from @${handle}`, 'info')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Remove member')
      }
    },

    async deleteGroup(handle: string) {
      try {
        await api.deleteGroup(handle)
        pushToast(`Deleted @${handle}`, 'info')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Delete group')
      }
    },

    setTaskFilter(filter) {
      state.taskFilter = filter
      render()
    },
    setTaskProgressRun(run) {
      state.taskProgressRun = run
      render()
    },

    async createTask(input) {
      try {
        const res = await api.createTask(input)
        state.modal = null
        pushToast(`Created task #${res.task.id}`, 'success')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Create task')
      }
    },

    async promoteToTask(threadId: string) {
      try {
        await api.createTask({ re: threadId })
        pushToast(`Promoted #${threadId} to Task`, 'success')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Promote to task')
      }
    },

    async claimTask(id: string) {
      try {
        const res = await api.claimTask(id)
        state.claimCache[id] = res.claim
        pushToast(`Claimed task #${id}`, 'success')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Claim task')
      }
    },

    async completeTask(id: string, result?: string) {
      try {
        let proof = state.claimCache[id]
        if (!proof) {
          const claimed = await api.claimTask(id)
          proof = claimed.claim
          state.claimCache[id] = proof
        }
        await api.completeTask(id, proof.epoch, proof.token, result ?? 'Completed via Command Center')
        delete state.claimCache[id]
        pushToast(`Completed task #${id}`, 'success')
        await refreshWorkspaceData()
      } catch (err) {
        if (err instanceof ApiError && err.code === 'claim_lost') {
          delete state.claimCache[id]
          await refreshWorkspaceData()
        }
        handleErr(err, 'Complete task')
      }
    },

    async unblockTask(id: string) {
      try {
        await api.unblockTask(id)
        pushToast(`Approved & unblocked task #${id}`, 'success')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Unblock task')
      }
    },

    async blockTask(id: string, reason: string) {
      try {
        await api.blockTask(id, reason)
        pushToast(`Blocked task #${id}`, 'warn')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Block task')
      }
    },

    async reopenTask(id: string) {
      try {
        await api.reopenTask(id)
        pushToast(`Reopened task #${id}`, 'info')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Reopen task')
      }
    },

    async assignTask(id: string, target: string | null) {
      try {
        await api.assignTask(id, target)
        pushToast(`Updated assignee for #${id}`, 'success')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Assign task')
      }
    },

    setFeedbackFilter(filter) {
      state.feedbackFilter = filter
      render()
    },

    async submitFeedback(input) {
      try {
        await api.submitFeedback({ ...input, harness: 'command-center-ui' })
        state.modal = null
        pushToast('Feedback logged in #meta/feedback', 'success')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Submit feedback')
      }
    },

    async setFeedbackStatus(messageId: string, status: string) {
      try {
        await api.labelMessage(messageId, { set: { status } })
        pushToast(`Feedback #${messageId} → ${status}`, 'success')
        await refreshWorkspaceData()
      } catch (err) {
        handleErr(err, 'Update feedback status')
      }
    },

    async runSearch(query: string, opts?: { readonly channel?: string; readonly scope?: string }) {
      try {
        return await api.search(query, opts)
      } catch (err) {
        handleErr(err, 'Search')
        return []
      }
    },
  }

  const renderCenterWorkspace = (): HTMLElement => {
    const main = el('main', { id: 'board-main', className: 'sb-main' + (state.inboxThread ? ' has-thread' : '') })
    const ws = state.workspace
    if (state.inboxList === 'inbox') main.appendChild(renderCollabInbox(state, actions))
    if (state.inboxList === 'drafts') {
      const list = cpRenderDraftsView(state, actions)
      list.classList.add('sb-list')
      const menu = el('button', { type: 'button', className: 'cb-icon-btn cb-mobile-only sb-draft-nav', 'aria-label': 'Toggle navigation' }, '☰')
      menu.addEventListener('click', () => actions.toggleMobileSidebar())
      list.prepend(menu)
      main.appendChild(list)
    }
    if (ws.kind === 'inbox' || ws.kind === 'drafts') return main

    const pane = el('section', { className: 'sb-pane' }, renderTopbar(state, actions))
    switch (ws.kind) {
      case 'home':
        pane.appendChild(renderHomeView(state, actions))
        break
      case 'pinned':
        pane.appendChild(renderPinnedView(state, actions))
        break
      case 'mentions':
        pane.appendChild(renderInboxView(state, actions))
        break
      case 'decisions':
        pane.appendChild(renderDecisionsView(state, actions))
        break
      case 'channel':
        if (ws.mode === 'chat' || ws.channel.startsWith('dm/')) {
          pane.appendChild(renderLiveChatFeed(ws.channel, state, actions))
        } else {
          pane.appendChild(renderForumIndex(ws.channel, state, actions))
        }
        break
      case 'thread':
        pane.appendChild(renderThreadView(state, actions))
        break
    }
    main.appendChild(pane)
    return main
  }

  clearEl(root)
  const shellRoot = el('div', { className: 'cb-layer-shell' })
  const reviewRoot = el('div', { id: 'sb-review' })
  const modalRoot = el('div', { className: 'cb-layer-modal' })
  const toastRoot = el('div', { className: 'cb-layer-toasts' })
  root.append(shellRoot, reviewRoot, modalRoot, toastRoot)
  rvMount(reviewRoot, { api, actions, getState: () => state })

  let lastRenderedModal: ModalState = null
  let lastModalFiles = state.pendingArtifacts
  let lastScrollRoute = ''
  const scrollOffsets = new Map<string, { top: number; atBottom: boolean }>()
  const scrollSelectors = ['.cb-sidebar-scroll', '.sb-list-body', '.sb-cp-vbody', '.cb-forum-scroll',
    '.cb-posts-stream', '.sb-cp-box', '.cb-drawer-body', '.cb-special-view']
  const scrollKey = (selector: string, route: string): string => {
    if (selector === '.cb-sidebar-scroll' || selector === '.cb-drawer-body') return selector
    if (selector === '.sb-list-body' || selector === '.sb-cp-vbody') return selector + route.split('/t/', 1)[0]
    return selector + route
  }

  const render = (): void => {
    if (disposed) return

    // Preserve active input focus, caret position, and pane scroll offsets across re-renders
    const active = document.activeElement as HTMLElement | null
    const modalFocused = modalRoot.contains(active)
    const focusKey = active?.getAttribute('data-focus-key') ?? null
    const selStart = active && 'selectionStart' in active ? (active as HTMLInputElement).selectionStart : null
    const selEnd = active && 'selectionEnd' in active ? (active as HTMLInputElement).selectionEnd : null

    const route = formatRoute(workspaceRoute())
    for (const sel of scrollSelectors) {
      const node = shellRoot.querySelector(sel)
      if (node && node.clientHeight > 0 && lastScrollRoute) {
        const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight < 24
        const key = scrollKey(sel, lastScrollRoute)
        scrollOffsets.delete(key)
        scrollOffsets.set(key, { top: node.scrollTop, atBottom })
      }
    }
    while (scrollOffsets.size > 40) scrollOffsets.delete(scrollOffsets.keys().next().value!)

    clearEl(shellRoot)
    const visibleReview = state.authenticated && state.me ? state.review : null
    document.body.dataset.review = visibleReview?.mode ?? ''
    const shell = el('div', {
      className: 'sb-shell' + (state.mobileSidebarOpen ? ' nav-open' : ''),
    })
    shell.appendChild(renderSidebar(state, actions))
    shell.append(renderCenterWorkspace(), renderRightDrawer(state, actions))
    if (state.modal || visibleReview?.mode === 'full' || (visibleReview && matchMedia('(max-width: 900px)').matches)) shell.inert = true
    shellRoot.appendChild(shell)

    if (state.mobileSidebarOpen) {
      const scrim = el('div', { className: 'cb-mobile-scrim' })
      scrim.addEventListener('click', () => actions.toggleMobileSidebar(false))
      shellRoot.appendChild(scrim)
    }

    lastScrollRoute = route
    for (const sel of scrollSelectors) {
      const saved = scrollOffsets.get(scrollKey(sel, route))
      const node = shellRoot.querySelector(sel)
      if (!node) continue
      const stickToLatest = state.workspace.kind === 'channel' && sel === '.cb-posts-stream' && (!saved || saved.atBottom)
      node.scrollTop = stickToLatest ? node.scrollHeight : saved?.top ?? 0
    }

    // Modal fields live on the modal instance. Only rebuild when its content changes.
    if (lastRenderedModal !== state.modal || (state.modal?.kind === 'new-thread' && lastModalFiles !== state.pendingArtifacts)) {
      const modalScroll = lastRenderedModal === state.modal ? modalRoot.querySelector('.cb-modal')?.scrollTop : undefined
      lastRenderedModal = state.modal
      lastModalFiles = state.pendingArtifacts
      clearEl(modalRoot)
      const modalEl = renderModal(state.modal, state, actions)
      if (modalEl) {
        modalRoot.appendChild(modalEl)
        const dialog = modalRoot.querySelector('.cb-modal')
        if (dialog && modalScroll !== undefined) dialog.scrollTop = modalScroll
      }
    }

    // Focus restoration must not scroll an active pane to the top during a live update.
    if (focusKey && !active?.isConnected) {
      const layer = modalFocused ? modalRoot : shellRoot
      const nextEl = Array.from(layer.querySelectorAll<HTMLElement>('[data-focus-key]')).find((node) => node.dataset.focusKey === focusKey)
      if (nextEl && nextEl.clientHeight > 0) {
        nextEl.focus({ preventScroll: true })
        if (selStart !== null && selEnd !== null && 'setSelectionRange' in nextEl) {
          try {
            ;(nextEl as HTMLInputElement).setSelectionRange(selStart, selEnd)
          } catch {
            // ignore non-selectable input types
          }
        }
      }
    }

    reviewRoot.inert = state.modal !== null
    rvSync(visibleReview === state.review ? state : { ...state, review: null })
    clearEl(toastRoot)
    if (state.toasts.length > 0) toastRoot.appendChild(renderToasts(state, actions))
  }

  // Global keyboard shortcuts (Cmd+K search, Esc close modal/drawer)
  const onKeyDown = (ev: KeyboardEvent): void => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault()
      const ws = state.workspace
      const ch = ws.kind === 'channel' || ws.kind === 'thread' ? ws.channel : undefined
      actions.openModal({ kind: 'search', ...(ch ? { channel: ch } : {}) })
      return
    }
    if (ev.key === 'Escape') {
      if (state.modal && state.modal.kind !== 'login') {
        actions.openModal(null)
      } else if (state.reactPickerMessageId) {
        actions.toggleReactPicker(null)
      } else if (state.mobileSidebarOpen) {
        actions.toggleMobileSidebar(false)
      } else if (state.drawerOpen) {
        actions.toggleDrawer()
      }
    }
  }
  window.addEventListener('keydown', onKeyDown)
  const onLocation = (): void => {
    if (location.hash !== lastLocation) openRoute(true)
  }
  window.addEventListener('popstate', onLocation)
  window.addEventListener('hashchange', onLocation)
  const onViewport = (): void => { if (state.review) render() }
  window.addEventListener('resize', onViewport)

  // Support optional `?code=...` fallback if opened directly with query param
  if (!location.hash) setRoute({ kind: 'inbox' }, true)
  openRoute(false)
  try {
    const params = new URLSearchParams(window.location.search)
    const code = params.get('code')
    if (code) {
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.hash)
      void actions.loginWithCode(code).catch(() => void refreshAll())
    } else {
      void refreshAll()
    }
  } catch {
    void refreshAll()
  }

  presenceTimer = setInterval(() => {
    void heartbeatPresence()
  }, 60_000)

  render()

  return () => {
    disposed = true
    window.removeEventListener('keydown', onKeyDown)
    window.removeEventListener('popstate', onLocation)
    window.removeEventListener('hashchange', onLocation)
    window.removeEventListener('resize', onViewport)
    if (refreshTimer !== null) clearTimeout(refreshTimer)
    if (presenceTimer !== null) clearInterval(presenceTimer)
    for (const timer of draftTimers.values()) clearTimeout(timer)
    rvUnmount()
    stream.close()
  }
}

if (typeof document !== 'undefined') {
  const boot = (): void => {
    const appRoot = document.getElementById('app')
    if (appRoot) mountCommandCenter(appRoot)
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true })
  } else {
    boot()
  }
}
