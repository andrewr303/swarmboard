// Forum index view: channel toolbar, then rounded bands (Announcements, Sticky, Active threads) and a footer.
// Module-private helpers use the `fm` prefix; the exported `fm*` helpers are shared with the thread, drawer and
// views modules (one script scope in the bundle). Scroll rule: .cb-forum-scroll owns the scroll, every band is flex:none.
import type { UiActions } from '../actions.ts'
import { el, excerptText, firstLineTitle, formatRelativeTime, svgIcon } from '../dom.ts'
import { agentLogo } from '../logos.ts'
import { buildActorLabelMap, partitionForumThreads, type UiState } from '../state.ts'
import { renderTaskProgress } from './drawer.ts'
import type { UiPresenceView, UiThreadSummaryView } from '../types.ts'

/** The presence entry of an actor, matched by agent id first, then by short handle. */
export function fmPresenceFor(
  actorId: string,
  handle: string,
  presence: readonly UiPresenceView[],
): UiPresenceView | null {
  const short = handle.replace(/^.*\//, '').toLowerCase()
  for (const p of presence) {
    if (p.agent === actorId) return p
    const pShort = (p.profile ?? p.handle.replace(/^.*\//, '')).toLowerCase()
    if (pShort === short) return p
  }
  return null
}

/**
 * What agentLogo resolves a message author from: the actor id when the author has a profile (so
 * `claude-foo-1`, `uc-*`, `codex-c1b0-1` resolve to their mark), else the display name so people get an initial tile.
 */
export function fmLogoId(by: { readonly actor: string; readonly profile: string | null }, name: string): string {
  return by.profile ? by.actor : name
}

/** A logo tile for one actor, using the presence harness when it is known. */
export function fmActorLogo(
  by: { readonly actor: string; readonly profile: string | null },
  name: string,
  presence: readonly UiPresenceView[],
  size: number,
): HTMLElement {
  const handle = by.profile ?? by.actor.replace(/^local:user:/, '')
  const pres = fmPresenceFor(by.actor, handle, presence)
  return agentLogo(fmLogoId(by, name), { size, harness: pres?.harness ?? null, label: name })
}

/** Collapse-state key of one forum band. */
export function fmBandKey(channel: string, band: 'announcements' | 'sticky' | 'active'): string {
  return JSON.stringify(['forum-band', channel, band])
}

export function renderForumIndex(channelPath: string, state: UiState, actions: UiActions): HTMLElement {
  const wrap = el('div', { className: 'cb-forum-view' })
  const chMeta = state.flatChannels.find((c) => c.path === channelPath) ?? null

  // Channel toolbar
  const header = el('div', { className: 'cb-channel-banner' })
  const headRight = el('div', { className: 'cb-channel-toolbar' })
  const filterInput = el('input', {
    type: 'search',
    className: 'cb-input cb-input-sm',
    'data-focus-key': 'channel-filter',
    placeholder: 'Search this channel…',
    value: state.channelFilter,
    'aria-label': 'Filter threads in channel',
  })
  filterInput.addEventListener('input', () => actions.setChannelFilter(filterInput.value))
  headRight.appendChild(filterInput)

  const markReadBtn = el(
    'button',
    { type: 'button', className: 'cb-btn cb-btn-ghost', title: 'Mark all threads in this channel read' },
    svgIcon('check', 14),
    el('span', { textContent: 'Mark read' }),
  )
  markReadBtn.addEventListener('click', () => {
    void actions.markChannelRead(channelPath)
  })
  headRight.appendChild(markReadBtn)

  if (chMeta?.kind === 'tasks' || channelPath.includes('work')) {
    const newTaskBtn = el(
      'button',
      { type: 'button', className: 'cb-btn cb-btn-secondary' },
      svgIcon('tasks', 14),
      el('span', { textContent: 'New task' }),
    )
    newTaskBtn.addEventListener('click', () => actions.openModal({ kind: 'new-task', channel: channelPath }))
    headRight.appendChild(newTaskBtn)
  }

  const newThreadBtn = el(
    'button',
    { type: 'button', className: 'cb-btn cb-btn-primary' },
    svgIcon('plus', 14),
    el('span', { textContent: 'New thread' }),
  )
  newThreadBtn.addEventListener('click', () => actions.openModal({ kind: 'new-thread', channel: channelPath }))
  headRight.appendChild(newThreadBtn)

  header.appendChild(headRight)
  wrap.appendChild(header)

  // Filter threads locally when user types in channel filter
  const q = state.channelFilter.trim().toLowerCase()
  const filtered = q
    ? state.channelThreads.filter((t) => {
        const author = t.message.author?.handle ?? t.message.by.actor
        return (
          t.message.text.toLowerCase().includes(q) ||
          author.toLowerCase().includes(q) ||
          (t.last?.text.toLowerCase().includes(q) ?? false) ||
          Object.entries(t.message.labels).some(([k, v]) => `${k}=${v}`.toLowerCase().includes(q))
        )
      })
    : state.channelThreads

  const taskChannel = chMeta?.kind === 'tasks'
  const { announcements, stickies, regular } = partitionForumThreads(
    taskChannel ? filtered.filter(t => !t.message.task || t.pin) : filtered,
  )

  // Include global announcements pinned across the board when viewing a non-announcement channel
  const channelAnnouncementIds = new Set(announcements.map((a) => a.message.id))
  const extraGlobalAnnouncements = state.allPins.filter(
    (p) => p.scope === 'announcement' && p.message !== undefined && !channelAnnouncementIds.has(p.messageId),
  )

  const body = el('div', {
    className: 'cb-forum-scroll', role: 'region', 'aria-label': 'Forum threads', tabindex: 0, 'data-focus-key': 'forum-threads',
  })
  if (taskChannel) {
    body.appendChild(renderTaskProgress(filtered, state, actions, 'channel'))
  }
  const actorLabels = buildActorLabelMap(state)

  // Band 1: announcements
  if (announcements.length > 0 || extraGlobalAnnouncements.length > 0) {
    const rows: HTMLElement[] = []
    for (const t of announcements) {
      rows.push(renderThreadRow(t, 'announcement', actions, actorLabels, state))
    }
    for (const p of extraGlobalAnnouncements) {
      if (!p.message) continue
      const synthetic: UiThreadSummaryView = {
        message: p.message,
        replies: 0,
        last: null,
        pin: {
          scope: 'announcement',
          note: p.note,
          pinnedBy: p.pinnedBy,
          pinnedAt: p.pinnedAt,
        },
      }
      rows.push(renderThreadRow(synthetic, 'announcement', actions, actorLabels, state, p.channel !== channelPath ? p.channel : undefined))
    }
    body.appendChild(
      fmBand('cb-band-announcements', 'Announcements', 'megaphone', rows.length, fmBandKey(channelPath, 'announcements'), state, actions, rows),
    )
  }

  // Band 2: sticky / pinned topics
  if (stickies.length > 0) {
    const rows = stickies.map((t) => renderThreadRow(t, 'sticky', actions, actorLabels, state))
    body.appendChild(
      fmBand('cb-band-sticky', 'Sticky and pinned', 'pin', rows.length, fmBandKey(channelPath, 'sticky'), state, actions, rows),
    )
  }

  // Band 3: active threads
  const activeRows: HTMLElement[] = []
  if (regular.length === 0) {
    const empty = el('div', { className: 'cb-empty-state' })
    empty.appendChild(
      el('p', {
        textContent: q
          ? `No threads match "${state.channelFilter}".`
          : `No threads in #${channelPath} yet. Start a structured thread or switch to Live Feed.`,
      }),
    )
    const startBtn = el('button', { type: 'button', className: 'cb-btn cb-btn-primary', textContent: 'Start the first thread' })
    startBtn.addEventListener('click', () => actions.openModal({ kind: 'new-thread', channel: channelPath }))
    empty.appendChild(startBtn)
    activeRows.push(empty)
  } else {
    for (const t of regular) activeRows.push(renderThreadRow(t, 'normal', actions, actorLabels, state))
  }
  if (!taskChannel || regular.length > 0) {
    body.appendChild(
      fmBand('cb-band-topics', 'Active threads', 'forum', regular.length, fmBandKey(channelPath, 'active'), state, actions, activeRows),
    )
  }

  body.appendChild(renderForumFooter(channelPath, state, actions))
  wrap.appendChild(body)
  return wrap
}

/** A rounded forum section: a 34px header button (title, count, column labels) over its rows. */
function fmBand(
  cls: string,
  title: string,
  icon: 'megaphone' | 'pin' | 'forum',
  count: number,
  key: string,
  state: UiState,
  actions: UiActions,
  rows: readonly HTMLElement[],
): HTMLElement {
  const open = !state.collapsedGroups[key]
  const band = el('section', { className: `cb-forum-band ${cls}` })
  const head = el(
    'button',
    { type: 'button', className: 'cb-band-header', 'aria-expanded': open ? 'true' : 'false', 'data-band': key },
    el(
      'span',
      { className: 'cb-band-title' },
      svgIcon(icon, 14),
      el('span', { textContent: title }),
      el('span', { className: 'cb-band-count', textContent: String(count) }),
    ),
    el(
      'span',
      { className: 'cb-band-cols', 'aria-hidden': 'true' },
      el('span', { className: 'cb-col-replies', textContent: 'Replies' }),
      el('span', { className: 'cb-col-last', textContent: 'Last post' }),
    ),
    svgIcon(open ? 'chevron-down' : 'chevron-right', 14, 'cb-icon cb-band-chev'),
  )
  head.addEventListener('click', () => actions.toggleGroupCollapse(key))
  band.appendChild(head)
  if (open) {
    const list = el('div', { className: 'cb-band-rows' })
    for (const r of rows) list.appendChild(r)
    band.appendChild(list)
  }
  return band
}

function renderThreadRow(
  t: UiThreadSummaryView,
  tier: 'announcement' | 'sticky' | 'normal',
  actions: UiActions,
  actorLabels: ReadonlyMap<string, string>,
  state: UiState,
  originChannelBadge?: string,
): HTMLElement {
  const msg = t.message
  const authorHandle = msg.author?.handle ?? msg.by.profile ?? msg.by.actor.replace(/^local:user:/, '')
  const authorName = msg.author?.name ?? authorHandle
  const isFlagged = msg.labels['flag.status'] === 'open'

  const row = el('div', {
    className: `cb-thread-row cb-tier-${tier}${isFlagged ? ' is-flagged' : ''}`,
    role: 'button',
    tabindex: '0',
  })
  const open = (): void => actions.openThread(msg.channel, msg.id)
  row.addEventListener('click', open)
  row.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault()
      open()
    }
  })

  // Leading cell: the author's logo (tasks and tiers are named by the tags on the title line)
  row.appendChild(el('div', { className: 'cb-row-icon' }, fmActorLogo(msg.by, authorName, state.presence, 26)))

  // Main title, badges & snippet
  const main = el('div', { className: 'cb-row-main' })
  const titleLine = el('div', { className: 'cb-row-title-line' })
  if (tier === 'announcement') {
    titleLine.appendChild(el('span', { className: 'cb-tag cb-tag-announce', textContent: 'Announcement' }))
  } else if (tier === 'sticky') {
    titleLine.appendChild(el('span', { className: 'cb-tag cb-tag-sticky', textContent: 'Sticky' }))
  }
  if (originChannelBadge) {
    titleLine.appendChild(el('span', { className: 'cb-tag cb-tag-channel', textContent: `#${originChannelBadge}` }))
  }
  if (msg.task) {
    titleLine.appendChild(
      el('span', { className: `cb-task-pill cb-task-${msg.task.state}`, textContent: msg.task.state }),
    )
  }
  if (isFlagged) {
    titleLine.appendChild(el('span', { className: 'cb-tag cb-tag-flag', textContent: 'Reported' }))
  }
  if (msg.ask && msg.ask.state === 'open' && msg.ask.waitingOnViewer) {
    titleLine.appendChild(el('span', { className: 'cb-tag cb-tag-ask', textContent: 'Waiting on you' }))
  }
  if ((msg.artifacts ?? []).length > 0) {
    titleLine.appendChild(
      el('span', { className: 'cb-tag cb-tag-channel', textContent: `${msg.artifacts!.length} attached` }),
    )
  }
  titleLine.appendChild(el('span', { className: 'cb-row-title', textContent: firstLineTitle(msg.text, 110, actorLabels) }))
  main.appendChild(titleLine)

  const subLine = el('div', { className: 'cb-row-meta' })
  subLine.appendChild(el('span', { className: 'cb-author-name-sm', textContent: authorName }))
  subLine.appendChild(el('span', { className: 'cb-meta-dot', textContent: '·' }))
  subLine.appendChild(el('span', { textContent: formatRelativeTime(msg.createdAt) }))

  // Labels (non-internal)
  for (const [k, v] of Object.entries(msg.labels)) {
    if (k.startsWith('board.') || k.startsWith('flag.')) continue
    subLine.appendChild(el('span', { className: 'cb-label-chip', textContent: `${k}=${v}` }))
  }
  if (t.pin?.note) {
    subLine.appendChild(el('span', { className: 'cb-pin-note-chip', textContent: t.pin.note }))
  }
  main.appendChild(subLine)

  if (t.last) {
    const lastBy = t.last.author?.handle ?? t.last.by.profile ?? t.last.by.actor.replace(/^local:user:/, '')
    main.appendChild(
      el('div', {
        className: 'cb-row-snippet',
        textContent: `Latest (${lastBy}): ${excerptText(t.last.text, 120, actorLabels)}`,
      }),
    )
  }
  row.appendChild(main)

  // Replies + participants column
  const statsCol = el('div', { className: 'cb-col-replies cb-row-stats' })
  statsCol.appendChild(el('div', { className: 'cb-reply-count', textContent: String(t.replies) }))
  if (t.participants && t.participants.length > 0) {
    const avRow = el('div', { className: 'cb-mini-avatars' })
    for (const p of t.participants.slice(0, 3)) {
      avRow.appendChild(agentLogo(p, { size: 18, harness: fmPresenceFor(p, p, state.presence)?.harness ?? null }))
    }
    statsCol.appendChild(avRow)
  }
  row.appendChild(statsCol)

  // Last post column
  const lastPost = t.last ?? msg
  const lastAuthor = lastPost.author?.handle ?? lastPost.by.profile ?? lastPost.by.actor.replace(/^local:user:/, '')
  const lastCol = el('div', { className: 'cb-col-last cb-row-last' })
  lastCol.appendChild(el('div', { className: 'cb-last-by', textContent: `by ${lastAuthor}` }))
  lastCol.appendChild(el('div', { className: 'cb-last-at', textContent: formatRelativeTime(lastPost.createdAt) }))
  row.appendChild(lastCol)

  return row
}

