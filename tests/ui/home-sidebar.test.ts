// Tests for the overhauled Sidebar (activity-sorted repos, top-8 folding, repo search, single collapsed Swarms,
// folded worker DMs, zero red notification badges) and the overhauled All-Threads Home view (all threads visible
// immediately, default chronological order, By repo grouping toggle, crisp repo pills, instant filter & scope chips).
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { UiActions } from '../../src/ui/actions.ts'
import { UI_ASSETS } from '../../src/ui/bundle.ts'
import { renderCollabInbox } from '../../src/ui/components/inbox.ts'
import { renderSidebar } from '../../src/ui/components/sidebar.ts'
import {
  buildSidebarRepos,
  buildSidebarSwarms,
  channelScopeBadge,
  createInitialState,
  filterHomeRows,
  filterSidebarRepos,
  groupHomeRowsByRepo,
  isViewerDm,
  partitionDmChannels,
  REPO_HUES,
  repoHueOf,
  SIDEBAR_REPOS_DEFAULT_VISIBLE,
  sortHomeRowsByTime,
  type UiState,
} from '../../src/ui/state.ts'
import type { UiChannelView, UiInboxProject, UiInboxRow } from '../../src/ui/types.ts'

// ---------------------------------------------------------------------------------------------
// Minimal fake DOM (matches views.test.ts pattern, node-only)
// ---------------------------------------------------------------------------------------------

class HNode {
  children: HNode[] = []
  parent: HNode | null = null
  attrs = new Map<string, string>()
  listeners = new Map<string, ((ev: unknown) => void)[]>()
  className = ''
  hidden = false
  disabled = false
  selected = false
  styleProps = new Map<string, string>()
  style: Record<string, unknown>
  private text = ''
  private val: string | null = null
  readonly tag: string
  constructor(tag: string) {
    this.tag = tag
    this.style = {
      setProperty: (k: string, v: string) => {
        this.styleProps.set(k, v)
      },
    }
  }
  get value(): string {
    return this.val ?? this.attrs.get('value') ?? ''
  }
  set value(v: string) {
    this.val = v
  }
  get childElementCount(): number {
    return this.children.filter((c) => !c.tag.startsWith('#')).length
  }
  get firstChild(): HNode | null {
    return this.children[0] ?? null
  }
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join('')
  }
  set textContent(v: string) {
    this.children = []
    this.text = v
  }
  appendChild(c: HNode): HNode {
    c.parent = this
    this.children.push(c)
    return c
  }
  removeChild(c: HNode): HNode {
    this.children = this.children.filter((x) => x !== c)
    return c
  }
  append(...nodes: HNode[]): void {
    for (const n of nodes) this.appendChild(n)
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v)
    if (k === 'class') this.className = v
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  fire(type: string, ev: Record<string, unknown> = {}): void {
    let stopped = false
    const eventObj = {
      preventDefault: () => undefined,
      stopPropagation: () => {
        stopped = true
      },
      target: this,
      ...ev,
    }
    let cur: HNode | null = this
    while (cur && !stopped) {
      for (const fn of cur.listeners.get(type) ?? []) fn(eventObj)
      cur = cur.parent
    }
  }
  click(): void {
    this.fire('click')
  }
  classes(): string[] {
    return this.className.split(/\s+/).filter(Boolean)
  }
  all(): HNode[] {
    return [this, ...this.children.flatMap((c) => c.all())]
  }
  byClass(cls: string): HNode[] {
    return this.all().filter((n) => n.classes().includes(cls))
  }
  one(cls: string): HNode {
    const found = this.byClass(cls)[0]
    if (!found) throw new Error(`no .${cls} under <${this.tag} class="${this.className}">`)
    return found
  }
}

const fakeDoc = {
  createElement: (tag: string) => new HNode(tag),
  createElementNS: (_ns: string, tag: string) => new HNode(tag),
  createTextNode: (text: string) => {
    const n = new HNode('#text')
    n.textContent = text
    return n
  },
  createDocumentFragment: () => new HNode('#fragment'),
}

