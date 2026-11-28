import type { UiActions } from '../actions.ts'
import { el, formatFullTime, formatRelativeTime, svgIcon } from '../dom.ts'
import { agentLogo } from '../logos.ts'
import { fmActorLogo } from './forum.ts'
import type { UiState } from '../state.ts'
import type { InboxSection, UiInboxRow } from '../types.ts'

/** Row previews come from rendered ask/response text: drop markdown heading, bold and bullet markers. */
export function ibPreviewText(preview: string): string {
  return preview
    .replace(/^#{1,6}\s+/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^[•\-*]\s+/, '')
    .trim()
}

const IB_SECTIONS: readonly { key: InboxSection; name: string }[] = [
  { key: 'stopped', name: 'Stopped on you' },
  { key: 'holding', name: 'Holding up work' },
  { key: 'waiting', name: 'Waiting on you' },
  { key: 'sent', name: 'Sent' },
  { key: 'new', name: 'New since you looked' },
  { key: 'between', name: 'Between agents' },
  { key: 'quiet', name: 'Quiet' },
]

function ibRow(row: UiInboxRow, state: UiState, actions: UiActions): HTMLElement {
  const selected = state.inboxThread?.root === row.root
  const visibleAuthors = row.section === 'between' && row.authors.length > 0
    ? row.authors.slice(0, 3)
    : [row.ask?.by ?? row.lastBy]
  const marks = el('span', { className: 'sb-row-logos' })
  const seen = new Set<string>()
  for (const author of visibleAuthors) {
    const name = state.actors.find((actor) => actor.id === author.actor)?.handle ?? author.profile ?? author.actor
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
  const badge = row.section === 'stopped' ? 'Stopped'
    : row.section === 'holding' ? 'Holds up ' + (row.ask?.holds ?? 0)
      : null
  const item = el('button', {
    type: 'button',
    className: 'sb-row' + (selected ? ' is-selected' : '') + (row.unread > 0 ? ' is-unread' : ''),
    'aria-current': selected ? 'true' : undefined,
    'data-focus-key': 'inbox-row-' + row.root,
    'aria-label': row.title || 'Thread #' + row.root,
  })
  item.addEventListener('click', () => actions.openInboxThread(row.channel, row.root))
  const details = el('span', { className: 'sb-row-main' },
    badge ? el('span', { className: 'sb-inbox-badge sb-inbox-' + row.section }, badge) : null,
    marks,
    el('span', { className: 'sb-row-title' }, row.title || 'Thread #' + row.root),
  )
  const artifact = row.artifacts[0]
  const sentTo = row.sent?.to.join(', ')
  const sentStatus = row.sent && sentTo
    ? (row.sent.delivery === 'read' ? 'Read by ' : 'Queued for ') + sentTo
    : null
  item.append(
    el('span', { className: 'sb-row-project' }, row.project ?? row.channel),
    details,
    el('span', { className: 'sb-row-meta' },
      row.draft ? el('span', { className: 'sb-inbox-badge' }, 'Draft') : null,
      artifact ? el('span', { className: 'sb-row-attach', title: artifact.name },
        svgIcon(artifact.kind === 'review' ? 'tasks' : 'pin', 12),
        artifact.kind === 'review' ? 'Guided review' : artifact.name,
        row.artifactCount > 1 ? ' +' + (row.artifactCount - 1) : '',
      ) : null,
      sentStatus ? el('span', { className: 'sb-row-delivery' }, sentStatus) : null,
      row.section === 'between' ? el('span', { className: 'sb-row-step' }, 'Step in') : null,
      row.ask?.questions ? el('span', { className: 'sb-row-questions' }, String(row.ask.questions) + (row.ask.questions === 1 ? ' question' : ' questions')) : null,
    ),
    el('time', { className: 'sb-row-time', datetime: row.lastAt, title: formatFullTime(row.lastAt) }, formatRelativeTime(row.lastAt)),
    el('span', { className: 'sb-row-preview' }, ibPreviewText(row.preview)),
  )
  return item
}

export function renderCollabInbox(state: UiState, actions: UiActions): HTMLElement {
  const list = el('section', { className: 'sb-list', 'aria-label': 'Inbox' })
  const menu = el('button', {
    type: 'button', className: 'cb-icon-btn cb-mobile-only', 'aria-label': 'Toggle navigation',
    'aria-expanded': String(state.mobileSidebarOpen),
  }, svgIcon('menu'))
  menu.addEventListener('click', () => actions.toggleMobileSidebar())
  const heading = state.inboxProjects.find((project) => project.slug === state.projectFilter)?.name ?? 'Inbox'
  const mentions = el('button', { type: 'button', className: 'cb-btn cb-btn-ghost cb-btn-sm' },
    svgIcon('at', 14), 'Mentions', state.unreadNotificationCount ? el('span', { className: 'sb-count' }, state.unreadNotificationCount) : null)
  mentions.addEventListener('click', () => actions.navigate({ kind: 'mentions' }))
  list.appendChild(el('header', { className: 'sb-list-head' }, menu, el('h1', {}, heading), mentions))
  const body = el('div', {
    className: 'sb-list-body', role: 'region', 'aria-label': 'Inbox threads', tabindex: 0, 'data-focus-key': 'inbox-threads',
  })
  for (const { key, name } of IB_SECTIONS) {
    const rows = state.inboxRows.filter((row) => row.section === key)
    if (!rows.length) continue
    const collapsed = state.collapsedSections[key] === true
    const section = el('section', { className: 'sb-list-section' })
    const toggle = el('button', {
      type: 'button',
      className: 'sb-list-band',
      'aria-expanded': String(!collapsed),
      'aria-controls': 'inbox-section-' + key,
      'data-focus-key': 'inbox-band-' + key,
    }, name, el('span', { className: 'sb-list-count' }, rows.length),
    el('span', { className: 'sb-list-caret' }, svgIcon(collapsed ? 'chevron-right' : 'chevron-down', 14)))
    toggle.addEventListener('click', () => actions.toggleInboxSection(key))
    const items = el('div', { id: 'inbox-section-' + key, hidden: collapsed })
    if (!collapsed) for (const row of rows) items.appendChild(ibRow(row, state, actions))
    section.append(toggle, items)
    body.appendChild(section)
  }
  if (!body.childElementCount) {
    body.appendChild(el('p', { className: 'cb-empty-state' },
      state.loading ? 'Loading inbox…' : state.inboxError ? 'Could not load the inbox. Refresh to try again.' : 'No threads here yet. New asks and conversations will appear here.'))
  }
  list.appendChild(body)
  return list
}
