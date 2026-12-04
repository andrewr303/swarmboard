// Home view: all threads immediately visible, sorted by time by default with optional grouping by repo,
// crisp deterministic repo pills on every row, inline search, and scope chips.
import type { UiActions } from '../actions.ts'
import {
  el,
  formatCanonicalMentionsText,
  formatCount,
  formatFullTime,
  formatRelativeTime,
  svgIcon,
  type IconName,
} from '../dom.ts'
import { agentLogo } from '../logos.ts'
import {
  buildActorLabelMap,
  channelScopeBadge,
  filterHomeRows,
  groupHomeRowsByRepo,
  isRowNeedsAttention,
  isRowUrgentAsk,
  repoHueOf,
  sortHomeRowsByTime,
  type HomeRepoGroup,
  type UiState,
} from '../state.ts'
import type { HomeScopeFilter, TaskState, UiInboxRow } from '../types.ts'
import { fmActorLogo } from './forum.ts'

const IB_TASK_LABELS: Readonly<Record<TaskState, string>> = {
  waiting: 'Waiting',
  ready: 'Ready',
  claimed: 'Claimed',
  blocked: 'Blocked',
  completed: 'Done',
  failed: 'Failed',
  canceled: 'Canceled',
}

function ibDot(slug: string, hue: number): HTMLElement {
  const dot = el('span', {
    className: 'sb-repo-dot',
    'data-repo': slug,
    'data-repo-hue': String(hue),
    'aria-hidden': 'true',
  })
  dot.style?.setProperty?.('--repo-h', String(hue))
  return dot
}

function ibScopeIcon(kind: HomeRepoGroup['kind']): IconName {
  switch (kind) {
    case 'swarm':
      return 'swarm'
    case 'meta':
      return 'bug'
    case 'dm':
      return 'dm'
    default:
      return 'globe'
  }
}

function ibPreviewAddsInfo(title: string, preview: string): boolean {
  const t = title.trim().toLowerCase()
  const p = preview.trim().toLowerCase()
  if (!p) return false
  if (p === t) return false
  if (t.length >= 24 && p.startsWith(t.slice(0, Math.min(t.length, 48))) && p.length <= t.length + 12) return false
  return true
}