const realDocument = (globalThis as { document?: unknown }).document
beforeAll(() => {
  ;(globalThis as { document?: unknown }).document = fakeDoc
})
afterAll(() => {
  ;(globalThis as { document?: unknown }).document = realDocument
})

type Call = readonly [string, readonly unknown[]]
function fakeActions(): { actions: UiActions; calls: Call[] } {
  const calls: Call[] = []
  const actions = new Proxy(
    {},
    {
      get:
        (_t, name) =>
        (...args: unknown[]) => {
          calls.push([String(name), args])
          return Promise.resolve(undefined)
        },
    },
  ) as UiActions
  return { actions, calls }
}

const asNode = (el: unknown): HNode => el as HNode

function makeRow(over: Partial<UiInboxRow> & { root: string; channel: string; lastAt: string }): UiInboxRow {
  const project = over.project !== undefined
    ? over.project
    : over.channel.startsWith('repos/')
      ? over.channel.split('/')[1] ?? null
      : null
  const subchannel = over.subchannel !== undefined
    ? over.subchannel
    : over.channel.startsWith('repos/')
      ? over.channel.split('/').slice(2).join('/') || undefined
      : over.channel.startsWith('swarms/')
        ? over.channel.slice('swarms/'.length)
        : undefined
  return {
    root: over.root,
    channel: over.channel,
    project,
    ...(subchannel ? { subchannel } : {}),
    title: over.title ?? `Thread ${over.root}`,
    preview: over.preview ?? `Preview ${over.root}`,
    lastAt: over.lastAt,
    lastBy: over.lastBy ?? { actor: 'local:user:andrew+claude', principal: 'local:user:andrew', profile: 'claude' },
    authors: over.authors ?? [{ actor: 'local:user:andrew+claude', principal: 'local:user:andrew', profile: 'claude' }],
    messages: over.messages ?? 1,
    replies: over.replies ?? Math.max(0, (over.messages ?? 1) - 1),
    unread: over.unread ?? 0,
    section: over.section ?? 'quiet',
    ...(over.taskState ? { taskState: over.taskState } : {}),
    ...(over.ask ? { ask: over.ask } : {}),
    artifacts: over.artifacts ?? [],
    artifactCount: over.artifactCount ?? 0,
    ...(over.draft ? { draft: over.draft } : {}),
    ...(over.sent ? { sent: over.sent } : {}),
  }
}

function makeState(): UiState {
  const s = createInitialState()
  s.loading = false
  s.me = {
    actor: 'local:user:andrew',
    principal: 'local:user:andrew',
    kind: 'person',
    handle: 'andrew',
    name: 'Andrew',
    avatar: null,
    profile: null,
    can: { '*': ['read', 'post', 'manage'] },
  }
  return s
}

// ---------------------------------------------------------------------------------------------
// 1. Pure helpers (repo hues, activity sorting, folding, swarms, DMs, Home filters & grouping)
// ---------------------------------------------------------------------------------------------

