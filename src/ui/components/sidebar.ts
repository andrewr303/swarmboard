// Board navigation, project filters, direct conversations, and agent presence.
import type { UiActions } from '../actions.ts'
import { el, formatCount, svgIcon, type IconName } from '../dom.ts'
import { agentBrandOf, agentLogo } from '../logos.ts'
import {
  extractDmPeer,
  groupChannelsByCategory,
  needsYouCount,
  openFeedbackCount,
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

  const search = el('button', {
    type: 'button', className: 'cb-search-trigger', title: 'Search board (⌘K / Ctrl+K)',
  }, svgIcon('search', 15), el('span', { textContent: 'Search board' }))
  search.addEventListener('click', () => actions.openModal({ kind: 'search' }))
  search.appendChild(el('kbd', {}, '⌘K'))
  const compose = el('button', {
    type: 'button', className: 'cb-icon-btn sb-side-compose', title: 'New thread', 'aria-label': 'New thread',
  }, svgIcon('edit', 16))
  compose.addEventListener('click', () => {
    const ws = state.workspace
    const projectPath = state.projectFilter && state.flatChannels.find((ch) => ch.path.startsWith('repos/' + state.projectFilter + '/'))?.path
    const channel = ws.kind === 'channel' || ws.kind === 'thread' ? ws.channel : projectPath || 'general'
    actions.openModal({ kind: 'new-thread', channel })
  })
  aside.appendChild(el('div', { className: 'sb-side-tools' }, search, compose))

  const scroll = el('div', { className: 'cb-sidebar-scroll' })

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
    'Inbox',
    'forum',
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
  addShortcut('Overview', 'home', state.workspace.kind === 'home', 0, false, () => actions.navigate({ kind: 'home' }))
  scroll.appendChild(shortcuts)

  // 2. Direct Messages (Google Chat + Twist)
  const dmSection = el('div', { className: 'cb-nav-section' })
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

  const dmChannels = state.flatChannels.filter((c) => !c.archived && (c.kind === 'dm' || c.path.startsWith('dm/')))
  if (dmChannels.length === 0) {
    const emptyDm = el('button', {
      type: 'button',
      className: 'cb-nav-empty-btn',
      textContent: '+ Start a DM with an agent…',
    })
    emptyDm.addEventListener('click', () => actions.openModal({ kind: 'new-dm' }))
    dmSection.appendChild(emptyDm)
  } else {
    for (const dm of dmChannels) {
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
          'aria-label': (dm.unreadCount ?? 0) > 0 ? `${peer}, ${dm.unreadCount} unread` : peer,
        },
        agentLogo(peer, { size: 18, label: peer }),
        el('span', { className: 'cb-nav-label', textContent: peer }),
        el('span', { className: 'cb-dot cb-dot-' + status, title: status }),
        (dm.unreadCount ?? 0) > 0
          ? el('span', { className: 'sb-count', textContent: formatCount(dm.unreadCount ?? 0) })
          : null,
      )
      item.addEventListener('click', () => actions.openChannel(dm.path, 'chat'))
      dmSection.appendChild(item)
    }
  }

  const sections = groupChannelsByCategory(state.flatChannels)
  const projects = sections.filter((section) => section.key.startsWith('repos/'))
  if (projects.length) {
    const projectGroup = el('div', { className: 'cb-nav-section' }, el('div', { className: 'cb-nav-heading' }, 'Projects'))
    for (const project of projects) {
      const slug = project.key.slice('repos/'.length)
      const info = state.inboxProjects.find((item) => item.slug === slug)
      const active = state.projectFilter === slug && state.inboxList === 'inbox'
      const selectedChannel = (state.workspace.kind === 'channel' || state.workspace.kind === 'thread') &&
        state.workspace.channel.startsWith(project.key + '/')
      const count = (info?.waiting ?? 0) + (info?.unread ?? 0)
      const repoName = info?.name ?? slug
      const countParts = [
        info?.waiting ? `${info.waiting} waiting` : '',
        info?.unread ? `${info.unread} unread` : '',
      ].filter(Boolean).join(', ')
      const btn = el('button', {
        type: 'button', className: 'cb-nav-item sb-project' + (active ? ' is-active' : ''),
        'aria-expanded': String(active || selectedChannel), 'data-focus-key': 'project-' + slug,
        'aria-label': countParts ? `${repoName}, ${countParts}` : repoName,
        title: `repos/${slug}`,
      }, svgIcon(active || selectedChannel ? 'chevron-down' : 'chevron-right', 13),
      el('span', { className: 'cb-nav-label' }, repoName),
      count ? el('span', { className: 'sb-count' }, formatCount(count)) : null)
      btn.addEventListener('click', () => actions.setProjectFilter(active ? null : slug))
      projectGroup.appendChild(btn)
      if (active || selectedChannel) {
        const channels = el('div', { className: 'sb-project-channels' })
        for (const ch of project.channels) channels.appendChild(renderChannelItem(ch, project.key, state, actions))
        projectGroup.appendChild(channels)
      }
    }
    scroll.appendChild(projectGroup)
  }

  for (const sec of sections.filter((section) => !section.key.startsWith('repos/'))) {
    const collapsed = state.collapsedGroups[sec.key] === true
    const secWrap = el('div', { className: 'cb-nav-section' })
    const headRow = el('div', { className: 'cb-nav-heading-row' })

    const collapseBtn = el(
      'button',
      {
        type: 'button', className: 'cb-cat-toggle', 'aria-expanded': String(!collapsed),
        'aria-label': collapsed && sec.totalUnread > 0
          ? `${sec.key === 'Global' ? 'Channels' : sec.title}, ${sec.totalUnread} unread`
          : undefined,
      },
      svgIcon(collapsed ? 'chevron-right' : 'chevron-down', 13),
      el('span', { className: 'cb-nav-heading', textContent: sec.key === 'Global' ? 'Channels' : sec.title }),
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
        title: `New channel in ${sec.title}`,
        'aria-label': `New channel in ${sec.title}`,
      },
      svgIcon('plus', 13),
    )
    addChBtn.addEventListener('click', () => {
      const prefix = sec.key.startsWith('repos/') || sec.key.startsWith('swarms/') ? `${sec.key}/` : ''
      actions.openModal({ kind: 'new-channel', ...(prefix ? { prefix } : {}) })
    })
    headRow.appendChild(addChBtn)
    secWrap.appendChild(headRow)

    if (!collapsed) {
      for (const ch of sec.channels) {
        secWrap.appendChild(renderChannelItem(ch, sec.key, state, actions))
      }
    }
    scroll.appendChild(secWrap)
  }

  scroll.appendChild(dmSection)

  // Presence roster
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
  const feedback = el('button', {
    type: 'button', className: 'cb-nav-item',
    'aria-label': openFeedbackCount(state) ? `Feedback, ${openFeedbackCount(state)} open` : 'Feedback',
  },
    svgIcon('bug', 15), el('span', { className: 'cb-nav-label' }, 'Feedback'),
    openFeedbackCount(state) ? el('span', { className: 'sb-count' }, formatCount(openFeedbackCount(state))) : null)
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
  const refresh = el('button', {
    type: 'button', className: 'cb-icon-btn', title: syncState + ' · Refresh board', 'aria-label': syncState + ' · Refresh board',
  }, svgIcon('refresh', 14))
  refresh.addEventListener('click', () => { void actions.refreshAll() })
  footer.appendChild(refresh)
  const theme = el('button', { type: 'button', className: 'cb-icon-btn', 'aria-label': 'Toggle theme', title: 'Toggle theme' },
    svgIcon(state.theme === 'dark' ? 'sun' : 'moon', 15))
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