function ibRow(
  row: UiInboxRow,
  state: UiState,
  actions: UiActions,
  actorLabels: ReadonlyMap<string, string>,
): HTMLElement {
  const selected = state.inboxThread?.root === row.root
  const visibleAuthors = row.section === 'between' && row.authors.length > 0
    ? row.authors.slice(0, 3)
    : [row.ask?.by ?? row.lastBy]
  const marks = el('span', { className: 'sb-row-logos' })
  const seen = new Set<string>()
  for (const author of visibleAuthors) {
    const name = actorLabels.get(author.actor) ?? author.profile ?? author.actor
    marks.appendChild(fmActorLogo(author, name, state.presence, 19))
    seen.add(author.actor)
    seen.add(name)
    if (author.profile) seen.add(author.profile)
  }
  if (row.section === 'between') {
    for (const recipient of row.ask?.to ?? []) {
      if (marks.childElementCount >= 3) break
      const handle = recipient.replace(/^@/, '')
      if (seen.has(handle)) continue
      const peer = state.presence.find((entry) => entry.agent === handle || entry.handle === handle || entry.profile === handle)
      if (peer && seen.has(peer.agent)) continue
      seen.add(peer?.agent ?? handle)
      marks.appendChild(agentLogo(peer?.agent ?? handle, { size: 19, harness: peer?.harness, label: peer?.handle ?? handle }))
    }
  }

  const titleText = formatCanonicalMentionsText(row.title || 'Thread #' + row.root, actorLabels)
  const previewText = formatCanonicalMentionsText(row.preview || '', actorLabels)
  const showPreview = ibPreviewAddsInfo(titleText, previewText)
  const scope = channelScopeBadge(row, state.me?.handle ?? null)

  const item = el('div', {
    role: 'button',
    tabindex: 0,
    className: 'sb-row' + (selected ? ' is-selected' : '') + (row.unread > 0 ? ' is-unread' : ''),
    'aria-current': selected ? 'true' : undefined,
    'data-focus-key': 'inbox-row-' + row.root,
    'data-root': row.root,
    'aria-label': `${scope.primary}${scope.secondary ? ' ' + scope.secondary : ''}: ${titleText}`,
  })
  const openThis = (): void => actions.openInboxThread(row.channel, row.root)
  item.addEventListener('click', openThis)
  item.addEventListener('keydown', (ev: Event) => {
    const kev = ev as KeyboardEvent
    if (kev.target !== item) return
    if (kev.key === 'Enter') {
      kev.preventDefault()
      openThis()
    } else if (kev.key === ' ') {
      kev.preventDefault()
    }
  })
  item.addEventListener('keyup', (ev: Event) => {
    const kev = ev as KeyboardEvent
    if (kev.target === item && kev.key === ' ') openThis()
  })

  // Repo / channel scope pill (clickable to filter to repo or open channel)
  const scopeBtn = el('button', {
    type: 'button',
    className: `sb-repo-pill ${scope.kind === 'repo' ? 'is-repo' : 'is-scope-' + scope.kind}`,
    ...(scope.repoSlug ? { 'data-repo': scope.repoSlug } : {}),
    ...(scope.hue !== null ? { 'data-repo-hue': String(scope.hue) } : {}),
    title: scope.repoSlug
      ? `Filter Home to ${scope.repoSlug}${scope.secondary ? ` (${scope.secondary})` : ''}`
      : `Open #${row.channel}`,
  })
  if (scope.hue !== null) {
    scopeBtn.style?.setProperty?.('--repo-h', String(scope.hue))
    scopeBtn.appendChild(ibDot(scope.repoSlug ?? scope.primary, scope.hue))
  }
  scopeBtn.appendChild(el('span', { className: 'sb-repo-pill-name', textContent: scope.primary }))
  if (scope.secondary) {
    scopeBtn.appendChild(el('span', { className: 'sb-repo-pill-sub', textContent: '· ' + scope.secondary }))
  }
  scopeBtn.addEventListener('click', (ev) => {
    ev.stopPropagation()
    if (scope.repoSlug) {
      actions.setProjectFilter(state.projectFilter === scope.repoSlug ? null : scope.repoSlug)
    } else {
      actions.openChannel(row.channel)
    }
  })

  // Inline urgency / unread badges
  const urgencyBadge =
    row.section === 'stopped'
      ? el('span', { className: 'sb-inbox-badge sb-inbox-stopped', textContent: 'Stopped' })
      : row.section === 'holding'
        ? el('span', { className: 'sb-inbox-badge sb-inbox-holding', textContent: 'Holds ' + (row.ask?.holds ?? 0) })
        : row.section === 'waiting'
          ? el('span', { className: 'sb-inbox-badge sb-inbox-waiting', textContent: 'Waiting' })
          : row.unread > 0
            ? el('span', { className: 'sb-inbox-badge sb-inbox-unread', textContent: 'Unread' })
            : null

  const mainLine = el(
    'span',
    { className: 'sb-row-main' },
    marks,
    urgencyBadge,
    row.draft ? el('span', { className: 'sb-inbox-badge', textContent: 'Draft' }) : null,
    el('span', { className: 'sb-row-title', textContent: titleText }),
  )

  const bodyCol = el(
    'span',
    { className: 'sb-row-body' },
    mainLine,
    showPreview ? el('span', { className: 'sb-row-preview', textContent: previewText }) : null,
  )

  // Right-side metadata: task state, artifact, delivery, reply count, relative time
  const artifact = row.artifacts[0]
  const sentTo = row.sent?.to.join(', ')
  const sentStatus = row.sent && sentTo
    ? (row.sent.delivery === 'read' ? 'Read by ' : 'Queued for ') + sentTo
    : null
  const replies = row.replies ?? Math.max(0, row.messages - 1)

  const meta = el(
    'span',
    { className: 'sb-row-meta' },
    row.taskState
      ? el('span', {
          className: `sb-task-chip sb-task-chip-${row.taskState}`,
          textContent: IB_TASK_LABELS[row.taskState] ?? row.taskState,
        })
      : null,
    artifact
      ? el(
          'span',
          { className: 'sb-row-attach', title: artifact.name },
          svgIcon(artifact.kind === 'review' ? 'tasks' : 'pin', 12),
          artifact.kind === 'review' ? 'Review' : artifact.name,
          row.artifactCount > 1 ? ' +' + (row.artifactCount - 1) : '',
        )
      : null,
    sentStatus ? el('span', { className: 'sb-row-delivery', textContent: sentStatus }) : null,
    row.ask?.questions
      ? el('span', {
          className: 'sb-row-questions',
          textContent: `${row.ask.questions}q`,
          title: `${row.ask.questions} ${row.ask.questions === 1 ? 'question' : 'questions'}`,
        })
      : null,
    replies > 0
      ? el(
          'span',
          {
            className: 'sb-row-replies',
            title: `${replies} ${replies === 1 ? 'reply' : 'replies'}`,
          },
          svgIcon('dm', 12),
          String(replies),
        )
      : null,
  )

  const timeEl = el(
    'time',
    { className: 'sb-row-time', datetime: row.lastAt, title: formatFullTime(row.lastAt) },
    formatRelativeTime(row.lastAt),
  )

  item.append(el('span', { className: 'sb-row-project' }, scopeBtn), bodyCol, meta, timeEl)
  return item
}