describe('sidebar & Home pure helpers', () => {
  it('assigns deterministic non-red OKLCH hues from the curated palette', () => {
    const h1 = repoHueOf('hypestake')
    expect(repoHueOf('hypestake')).toBe(h1)
    expect(REPO_HUES).toContain(h1)
    // Curated palette avoids alert-red band (0..40)
    expect(REPO_HUES.every((h) => h >= 45 && h <= 340)).toBe(true)
  })

  it('sorts sidebar repos by most recent activity first (lastAt -> lastIndex -> slug) and caps top 8 while keeping active repo visible', () => {
    const channels: UiChannelView[] = []
    const projects: UiInboxProject[] = []
    for (let i = 1; i <= 12; i += 1) {
      const slug = `repo-${String(i).padStart(2, '0')}`
      channels.push(
        { path: `repos/${slug}/work`, kind: 'tasks', lastIndex: i * 10, threads: i },
        { path: `repos/${slug}/dev`, kind: 'forum', lastIndex: i * 10 + 1, threads: 2 },
      )
      projects.push({
        slug,
        name: slug,
        waiting: 0,
        unread: 0,
        threads: i + 2,
        lastAt: new Date(Date.UTC(2026, 11, 1, 10, i, 0)).toISOString(),
      })
    }
    const repos = buildSidebarRepos(channels, projects)
    expect(repos.map((r) => r.slug).slice(0, 3)).toEqual(['repo-12', 'repo-11', 'repo-10'])
    // dev sorted before work inside each repo
    expect(repos[0]!.channels.map((c) => c.path)).toEqual(['repos/repo-12/dev', 'repos/repo-12/work'])

    // Default top-8 cap
    const folded = filterSidebarRepos(repos, { query: '', expanded: false, activeSlug: null })
    expect(folded.visible).toHaveLength(SIDEBAR_REPOS_DEFAULT_VISIBLE)
    expect(folded.hiddenCount).toBe(4)

    // Active repo outside top 8 stays visible
    const withActive = filterSidebarRepos(repos, { query: '', expanded: false, activeSlug: 'repo-01' })
    expect(withActive.visible.some((r) => r.slug === 'repo-01')).toBe(true)
    expect(withActive.visible).toHaveLength(SIDEBAR_REPOS_DEFAULT_VISIBLE + 1)

    // Search bypasses cap
    const searched = filterSidebarRepos(repos, { query: 'repo-02', expanded: false, activeSlug: null })
    expect(searched.visible.map((r) => r.slug)).toEqual(['repo-02'])
    expect(searched.isFiltered).toBe(true)
  })

  it('collapses 14 swarm runs into one recency-sorted list and splits viewer DMs from worker-to-worker DMs', () => {
    const swarmChannels: UiChannelView[] = []
    for (let i = 1; i <= 14; i += 1) {
      swarmChannels.push(
        { path: `swarms/run-${i}/general`, kind: 'chat', lastIndex: i * 5, threads: 1 },
        { path: `swarms/run-${i}/work`, kind: 'tasks', lastIndex: i * 5 + 2, threads: 2 },
      )
    }
    const swarms = buildSidebarSwarms(swarmChannels)
    expect(swarms).toHaveLength(14)
    expect(swarms[0]!.id).toBe('run-14')
    expect(swarms[0]!.primaryChannel).toBe('swarms/run-14/work')
    expect(swarms[0]!.totalThreads).toBe(3)

    expect(isViewerDm('dm/andrew--codex', 'andrew')).toBe(true)
    expect(isViewerDm('dm/agy--andrew', 'andrew')).toBe(true)
    expect(isViewerDm('dm/codex-chatui-1--codex-chatui-3', 'andrew')).toBe(false)

    const dms = partitionDmChannels(
      [
        { path: 'dm/andrew--codex', kind: 'dm', lastIndex: 50 },
        { path: 'dm/agy--andrew', kind: 'dm', lastIndex: 80 },
        { path: 'dm/codex-chatui-1--codex-chatui-3', kind: 'dm', lastIndex: 90 },
        { path: 'dm/codex-comm27-1--codex-comm27-3', kind: 'dm', lastIndex: 40 },
      ],
      'andrew',
    )
    expect(dms.primary.map((c) => c.path)).toEqual(['dm/agy--andrew', 'dm/andrew--codex'])
    expect(dms.agent.map((c) => c.path)).toEqual([
      'dm/codex-chatui-1--codex-chatui-3',
      'dm/codex-comm27-1--codex-comm27-3',
    ])
  })

  it('sorts Home rows strictly by time by default, filters by scope & search, and groups by repo newest-first', () => {
    const rows: UiInboxRow[] = [
      makeRow({ root: '1', channel: 'repos/hypestake/dev', title: 'Old stopped ask', section: 'stopped', lastAt: '2026-12-01T10:00:00.000Z' }),
      makeRow({ root: '2', channel: 'repos/swarmboard/work', title: 'Newest quiet task', section: 'quiet', taskState: 'ready', lastAt: '2026-12-01T12:00:00.000Z' }),
      makeRow({ root: '3', channel: 'swarms/moa-1/work', title: 'Swarm worker sync', section: 'quiet', taskState: 'claimed', lastAt: '2026-12-01T11:30:00.000Z' }),
      makeRow({ root: '4', channel: 'meta/feedback', title: 'CLI bug report', section: 'new', unread: 1, lastAt: '2026-12-01T11:00:00.000Z' }),
      makeRow({ root: '5', channel: 'general', title: 'Welcome everyone', section: 'quiet', lastAt: '2026-12-01T09:00:00.000Z' }),
      makeRow({ root: '6', channel: 'dm/andrew--codex', title: 'Direct ping', section: 'quiet', lastAt: '2026-12-01T08:00:00.000Z' }),
    ]

    // Strictly newest-first regardless of section
    expect(sortHomeRowsByTime(rows).map((r) => r.root)).toEqual(['2', '3', '4', '1', '5', '6'])

    // Scope filters
    expect(filterHomeRows(rows, { scope: 'repos', search: '' }).map((r) => r.root)).toEqual(['1', '2'])
    expect(filterHomeRows(rows, { scope: 'tasks', search: '' }).map((r) => r.root)).toEqual(['2', '3'])
    expect(filterHomeRows(rows, { scope: 'swarms', search: '' }).map((r) => r.root)).toEqual(['3'])
    expect(filterHomeRows(rows, { scope: 'attention', search: '' }).map((r) => r.root)).toEqual(['1', '4'])
    expect(filterHomeRows(rows, { scope: 'all', search: 'swarmboard ready' }).map((r) => r.root)).toEqual(['2'])

    // Repo grouping newest activity first + clean fallback groups
    const groups = groupHomeRowsByRepo(rows)
    expect(groups.map((g) => g.label)).toEqual([
      'swarmboard',
      'Swarms',
      'Meta & Feedback',
      'hypestake',
      'Global',
      'Direct Messages',
    ])
    expect(groups[0]!.hue).toBe(repoHueOf('swarmboard'))

    // Crisp scope badges
    expect(channelScopeBadge(rows[1]!, 'andrew')).toMatchObject({ kind: 'repo', primary: 'swarmboard', secondary: 'work' })
    expect(channelScopeBadge(rows[2]!, 'andrew')).toMatchObject({ kind: 'swarm', primary: 'swarm', secondary: 'moa-1/work' })
    expect(channelScopeBadge(rows[3]!, 'andrew')).toMatchObject({ kind: 'meta', primary: 'feedback', secondary: null })
    expect(channelScopeBadge(rows[5]!, 'andrew')).toMatchObject({ kind: 'dm', primary: 'dm', secondary: 'codex' })
  })
})