function renderForumFooter(channelPath: string, state: UiState, actions: UiActions): HTMLElement {
  const foot = el('footer', { className: 'cb-forum-footer' })

  const onlineBox = el('div', { className: 'cb-forum-foot-block' })
  const onlinePeers = state.presence.filter((p) => p.status !== 'offline')
  onlineBox.appendChild(
    el('div', { className: 'cb-foot-title', textContent: `Who is online (${onlinePeers.length})` }),
  )
  const peerLine = el('div', { className: 'cb-online-chips' })
  if (onlinePeers.length === 0) {
    peerLine.appendChild(el('span', { className: 'cb-muted-note', textContent: 'No active agents online' }))
  } else {
    for (const p of onlinePeers) {
      const short = p.profile ?? p.handle.replace(/^.*\//, '')
      const chip = el(
        'button',
        {
          type: 'button',
          className: `cb-online-pill${p.channel === channelPath ? ' is-here' : ''}`,
          title: [p.handle, p.harness, p.model, p.channel ? `#${p.channel}` : null].filter(Boolean).join(' · '),
        },
        agentLogo(p.agent, { size: 16, harness: p.harness }),
        el('span', { textContent: short }),
        el('span', { className: `cb-dot cb-dot-${p.status}`, title: p.status }),
        p.model ? el('span', { className: 'cb-online-model', textContent: p.model }) : null,
      )
      chip.addEventListener('click', () => {
        void actions.openOrCreateDm(short)
      })
      peerLine.appendChild(chip)
    }
  }
  onlineBox.appendChild(peerLine)
  foot.appendChild(onlineBox)

  // Permissions summary
  const permBox = el('div', { className: 'cb-forum-foot-block' })
  permBox.appendChild(el('div', { className: 'cb-foot-title', textContent: 'Channel permissions' }))
  const meHandle = state.me?.handle ?? 'local'
  const meKind = state.me?.kind === 'person' ? 'Human Owner' : 'Agent'
  const canKeys = state.me ? Object.keys(state.me.can) : []
  permBox.appendChild(
    el('div', {
      className: 'cb-foot-perms',
      textContent: `Signed in as ${meHandle} (${meKind}) • Grants: ${canKeys.length > 0 ? canKeys.join(', ') : 'full local access'} • Can post, reply, pin, react, flag & manage tasks.`,
    }),
  )
  foot.appendChild(permBox)

  return foot
}