export function renderCollabInbox(state: UiState, actions: UiActions): HTMLElement {
  const list = el('section', { className: 'sb-list', 'aria-label': 'Home' })
  const actorLabels = buildActorLabelMap(state)

  const menu = el(
    'button',
    {
      type: 'button',
      className: 'cb-icon-btn cb-mobile-only',
      'aria-label': 'Toggle navigation',
      'aria-expanded': String(state.mobileSidebarOpen),
    },
    svgIcon('menu'),
  )
  menu.addEventListener('click', () => actions.toggleMobileSidebar())

  const filteredRows = filterHomeRows(state.inboxRows, {
    scope: state.homeScope,
    search: state.homeSearch,
    actorLabels,
  })
  const totalCount = Math.max(state.inboxTotal, state.inboxRows.length)
  const isLocallyFiltered = state.homeScope !== 'all' || state.homeSearch.trim().length > 0
  const countLabel = isLocallyFiltered
    ? `${filteredRows.length} of ${totalCount}`
    : `${totalCount} ${totalCount === 1 ? 'thread' : 'threads'}`

  // Header title area
  const titleGroup = el('div', { className: 'sb-home-title-group' }, menu)
  if (state.projectFilter !== null) {
    const repoName = state.inboxProjects.find((p) => p.slug === state.projectFilter)?.name ?? state.projectFilter
    titleGroup.append(
      ibDot(state.projectFilter, repoHueOf(state.projectFilter)),
      el('h1', { textContent: repoName }),
      el('span', { className: 'sb-home-total', textContent: countLabel }),
    )
    const clearRepo = el(
      'button',
      {
        type: 'button',
        className: 'sb-home-clear-repo',
        'aria-label': 'Clear repo filter and show all repos',
      },
      '× All repos',
    )
    clearRepo.addEventListener('click', () => actions.setProjectFilter(null))
    titleGroup.appendChild(clearRepo)
  } else {
    titleGroup.append(
      el('h1', { textContent: 'Home' }),
      el('span', { className: 'sb-home-total', textContent: countLabel }),
    )
  }

  // Segmented control: By time (default) | By repo
  const seg = el('div', { className: 'cb-seg sb-home-seg', role: 'group', 'aria-label': 'Thread grouping' })
  const byTimeBtn = el(
    'button',
    {
      type: 'button',
      className: `cb-seg-btn${state.homeGroupBy === 'time' ? ' is-active' : ''}`,
      'aria-pressed': String(state.homeGroupBy === 'time'),
      'data-focus-key': 'home-mode-time',
    },
    'By time',
  )
  byTimeBtn.addEventListener('click', () => actions.setHomeGroupBy('time'))
  const byRepoBtn = el(
    'button',
    {
      type: 'button',
      className: `cb-seg-btn${state.homeGroupBy === 'repo' ? ' is-active' : ''}`,
      'aria-pressed': String(state.homeGroupBy === 'repo'),
      'data-focus-key': 'home-mode-repo',
    },
    'By repo',
  )
  byRepoBtn.addEventListener('click', () => actions.setHomeGroupBy('repo'))
  seg.append(byTimeBtn, byRepoBtn)

  const mentions = el(
    'button',
    {
      type: 'button',
      className: 'cb-btn cb-btn-ghost cb-btn-sm sb-home-mentions',
      'aria-label': state.unreadNotificationCount ? `Mentions, ${state.unreadNotificationCount} unread` : 'Mentions',
    },
    svgIcon('at', 14),
    el('span', { className: 'sb-home-mentions-label', textContent: 'Mentions' }),
    state.unreadNotificationCount ? el('span', { className: 'sb-count' }, formatCount(state.unreadNotificationCount)) : null,
  )
  mentions.addEventListener('click', () => actions.navigate({ kind: 'mentions' }))

  const headActions = el('div', { className: 'sb-home-head-actions' }, seg, mentions)
  list.appendChild(el('header', { className: 'sb-list-head' }, titleGroup, headActions))

  // Quick filter bar: instant search + scope chips
  const controls = el('div', { className: 'sb-home-controls' })
  const searchWrap = el('div', { className: 'sb-home-search-wrap' })
  const searchInput = el('input', {
    type: 'search',
    className: 'cb-input cb-input-sm sb-home-search',
    'data-focus-key': 'home-search',
    placeholder: 'Filter threads, repos, authors…',
    'aria-label': 'Filter threads, repos, authors',
    value: state.homeSearch,
  })
  searchInput.addEventListener('input', () => actions.setHomeSearch(searchInput.value))
  searchWrap.append(svgIcon('search', 13, 'cb-icon sb-home-search-ico'), searchInput)
  if (state.homeSearch) {
    const clearSearch = el(
      'button',
      {
        type: 'button',
        className: 'sb-home-search-clear',
        'aria-label': 'Clear search filter',
        title: 'Clear filter',
      },
      svgIcon('close', 12),
    )
    clearSearch.addEventListener('click', () => actions.setHomeSearch(''))
    searchWrap.appendChild(clearSearch)
  }

  const attentionCount = state.inboxRows.filter((row) => isRowNeedsAttention(row)).length
  const urgentCount = state.inboxRows.filter((row) => isRowUrgentAsk(row)).length
  const scopeChips = el('div', { className: 'sb-home-chips', role: 'group', 'aria-label': 'Filter by scope' })
  const scopes: Array<{ key: HomeScopeFilter; label: string; alert?: boolean }> = [
    { key: 'all', label: 'All' },
    ...(state.projectFilter === null ? [{ key: 'repos' as const, label: 'Repos' }] : []),
    { key: 'tasks', label: 'Tasks' },
    ...(state.projectFilter === null ? [{ key: 'swarms' as const, label: 'Swarms' }] : []),
    ...(attentionCount > 0
      ? [{ key: 'attention' as const, label: `Needs you (${attentionCount})`, alert: urgentCount > 0 }]
      : []),
  ]
  for (const s of scopes) {
    const active = state.homeScope === s.key
    const chip = el(
      'button',
      {
        type: 'button',
        className: `sb-scope-chip${active ? ' is-active' : ''}${s.alert ? ' is-attention' : ''}`,
        'aria-pressed': String(active),
        'data-scope': s.key,
      },
      s.label,
    )
    chip.addEventListener('click', () => actions.setHomeScope(s.key))
    scopeChips.appendChild(chip)
  }

  controls.append(searchWrap, scopeChips)
  list.appendChild(controls)

  // Body: ALL threads visible immediately — zero collapsed Quiet accordion
  const body = el('div', {
    className: 'sb-list-body',
    role: 'region',
    'aria-label': 'Threads',
    tabindex: 0,
    'data-focus-key': 'inbox-threads',
  })

  if (filteredRows.length === 0) {
    if (state.loading && state.inboxRows.length === 0) {
      body.appendChild(el('p', { className: 'cb-empty-state', textContent: 'Loading threads…' }))
    } else if (state.inboxError) {
      body.appendChild(el('p', { className: 'cb-empty-state', textContent: 'Could not load threads. Refresh to try again.' }))
    } else if (state.inboxRows.length > 0 && isLocallyFiltered) {
      const empty = el('div', { className: 'cb-empty-state' }, el('p', { textContent: 'No threads match the current filter.' }))
      const reset = el('button', { type: 'button', className: 'cb-btn cb-btn-secondary cb-btn-sm', textContent: 'Reset filters' })
      reset.addEventListener('click', () => {
        actions.setHomeSearch('')
        actions.setHomeScope('all')
      })
      empty.appendChild(reset)
      body.appendChild(empty)
    } else {
      body.appendChild(el('p', { className: 'cb-empty-state', textContent: 'No threads here yet. New asks and conversations will appear here.' }))
    }
  } else if (state.homeGroupBy === 'repo') {
    const groups = groupHomeRowsByRepo(filteredRows)
    for (const group of groups) {
      const collapsed = state.collapsedRepoGroups[group.key] === true
      const sec = el('section', { className: 'sb-list-section sb-repo-group', 'data-repo-group': group.key })
      const head = el('div', { className: 'sb-repo-group-head' })
      const toggle = el(
        'button',
        {
          type: 'button',
          className: 'sb-list-band sb-repo-group-toggle',
          'aria-expanded': String(!collapsed),
          'aria-controls': 'repo-group-' + group.key,
          'data-focus-key': 'repo-group-' + group.key,
        },
        el('span', { className: 'sb-repo-group-caret' }, svgIcon(collapsed ? 'chevron-right' : 'chevron-down', 13)),
        group.kind === 'repo' && group.hue !== null
          ? ibDot(group.slug ?? group.label, group.hue)
          : svgIcon(ibScopeIcon(group.kind), 13),
        el('span', { className: 'sb-repo-group-name', textContent: group.label }),
        el('span', { className: 'sb-list-count', textContent: String(group.rows.length) }),
        group.attentionCount > 0
          ? el('span', { className: 'sb-group-attn', textContent: `${group.attentionCount} active` })
          : null,
        el(
          'time',
          { className: 'sb-repo-group-time', datetime: group.lastAt, title: formatFullTime(group.lastAt) },
          formatRelativeTime(group.lastAt),
        ),
      )
      toggle.addEventListener('click', () => actions.toggleRepoGroup(group.key))
      head.appendChild(toggle)

      if (group.slug !== null) {
        const isFocused = state.projectFilter === group.slug
        const openBtn = el(
          'button',
          {
            type: 'button',
            className: 'sb-repo-group-open',
            title: isFocused ? 'Show all repos' : `Filter Home to ${group.label}`,
          },
          isFocused ? 'All repos' : 'Filter',
        )
        openBtn.addEventListener('click', (ev) => {
          ev.stopPropagation()
          actions.setProjectFilter(isFocused ? null : group.slug)
        })
        head.appendChild(openBtn)
      }

      const items = el('div', { className: 'sb-repo-group-rows', id: 'repo-group-' + group.key, hidden: collapsed })
      if (!collapsed) {
        for (const row of group.rows) items.appendChild(ibRow(row, state, actions, actorLabels))
      }
      sec.append(head, items)
      body.appendChild(sec)
    }
  } else {
    const sorted = sortHomeRowsByTime(filteredRows)
    const feed = el('div', { className: 'sb-thread-feed', role: 'list' })
    for (const row of sorted) feed.appendChild(ibRow(row, state, actions, actorLabels))
    body.appendChild(feed)
  }

  list.appendChild(body)
  return list
}