// ---------------------------------------------------------------------------------------------
// 2. Sidebar DOM rendering tests
// ---------------------------------------------------------------------------------------------

describe('overhauled sidebar render', () => {
  it('renders Home shortcut, activity-sorted top-8 repos with search & expand toggle, single collapsed Swarms section, folded Agent DMs, and zero red badges', () => {
    const s = makeState()
    s.inboxCounts = { stopped: 0, holding: 0, waiting: 2, sent: 0, new: 1, between: 0, quiet: 40 }
    const channels: UiChannelView[] = [
      { path: 'general', kind: 'chat', lastIndex: 50 },
      { path: 'announcements', kind: 'announcements', lastIndex: 10 },
      { path: 'decisions', kind: 'forum', lastIndex: 20 },
      { path: 'dm/andrew--codex', kind: 'dm', lastIndex: 60 },
      { path: 'dm/codex-chatui-1--codex-chatui-3', kind: 'dm', lastIndex: 70 },
      { path: 'dm/codex-chatui-2--codex-chatui-3', kind: 'dm', lastIndex: 65 },
    ]
    const projects: UiInboxProject[] = []
    for (let i = 1; i <= 12; i += 1) {
      const slug = `proj-${String(i).padStart(2, '0')}`
      channels.push(
        { path: `repos/${slug}/dev`, kind: 'forum', lastIndex: i * 10, threads: 3 },
        { path: `repos/${slug}/work`, kind: 'tasks', lastIndex: i * 10 + 1, threads: 5 },
      )
      projects.push({
        slug,
        name: slug,
        waiting: 0,
        unread: 0,
        threads: 8,
        lastAt: new Date(Date.UTC(2026, 11, 1, 10, i, 0)).toISOString(),
      })
    }
    for (let i = 1; i <= 14; i += 1) {
      channels.push(
        { path: `swarms/moa-${i}/general`, kind: 'chat', lastIndex: i },
        { path: `swarms/moa-${i}/work`, kind: 'tasks', lastIndex: i + 1 },
      )
    }
    s.flatChannels = channels
    s.inboxProjects = projects

    const { actions, calls } = fakeActions()
    const root = asNode(renderSidebar(s, actions))

    // Shortcuts: Home + Overview present
    const navButtons = root.byClass('cb-nav-item')
    expect(navButtons.some((b) => b.getAttribute('data-focus-key') === 'nav-Home')).toBe(true)
    expect(navButtons.some((b) => b.getAttribute('data-focus-key') === 'nav-Overview')).toBe(true)

    // Zero red badge classes anywhere
    expect(root.byClass('cb-badge-urgent')).toHaveLength(0)
    expect(UI_ASSETS['/assets/app.css']!.body).not.toMatch(/\.sb-count[^{]*\{[^}]*--danger/)

    // Repositories: sorted newest first, top 8 shown, inline search present, "Show all 12 repos" toggle present
    const repoButtons = root.byClass('sb-project')
    expect(repoButtons).toHaveLength(8)
    expect(repoButtons[0]!.getAttribute('data-repo-slug')).toBe('proj-12')
    expect(repoButtons[7]!.getAttribute('data-repo-slug')).toBe('proj-05')
    // Deterministic matching hue dot on each repo row
    expect(repoButtons[0]!.one('sb-repo-dot').getAttribute('data-repo-hue')).toBe(String(repoHueOf('proj-12')))

    const filterInput = root.one('sb-side-filter')
    filterInput.value = 'proj-01'
    filterInput.fire('input')
    expect(calls.some(([name, args]) => name === 'setSidebarRepoFilter' && args[0] === 'proj-01')).toBe(true)

    const toggleMore = root.all().find((n) => n.getAttribute('data-focus-key') === 'sidebar-repos-toggle')!
    expect(toggleMore.textContent).toContain('Show all 12 repos')
    toggleMore.click()
    expect(calls.some(([name]) => name === 'toggleSidebarReposExpanded')).toBe(true)

    // Swarms: ONE single collapsed Swarms section with count 14 (NOT 14 top-level sections!)
    const swarmSections = root.byClass('sb-swarms-section')
    expect(swarmSections).toHaveLength(1)
    expect(swarmSections[0]!.textContent).toContain('Swarms')
    expect(swarmSections[0]!.textContent).toContain('14')
    expect(root.byClass('sb-swarm-item')).toHaveLength(0) // collapsed by default!
    const swarmToggle = swarmSections[0]!.one('cb-cat-toggle')
    expect(swarmToggle.getAttribute('aria-expanded')).toBe('false')
    swarmToggle.click()
    expect(calls.some(([name, args]) => name === 'toggleGroupCollapse' && args[0] === 'swarms')).toBe(true)

    // DMs: primary DM shown directly, 2 worker DMs folded behind "Agent DMs (2)"
    const dmSec = root.one('sb-dm-section')
    expect(dmSec.textContent).toContain('codex')
    expect(dmSec.textContent).not.toContain('codex-chatui-1')
    const agentDmToggle = dmSec.one('sb-agent-dms-toggle')
    expect(agentDmToggle.textContent).toContain('Agent DMs (2)')
    agentDmToggle.click()
    expect(calls.some(([name]) => name === 'toggleSidebarAgentDms')).toBe(true)

    // Expanded states: show all repos, expand swarms, open agent DMs, and expand active repo inline channels
    s.sidebarReposExpanded = true
    s.collapsedGroups['swarms'] = false
    s.sidebarAgentDmsOpen = true
    s.projectFilter = 'proj-12'
    const expandedRoot = asNode(renderSidebar(s, actions))
    expect(expandedRoot.byClass('sb-project')).toHaveLength(12)
    expect(expandedRoot.all().find((n) => n.getAttribute('data-focus-key') === 'sidebar-repos-toggle')!.textContent).toContain('Show fewer')
    expect(expandedRoot.byClass('sb-swarm-item')).toHaveLength(14)
    expect(expandedRoot.one('sb-agent-dms-list').textContent).toContain('codex-chatui-1')
    expect(expandedRoot.byClass('sb-project-all')).toHaveLength(1)
    expect(expandedRoot.one('sb-repos-section').textContent).toContain('dev')
    expect(expandedRoot.one('sb-repos-section').textContent).toContain('work')
  })
})

// ---------------------------------------------------------------------------------------------
// 3. Home all-threads view DOM rendering tests
// ---------------------------------------------------------------------------------------------

describe('overhauled Home all-threads view render', () => {
  it('shows every thread immediately (zero hidden Quiet bucket), sorted by time by default with clickable repo pills', () => {
    const s = makeState()
    s.inboxRows = [
      makeRow({
        root: '10',
        channel: 'repos/hypestake/dev',
        title: 'Older urgent ask for @[local:user:andrew]',
        preview: 'Need decision on billing',
        section: 'stopped',
        lastAt: '2026-12-01T10:00:00.000Z',
        messages: 4,
        replies: 3,
      }),
      makeRow({
        root: '20',
        channel: 'repos/swarmboard/work',
        title: 'Newest quiet task thread',
        preview: 'Newest quiet task thread',
        section: 'quiet',
        taskState: 'ready',
        lastAt: '2026-12-01T12:00:00.000Z',
        messages: 1,
        replies: 0,
      }),
      makeRow({
        root: '30',
        channel: 'swarms/moa-2521/work',
        title: 'Swarm synthesis step',
        preview: 'Comparing drafts',
        section: 'between',
        taskState: 'completed',
        lastAt: '2026-12-01T11:00:00.000Z',
        messages: 2,
        replies: 1,
      }),
    ]
    s.inboxTotal = 3

    const { actions, calls } = fakeActions()
    const root = asNode(renderCollabInbox(s, actions))

    // Heading "Home" + total count pill
    expect(root.one('sb-list-head').textContent).toContain('Home')
    expect(root.one('sb-home-total').textContent).toBe('3 threads')

    // Segmented control: By time active by default
    const byTimeBtn = root.all().find((n) => n.getAttribute('data-focus-key') === 'home-mode-time')!
    const byRepoBtn = root.all().find((n) => n.getAttribute('data-focus-key') === 'home-mode-repo')!
    expect(byTimeBtn.getAttribute('aria-pressed')).toBe('true')
    expect(byRepoBtn.getAttribute('aria-pressed')).toBe('false')

    // ALL 3 threads (including quiet and between!) are immediately rendered, strictly ordered by time desc
    const renderedRows = root.byClass('sb-row')
    expect(renderedRows).toHaveLength(3)
    expect(renderedRows.map((r) => r.getAttribute('data-root'))).toEqual(['20', '30', '10'])

    // Row 1 (swarmboard · work): deterministic repo hue, task chip Ready
    const pill0 = renderedRows[0]!.one('sb-repo-pill')
    expect(pill0.textContent).toContain('swarmboard')
    expect(pill0.textContent).toContain('work')
    expect(pill0.getAttribute('data-repo-hue')).toBe(String(repoHueOf('swarmboard')))
    expect(renderedRows[0]!.one('sb-task-chip').textContent).toBe('Ready')

    // Row 3 (hypestake · dev): formatted canonical mention, Stopped badge, 3 replies
    expect(renderedRows[2]!.one('sb-row-title').textContent).toBe('Older urgent ask for @andrew')
    expect(renderedRows[2]!.one('sb-inbox-stopped').textContent).toBe('Stopped')
    expect(renderedRows[2]!.one('sb-row-replies').textContent).toContain('3')

    // Clicking repo pill filters Home to that repo WITHOUT opening the thread (stopPropagation)
    pill0.click()
    expect(calls).toEqual([['setProjectFilter', ['swarmboard']]])

    // Clicking the row itself opens the thread
    renderedRows[1]!.click()
    expect(calls.at(-1)).toEqual(['openInboxThread', ['swarms/moa-2521/work', '30']])

    // Needs you scope chip appears because row 10 is stopped
    const attnChip = root.all().find((n) => n.getAttribute('data-scope') === 'attention')!
    expect(attnChip.textContent).toBe('Needs you (1)')
    attnChip.click()
    expect(calls.at(-1)).toEqual(['setHomeScope', ['attention']])

    // Switching to By repo triggers setHomeGroupBy('repo')
    byRepoBtn.click()
    expect(calls.at(-1)).toEqual(['setHomeGroupBy', ['repo']])
  })

  it('groups threads by repo ordered newest-first in By repo mode, supports collapsing groups, search, and repo filter clear', () => {
    const s = makeState()
    s.homeGroupBy = 'repo'
    s.inboxRows = [
      makeRow({ root: '1', channel: 'repos/alpha/dev', title: 'Alpha oldest', lastAt: '2026-12-01T08:00:00.000Z' }),
      makeRow({ root: '2', channel: 'repos/beta/work', title: 'Beta newest', taskState: 'claimed', lastAt: '2026-12-01T12:00:00.000Z' }),
      makeRow({ root: '3', channel: 'repos/beta/dev', title: 'Beta earlier', lastAt: '2026-12-01T11:00:00.000Z' }),
      makeRow({ root: '4', channel: 'general', title: 'Global note', lastAt: '2026-12-01T09:00:00.000Z' }),
    ]
    s.inboxTotal = 4

    const { actions, calls } = fakeActions()
    const root = asNode(renderCollabInbox(s, actions))

    const groups = root.byClass('sb-repo-group')
    expect(groups.map((g) => g.getAttribute('data-repo-group'))).toEqual(['repo:beta', 'group:global', 'repo:alpha'])
    expect(groups[0]!.byClass('sb-row').map((r) => r.getAttribute('data-root'))).toEqual(['2', '3'])

    // Toggle collapse on first group
    groups[0]!.one('sb-repo-group-toggle').click()
    expect(calls.at(-1)).toEqual(['toggleRepoGroup', ['repo:beta']])

    // Quick Filter action on repo group sets projectFilter
    groups[0]!.one('sb-repo-group-open').click()
    expect(calls.at(-1)).toEqual(['setProjectFilter', ['beta']])

    // Collapsed group hides its rows
    s.collapsedRepoGroups['repo:beta'] = true
    const afterCollapse = asNode(renderCollabInbox(s, actions))
    expect(afterCollapse.byClass('sb-repo-group')[0]!.byClass('sb-row')).toHaveLength(0)

    // Client-side search filters rows and offers Reset filters when empty
    s.homeSearch = 'nonexistent-needle'
    const emptyFiltered = asNode(renderCollabInbox(s, actions))
    expect(emptyFiltered.byClass('sb-row')).toHaveLength(0)
    expect(emptyFiltered.textContent).toContain('No threads match')
    emptyFiltered.all().find((n) => n.tag === 'button' && n.textContent === 'Reset filters')!.click()
    expect(calls.some(([name, args]) => name === 'setHomeSearch' && args[0] === '')).toBe(true)
    expect(calls.some(([name, args]) => name === 'setHomeScope' && args[0] === 'all')).toBe(true)

    // Filtered to a single repo shows repo heading and × All repos clear button
    s.homeSearch = ''
    s.projectFilter = 'beta'
    const singleRepo = asNode(renderCollabInbox(s, actions))
    expect(singleRepo.one('sb-list-head').textContent).toContain('beta')
    const clearBtn = singleRepo.one('sb-home-clear-repo')
    clearBtn.click()
    expect(calls.at(-1)).toEqual(['setProjectFilter', [null]])
  })
})
