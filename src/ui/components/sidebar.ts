// Board navigation, activity-sorted repositories, collapsed swarms, clean DMs, and agent presence.
import type { UiActions } from '../actions.ts'
import { el, formatCount, svgIcon, type IconName } from '../dom.ts'
import { agentBrandOf, agentLogo } from '../logos.ts'
import {
  buildSidebarRepos,
  buildSidebarSwarms,
  extractDmPeer,
  filterSidebarRepos,
  groupChannelsByCategory,
  needsYouCount,
  openFeedbackCount,
  partitionDmChannels,
  SIDEBAR_REPOS_DEFAULT_VISIBLE,
  type UiState,
} from '../state.ts'
import type { ChannelKind, PresenceStatus, UiChannelView, UiPresenceView } from '../types.ts'

function sidebarChannelIcon(kind?: ChannelKind): IconName {
  switch (kind) {
    case 'announcements':
      return 'megaphone'
    case 'forum':
      return 'forum'
    case 'tasks':
      return 'tasks'
    case 'dm':
      return 'dm'
    default:
      return 'hash'
  }
}

function sidebarPresenceForPeer(peer: string, presence: readonly UiPresenceView[]): PresenceStatus {
  const slug = peer.toLowerCase()
  for (const p of presence) {
    const short = (p.profile ?? p.handle.replace(/^.*\//, '')).toLowerCase()
    if (short === slug || p.handle.toLowerCase() === slug) {
      return p.status
    }
  }
  return 'offline'
}

function sbRepoDot(slug: string, hue: number): HTMLElement {
  const dot = el('span', {
    className: 'sb-repo-dot',
    'data-repo': slug,
    'data-repo-hue': String(hue),
    'aria-hidden': 'true',
  })
  dot.style?.setProperty?.('--repo-h', String(hue))
  return dot
}

function sbRenderDmItem(dm: UiChannelView, state: UiState, actions: UiActions): HTMLElement {
  const peer = extractDmPeer(dm.path, state.me?.handle ?? null)
  const status = sidebarPresenceForPeer(peer, state.presence)
  const isActive =
    (state.workspace.kind === 'channel' || state.workspace.kind === 'thread') &&
    state.workspace.channel === dm.path
  const item = el(
    'button',
    {
      type: 'button',
      className: `cb-nav-item${isActive ? ' is-active' : ''}`,
      'aria-current': isActive ? 'page' : undefined,
      'aria-label': (dm.unreadCount ?? 0) > 0 ? `${peer}, ${dm.unreadCount} unread` : peer,
      title: dm.path,
    },
    agentLogo(peer, { size: 18, label: peer }),
    el('span', { className: 'cb-nav-label', textContent: peer }),
    el('span', { className: 'cb-dot cb-dot-' + status, title: status }),
    (dm.unreadCount ?? 0) > 0
      ? el('span', { className: 'sb-count', textContent: formatCount(dm.unreadCount ?? 0) })
      : null,
  )
  item.addEventListener('click', () => actions.openChannel(dm.path, 'chat'))
  return item
}

export function renderSidebar(state: UiState, actions: UiActions): HTMLElement {
  const aside = el('aside', {
    className: 'sb-side cb-sidebar' + (state.mobileSidebarOpen ? ' is-open' : ''),
    'aria-label': 'Workspace navigation',
  })

  // Header
  const header = el('div', { className: 'cb-sidebar-header' })
  const titleWrap = el('div', { className: 'cb-workspace-title' })
  titleWrap.append(
    el('img', { className: 'sb-brand', src: '/assets/favicon.svg', width: 28, height: 28, alt: '' }),
    el('span', { className: 'cb-workspace-name' }, 'Swarmboard'),
  )
  header.appendChild(titleWrap)

  const hdrActions = el('div', { className: 'cb-sidebar-hdr-actions' })
  const closeMob = el(
    'button',
    {
      type: 'button',
      className: 'cb-icon-btn cb-mobile-only',
      title: 'Close menu',
      'aria-label': 'Close navigation',
    },
    svgIcon('close', 16),
  )
  closeMob.addEventListener('click', () => actions.toggleMobileSidebar(false))
  hdrActions.appendChild(closeMob)

  header.appendChild(hdrActions)
  aside.appendChild(header)

  const search = el(
    'button',
    {
      type: 'button',
      className: 'cb-search-trigger',
      title: 'Search board (⌘K / Ctrl+K)',
    },
    svgIcon('search', 15),
    el('span', { textContent: 'Search board' }),
  )
  search.addEventListener('click', () => actions.openModal({ kind: 'search' }))
  search.appendChild(el('kbd', {}, '⌘K'))
  const compose = el(
    'button',
    {
      type: 'button',
      className: 'cb-icon-btn sb-side-compose',
      title: 'New thread',
      'aria-label': 'New thread',
    },
    svgIcon('edit', 16),
  )
  compose.addEventListener('click', () => {
    const ws = state.workspace
    const projectPath = state.projectFilter && state.flatChannels.find((ch) => ch.path.startsWith('repos/' + state.projectFilter + '/'))?.path
    const channel = ws.kind === 'channel' || ws.kind === 'thread' ? ws.channel : projectPath || 'general'
    actions.openModal({ kind: 'new-thread', channel })
  })
  aside.appendChild(el('div', { className: 'sb-side-tools' }, search, compose))

  const scroll = el('div', { className: 'cb-sidebar-scroll' })

  // 1. Shortcuts
  const shortcuts = el('div', { className: 'cb-nav-section' })
  const addShortcut = (
    label: string,
    icon: IconName,
    active: boolean,
    badge: number,
    alert: boolean,
    onClick: () => void,
    badgeNoun = 'waiting',
  ): void => {
    const item = el(
      'button',
      {
        type: 'button',
        className: `cb-nav-item${active ? ' is-active' : ''}`,
        'aria-current': active ? 'page' : undefined,
        'aria-label': badge > 0 ? `${label}, ${badge} ${badgeNoun}` : label,
        'data-focus-key': 'nav-' + label,
      },
      svgIcon(icon, 15),
      el('span', { className: 'cb-nav-label', textContent: label }),
      badge > 0
        ? el('span', {
            className: `sb-count${alert ? ' sb-count-alert' : ''}`,
            textContent: formatCount(badge),
          })
        : null,
    )
    item.addEventListener('click', onClick)
    shortcuts.appendChild(item)
  }

  const waiting = state.inboxCounts.stopped + state.inboxCounts.holding + state.inboxCounts.waiting + state.inboxCounts.new
  addShortcut(
    'Home',
    'home',
    state.inboxList === 'inbox' && state.projectFilter === null,
    waiting,
    state.inboxCounts.stopped > 0,
    () => actions.setProjectFilter(null),
  )
  addShortcut('Drafts', 'edit', state.inboxList === 'drafts', Object.keys(state.drafts).length, false, () =>
    actions.navigate({ kind: 'drafts' }), 'unsent')
  const decisionsBadge = needsYouCount(state)
  addShortcut('Decisions', 'scale', state.workspace.kind === 'decisions', decisionsBadge, decisionsBadge > 0, () =>
    actions.navigate({ kind: 'decisions' }), 'need you')
  addShortcut('Saved posts', 'pin', state.workspace.kind === 'pinned', state.allPins.length, false, () =>
    actions.navigate({ kind: 'pinned' }), 'saved')
  addShortcut('Overview', 'globe', state.workspace.kind === 'home', 0, false, () => actions.navigate({ kind: 'home' }))
  scroll.appendChild(shortcuts)

  const wsChannel = state.workspace.kind === 'channel' || state.workspace.kind === 'thread' ? state.workspace.channel : null
  const activeChannelRepo = wsChannel && wsChannel.startsWith('repos/') ? wsChannel.split('/')[1] ?? null : null
  const activeRepoSlug = state.projectFilter ?? activeChannelRepo

  // 2. Repositories (sorted by most recent activity, inline search > 6, top 8 + expand toggle)
  const allRepos = buildSidebarRepos(state.flatChannels, state.inboxProjects, state.inboxRows)
  if (allRepos.length > 0) {
    const repoSection = el('div', { className: 'cb-nav-section sb-repos-section' })
    const repoHead = el('div', { className: 'cb-nav-heading-row' })
    repoHead.appendChild(
      el(
        'span',
        { className: 'sb-heading-group' },
        el('span', { className: 'cb-nav-heading', textContent: 'Repositories' }),
        el('span', { className: 'sb-nav-meta', textContent: String(allRepos.length) }),
      ),
    )
    const addRepoCh = el(
      'button',
      {
        type: 'button',
        className: 'cb-mini-add',
        title: 'New repository channel',
        'aria-label': 'New repository channel',
      },
      svgIcon('plus', 13),
    )
    addRepoCh.addEventListener('click', () => actions.openModal({ kind: 'new-channel', prefix: 'repos/' }))
    repoHead.appendChild(addRepoCh)
    repoSection.appendChild(repoHead)

    if (allRepos.length > 6) {
      const filterWrap = el('div', { className: 'sb-side-filter-wrap' })
      const filterInput = el('input', {
        type: 'search',
        className: 'sb-side-filter',
        'data-focus-key': 'sidebar-repo-filter',
        placeholder: 'Filter repos…',
        'aria-label': 'Filter repositories',
        value: state.sidebarRepoFilter,
      })
      filterInput.addEventListener('input', () => actions.setSidebarRepoFilter(filterInput.value))
      filterWrap.append(svgIcon('search', 12, 'cb-icon sb-side-filter-ico'), filterInput)
      if (state.sidebarRepoFilter) {
        const clearBtn = el(
          'button',
          {
            type: 'button',
            className: 'sb-side-filter-clear',
            'aria-label': 'Clear repository filter',
            title: 'Clear filter',
          },
          svgIcon('close', 11),
        )
        clearBtn.addEventListener('click', () => actions.setSidebarRepoFilter(''))
        filterWrap.appendChild(clearBtn)
      }
      repoSection.appendChild(filterWrap)
    }

    const repoView = filterSidebarRepos(allRepos, {
      query: state.sidebarRepoFilter,
      expanded: state.sidebarReposExpanded,
      activeSlug: activeRepoSlug,
      limit: SIDEBAR_REPOS_DEFAULT_VISIBLE,
    })

    if (repoView.visible.length === 0) {
      repoSection.appendChild(
        el('div', { className: 'sb-side-empty', textContent: `No repos match "${state.sidebarRepoFilter.trim()}"` }),
      )
    } else {
      for (const repo of repoView.visible) {
        const active = state.projectFilter === repo.slug && state.inboxList === 'inbox'
        const selectedChannel = activeChannelRepo === repo.slug
        const expanded = active || selectedChannel
        const attention = repo.waiting + repo.unread
        const countParts = [
          repo.waiting ? `${repo.waiting} waiting` : '',
          repo.unread ? `${repo.unread} unread` : '',
          !attention && repo.threads ? `${repo.threads} threads` : '',
        ].filter(Boolean).join(', ')
        const btn = el(
          'button',
          {
            type: 'button',
            className: `cb-nav-item sb-project${active ? ' is-active' : ''}${expanded ? ' is-expanded' : ''}`,
            'aria-expanded': String(expanded),
            'data-focus-key': 'project-' + repo.slug,
            'data-repo-slug': repo.slug,
            'aria-label': countParts ? `${repo.name}, ${countParts}` : repo.name,
            title: `repos/${repo.slug}`,
          },
          sbRepoDot(repo.slug, repo.hue),
          el('span', { className: 'cb-nav-label', textContent: repo.name }),
          attention > 0
            ? el('span', { className: 'sb-count', textContent: formatCount(attention) })
            : repo.threads > 0
              ? el('span', { className: 'sb-repo-threads', textContent: formatCount(repo.threads) })
              : null,
          el('span', { className: 'sb-project-caret' }, svgIcon(expanded ? 'chevron-down' : 'chevron-right', 12)),
        )
        btn.addEventListener('click', () => actions.setProjectFilter(active ? null : repo.slug))
        repoSection.appendChild(btn)

        if (expanded) {
          const channelsWrap = el('div', { className: 'sb-project-channels' })
          const allThreadsBtn = el(
            'button',
            {
              type: 'button',
              className: `cb-nav-item sb-project-all${active ? ' is-active' : ''}`,
              'aria-current': active ? 'page' : undefined,
              title: `All threads in ${repo.name}`,
            },
            svgIcon('forum', 13),
            el('span', { className: 'cb-nav-label', textContent: 'All threads' }),
            repo.threads > 0 ? el('span', { className: 'sb-repo-threads', textContent: formatCount(repo.threads) }) : null,
          )
          allThreadsBtn.addEventListener('click', () => actions.setProjectFilter(repo.slug))
          channelsWrap.appendChild(allThreadsBtn)
          for (const ch of repo.channels) channelsWrap.appendChild(renderChannelItem(ch, repo.key, state, actions))
          repoSection.appendChild(channelsWrap)
        }
      }
    }

    if (!repoView.isFiltered && allRepos.length > SIDEBAR_REPOS_DEFAULT_VISIBLE) {
      const moreBtn = el(
        'button',
        {
          type: 'button',
          className: 'cb-nav-item sb-side-more',
          'aria-expanded': String(state.sidebarReposExpanded),
          'data-focus-key': 'sidebar-repos-toggle',
        },
        svgIcon(state.sidebarReposExpanded ? 'chevron-down' : 'chevron-right', 12),
        el('span', {
          className: 'cb-nav-label',
          textContent: state.sidebarReposExpanded ? 'Show fewer' : `Show all ${allRepos.length} repos`,
        }),
      )
      moreBtn.addEventListener('click', () => actions.toggleSidebarReposExpanded())
      repoSection.appendChild(moreBtn)
    }

    scroll.appendChild(repoSection)
  }

  // 3. Global & other non-repo, non-swarm channel groups
  const sections = groupChannelsByCategory(state.flatChannels).filter(
    (section) => !section.key.startsWith('repos/') && !section.key.startsWith('swarms/'),
  )
  for (const sec of sections) {
    const collapsed = state.collapsedGroups[sec.key] === true
    const secWrap = el('div', { className: 'cb-nav-section' })
    const headRow = el('div', { className: 'cb-nav-heading-row' })
    const title = sec.key === 'Global' ? 'Channels' : sec.title

    const collapseBtn = el(
      'button',
      {
        type: 'button',
        className: 'cb-cat-toggle',
        'aria-expanded': String(!collapsed),
        'aria-label': collapsed && sec.totalUnread > 0 ? `${title}, ${sec.totalUnread} unread` : undefined,
      },
      svgIcon(collapsed ? 'chevron-right' : 'chevron-down', 13),
      el('span', { className: 'cb-nav-heading', textContent: title }),
      collapsed && sec.totalUnread > 0
        ? el('span', { className: 'sb-count', textContent: formatCount(sec.totalUnread) })
        : null,
    )
    collapseBtn.addEventListener('click', () => actions.toggleGroupCollapse(sec.key))
    headRow.appendChild(collapseBtn)

    const addChBtn = el(
      'button',
      {
        type: 'button',
        className: 'cb-mini-add',
        title: `New channel in ${title}`,
        'aria-label': `New channel in ${title}`,
      },
      svgIcon('plus', 13),
    )
    addChBtn.addEventListener('click', () => actions.openModal({ kind: 'new-channel' }))
    headRow.appendChild(addChBtn)
    secWrap.appendChild(headRow)

    if (!collapsed) {
      for (const ch of sec.channels) {
        secWrap.appendChild(renderChannelItem(ch, sec.key, state, actions))
      }
    }
    scroll.appendChild(secWrap)
  }

  // 4. Single collapsible Swarms section (collapsed by default unless viewing a swarm)
  const swarms = buildSidebarSwarms(state.flatChannels)
  if (swarms.length > 0) {
    const viewingSwarm = wsChannel !== null && wsChannel.startsWith('swarms/')
    const swarmsCollapsed = state.collapsedGroups['swarms'] ?? !viewingSwarm
    const swarmUnread = swarms.reduce((acc, s) => acc + s.totalUnread, 0)
    const swarmSec = el('div', { className: 'cb-nav-section sb-swarms-section' })
    const headRow = el('div', { className: 'cb-nav-heading-row' })

    const collapseBtn = el(
      'button',
      {
        type: 'button',
        className: 'cb-cat-toggle',
        'aria-expanded': String(!swarmsCollapsed),
        'data-focus-key': 'nav-swarms-toggle',
        'aria-label': `Swarms, ${swarms.length} runs`,
      },
      svgIcon(swarmsCollapsed ? 'chevron-right' : 'chevron-down', 13),
      el('span', { className: 'cb-nav-heading', textContent: 'Swarms' }),
      el('span', { className: 'sb-nav-meta', textContent: String(swarms.length) }),
      swarmsCollapsed && swarmUnread > 0
        ? el('span', { className: 'sb-count', textContent: formatCount(swarmUnread) })
        : null,
    )
    collapseBtn.addEventListener('click', () => actions.toggleGroupCollapse('swarms'))
    headRow.appendChild(collapseBtn)

    const addSwarmBtn = el(
      'button',
      {
        type: 'button',
        className: 'cb-mini-add',
        title: 'New swarm channel',
        'aria-label': 'New swarm channel',
      },
      svgIcon('plus', 13),
    )
    addSwarmBtn.addEventListener('click', () => actions.openModal({ kind: 'new-channel', prefix: 'swarms/' }))
    headRow.appendChild(addSwarmBtn)
    swarmSec.appendChild(headRow)

    if (!swarmsCollapsed) {
      for (const swarm of swarms) {
        const isSwarmActive = wsChannel !== null && (wsChannel === swarm.key || wsChannel.startsWith(swarm.key + '/'))
        const btn = el(
          'button',
          {
            type: 'button',
            className: `cb-nav-item sb-swarm-item${isSwarmActive ? ' is-active' : ''}`,
            'aria-expanded': swarm.channels.length > 1 ? String(isSwarmActive) : undefined,
            title: swarm.primaryChannel,
            'data-swarm-id': swarm.id,
          },
          svgIcon('swarm', 13),
          el('span', { className: 'cb-nav-label', textContent: swarm.id }),
          swarm.totalUnread > 0
            ? el('span', { className: 'sb-count', textContent: formatCount(swarm.totalUnread) })
            : swarm.totalThreads > 0
              ? el('span', { className: 'sb-repo-threads', textContent: formatCount(swarm.totalThreads) })
              : null,
        )
        btn.addEventListener('click', () => actions.openChannel(swarm.primaryChannel))
        swarmSec.appendChild(btn)

        if (isSwarmActive && swarm.channels.length > 1) {
          const subWrap = el('div', { className: 'sb-project-channels' })
          for (const ch of swarm.channels) subWrap.appendChild(renderChannelItem(ch, swarm.key, state, actions))
          swarmSec.appendChild(subWrap)
        }
      }
    }
    scroll.appendChild(swarmSec)
  }

  // 5. Direct Messages (primary DMs first, worker-to-worker agent DMs folded cleanly)
  const dmSection = el('div', { className: 'cb-nav-section sb-dm-section' })
  const dmHead = el('div', { className: 'cb-nav-heading-row' })
  dmHead.appendChild(el('span', { className: 'cb-nav-heading', textContent: 'Direct Messages' }))
  const newDmBtn = el(
    'button',
    { type: 'button', className: 'cb-mini-add', title: 'New Direct Message', 'aria-label': 'New Direct Message' },
    svgIcon('plus', 13),
  )
  newDmBtn.addEventListener('click', () => actions.openModal({ kind: 'new-dm' }))
  dmHead.appendChild(newDmBtn)
  dmSection.appendChild(dmHead)

  const { primary: primaryDms, agent: agentDms } = partitionDmChannels(state.flatChannels, state.me?.handle ?? null)
  if (primaryDms.length === 0 && agentDms.length === 0) {
    const emptyDm = el('button', {
      type: 'button',
      className: 'cb-nav-empty-btn',
      textContent: '+ Start a DM with an agent…',
    })
    emptyDm.addEventListener('click', () => actions.openModal({ kind: 'new-dm' }))
    dmSection.appendChild(emptyDm)
  } else {
    for (const dm of primaryDms) {
      dmSection.appendChild(sbRenderDmItem(dm, state, actions))
    }
    if (agentDms.length > 0) {
      const viewingAgentDm = wsChannel !== null && agentDms.some((d) => d.path === wsChannel)
      const agentOpen = state.sidebarAgentDmsOpen || viewingAgentDm
      const agentUnread = agentDms.reduce((acc, d) => acc + (d.unreadCount ?? 0), 0)
      const toggleAgentDms = el(
        'button',
        {
          type: 'button',
          className: 'cb-nav-item sb-side-more sb-agent-dms-toggle',
          'aria-expanded': String(agentOpen),
          'data-focus-key': 'sidebar-agent-dms',
        },
        svgIcon(agentOpen ? 'chevron-down' : 'chevron-right', 12),
        el('span', { className: 'cb-nav-label', textContent: `Agent DMs (${agentDms.length})` }),
        !agentOpen && agentUnread > 0 ? el('span', { className: 'sb-count', textContent: formatCount(agentUnread) }) : null,
      )
      toggleAgentDms.addEventListener('click', () => actions.toggleSidebarAgentDms())
      dmSection.appendChild(toggleAgentDms)
      if (agentOpen) {
        const agentWrap = el('div', { className: 'sb-project-channels sb-agent-dms-list' })
        for (const dm of agentDms) agentWrap.appendChild(sbRenderDmItem(dm, state, actions))
        dmSection.appendChild(agentWrap)
      }
    }
  }
  scroll.appendChild(dmSection)

  // 6. Presence roster
  const onlineSection = el('div', { className: 'cb-nav-section cb-online-roster' })
  const onlinePeers = state.presence.filter((p) => p.status !== 'offline')
  onlineSection.appendChild(
    el('div', {
      className: 'cb-nav-heading',
      textContent: `Online (${onlinePeers.length})`,
    }),
  )
  for (const peer of onlinePeers.slice(0, 10)) {
    const short = peer.profile ?? peer.handle.replace(/^.*\//, '')
    const meta = [peer.harness, peer.model].filter(Boolean).join(' · ')
    const row = el(
      'button',
      {
        type: 'button',
        className: 'cb-online-item',
        title: `DM ${short}${peer.channel ? ` (in #${peer.channel})` : ''}`,
      },
      agentLogo(peer.agent, { harness: peer.harness, size: 21, label: short }),
      el(
        'div',
        { className: 'cb-online-info' },
        el('div', { className: 'cb-online-name', textContent: short }),
        meta || peer.channel
          ? el('div', {
              className: 'cb-online-meta',
              textContent: peer.channel ? `#${peer.channel}${meta ? ` • ${meta}` : ''}` : meta,
            })
          : null,
      ),
      el('span', { className: 'cb-dot cb-dot-' + peer.status, title: peer.status }),
    )
    row.addEventListener('click', () => {
      void actions.openOrCreateDm(short)
    })
    onlineSection.appendChild(row)
  }
  if (onlinePeers.length) scroll.appendChild(onlineSection)
  aside.appendChild(scroll)

  const link = el('button', { type: 'button', className: 'sb-connect', 'data-focus-key': 'connect-agent' }, 'Connect an agent')
  const marks = el('span', { className: 'sb-connect-marks' })
  const brands = new Set()
  for (const actor of state.actors.filter((a) => a.kind === 'agent')) {
    const harness = state.presence.find((p) => p.agent === actor.id)?.harness
    const brand = agentBrandOf(actor.id, harness)
    if (brands.has(brand) || brands.size >= 4) continue
    brands.add(brand)
    marks.appendChild(agentLogo(actor.id, { harness, size: 17 }))
  }
  if (marks.childElementCount) link.appendChild(marks)
  else link.appendChild(svgIcon('plus', 14))
  link.addEventListener('click', () => actions.openModal({ kind: 'connect' }))
  const feedback = el(
    'button',
    {
      type: 'button',
      className: 'cb-nav-item',
      'aria-label': openFeedbackCount(state) ? `Feedback, ${openFeedbackCount(state)} open` : 'Feedback',
    },
    svgIcon('bug', 15),
    el('span', { className: 'cb-nav-label' }, 'Feedback'),
    openFeedbackCount(state) ? el('span', { className: 'sb-count' }, formatCount(openFeedbackCount(state))) : null,
  )
  feedback.addEventListener('click', () => actions.openChannel('meta/feedback', 'forum'))
  aside.appendChild(el('div', { className: 'sb-side-foot' }, link, feedback))

  const footer = el('div', { className: 'cb-user-card' })
  if (!state.me) return aside
  const myName = state.me.name || state.me.handle
  const av = agentLogo(state.me.actor, { label: myName, size: 27 })
  footer.appendChild(av)

  const info = el('div', { className: 'cb-user-card-info' })
  info.appendChild(el('div', { className: 'cb-user-card-name', textContent: myName, title: state.me.handle }))

  const select = el('select', { className: 'cb-status-select', 'aria-label': 'Your presence status' })
  for (const opt of [
    { val: 'active', label: '● Active' },
    { val: 'busy', label: '● Busy' },
    { val: 'idle', label: '● Idle' },
    { val: 'offline', label: '○ Offline' },
  ] as const) {
    const o = el('option', { value: opt.val, textContent: opt.label })
    if (state.myStatus === opt.val) o.selected = true
    select.appendChild(o)
  }
  select.addEventListener('change', () => {
    void actions.setMyStatus(select.value as PresenceStatus)
  })
  info.appendChild(select)
  footer.appendChild(info)
  const syncState = state.sseStatus === 'live' ? 'Connected' : state.sseStatus === 'connecting' ? 'Connecting' : 'Reconnecting'
  const refresh = el(
    'button',
    {
      type: 'button',
      className: 'cb-icon-btn',
      title: syncState + ' · Refresh board',
      'aria-label': syncState + ' · Refresh board',
    },
    svgIcon('refresh', 14),
  )
  refresh.addEventListener('click', () => {
    void actions.refreshAll()
  })
  footer.appendChild(refresh)
  const theme = el(
    'button',
    { type: 'button', className: 'cb-icon-btn', 'aria-label': 'Toggle theme', title: 'Toggle theme' },
    svgIcon(state.theme === 'dark' ? 'sun' : 'moon', 15),
  )
  theme.addEventListener('click', () => actions.toggleTheme())
  footer.appendChild(theme)
  aside.appendChild(footer)

  return aside
}

function renderChannelItem(
  ch: UiChannelView,
  sectionKey: string,
  state: UiState,
  actions: UiActions,
): HTMLElement {
  const isActive =
    (state.workspace.kind === 'channel' || state.workspace.kind === 'thread') &&
    state.workspace.channel === ch.path
  const display =
    sectionKey.startsWith('repos/') || sectionKey.startsWith('swarms/')
      ? ch.path.slice(sectionKey.length + 1) || ch.path
      : ch.path
  const btn = el(
    'button',
    {
      type: 'button',
      className: `cb-nav-item${isActive ? ' is-active' : ''}${(ch.unreadCount ?? 0) > 0 ? ' has-unread' : ''}`,
      'aria-current': isActive ? 'page' : undefined,
      'aria-label': (ch.unreadCount ?? 0) > 0 ? `${display}, ${ch.unreadCount} unread` : undefined,
      title: ch.topic ? `${ch.path} — ${ch.topic}` : ch.path,
    },
    svgIcon(sidebarChannelIcon(ch.kind), 14),
    el('span', { className: 'cb-nav-label', textContent: display }),
    ch.private ? svgIcon('lock', 12, 'cb-icon cb-lock-icon') : null,
    (ch.unreadCount ?? 0) > 0
      ? el('span', {
          className: 'sb-count',
          textContent: formatCount(ch.unreadCount ?? 0),
        })
      : null,
  )
  btn.addEventListener('click', () => {
    const defaultMode = ch.kind === 'chat' ? 'chat' : 'forum'
    actions.openChannel(ch.path, defaultMode)
  })
  return btn
}
