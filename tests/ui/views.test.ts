// Views slice: forum, thread, drawer, special views, modals. No browser here: pure helpers run directly, the
// scroll rule is asserted on the built CSS text, and the render functions run against a tiny fake DOM.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { UI_ASSETS } from '../../src/ui/bundle.ts'
import type { UiActions } from '../../src/ui/actions.ts'
import { renderRightDrawer } from '../../src/ui/components/drawer.ts'
import { fmBandKey, fmLogoId, fmPresenceFor, renderForumIndex } from '../../src/ui/components/forum.ts'
import { renderLiveChatFeed, renderThreadView, thMetaLine, thRecipientsLine } from '../../src/ui/components/thread.ts'
import {
  renderDecisionsView,
  renderHomeView,
  renderModal,
  renderPinnedView,
  renderToasts,
  VW_SETUP_LINE,
  VW_THREAD_KINDS,
  vwJoinPrompt,
  vwNormalizeRecipient,
  vwSplitRecipients,
  vwThreadProblem,
} from '../../src/ui/components/views.ts'
import { createInitialState, type UiState } from '../../src/ui/state.ts'
import type { UiAsk, UiMessageView, UiPresenceView, UiThreadSummaryView, UiThreadView } from '../../src/ui/types.ts'

// ---------------------------------------------------------------------------------------------
// Built CSS: the scroll rule of contract section 13
// ---------------------------------------------------------------------------------------------

interface CssRule {
  readonly selectors: readonly string[]
  readonly decls: ReadonlyMap<string, string>
  /** True inside @media / @container / @supports: those rules only refine the base rules. */
  readonly conditional: boolean
}

function parseCss(css: string, conditional = false): CssRule[] {
  const rules: CssRule[] = []
  let i = 0
  while (i < css.length) {
    const open = css.indexOf('{', i)
    if (open < 0) break
    const prelude = css.slice(i, open).trim()
    let depth = 1
    let j = open + 1
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth += 1
      else if (css[j] === '}') depth -= 1
      j += 1
    }
    const inner = css.slice(open + 1, j - 1)
    if (prelude.startsWith('@')) {
      if (/^@(media|container|supports|layer)/.test(prelude)) rules.push(...parseCss(inner, true))
    } else {
      const decls = new Map<string, string>()
      for (const d of inner.split(';')) {
        const k = d.indexOf(':')
        if (k > 0) decls.set(d.slice(0, k).trim(), d.slice(k + 1).trim())
      }
      rules.push({ selectors: prelude.split(',').map((x) => x.trim()), decls, conditional })
    }
    i = j
  }
  return rules
}

/** Every unconditional declaration the built CSS applies to exactly this selector, merged in source order. */
function declsFor(rules: readonly CssRule[], selector: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const r of rules) {
    if (r.conditional || !r.selectors.includes(selector)) continue
    for (const [k, v] of r.decls) out.set(k, v)
  }
  return out
}

describe('scroll rule on the built CSS (cards squeezed and clipped in forum, feed and thread views)', () => {
  const css = UI_ASSETS['/assets/app.css']!.body
  const rules = parseCss(css)
  const d = (sel: string): Map<string, string> => declsFor(rules, sel)
  const noShrink = (decl: Map<string, string>): boolean => decl.get('flex') === 'none' || decl.get('flex-shrink') === '0'

  it('keeps the old stylesheet gone and the new modules in', () => {
    expect(css).toContain('.sb-msg')
    expect(css).toContain('.cb-forum-band')
    expect(css).toContain('.cb-boot-logo')
  })

  it.each([
    '.cb-forum-scroll>*',
    '.cb-special-view>*',
    '.cb-posts-stream>*',
    '.cb-drawer-body>*',
    '.cb-modal>*',
    '.cb-modal-form>*',
    '.cb-composer-wrap>*',
  ])('%s cannot shrink', (selector) => {
    expect(noShrink(d(selector)), `${selector} => ${JSON.stringify([...d(selector)])}`).toBe(true)
  })

  it.each(['.cb-forum-band', '.cb-forum-footer', '.cb-panel-card', '.sb-msg', '.sb-msg-body>*', '.sb-msg>*', '.cb-band-rows>*'])(
    '%s cannot shrink',
    (selector) => {
      expect(noShrink(d(selector)), `${selector} => ${JSON.stringify([...d(selector)])}`).toBe(true)
    },
  )

  it('gives every flex ancestor of a scroll container min-height:0', () => {
    for (const sel of [
      '.cb-forum-view',
      '.cb-thread-view',
      '.cb-special-view',
      '.cb-forum-scroll',
      '.cb-posts-stream',
      '.cb-drawer',
      '.cb-drawer-body',
      '.cb-modal',
    ]) {
      expect(d(sel).get('min-height'), `${sel} min-height`).toBe('0')
    }
  })

  it('makes the scroll containers scroll and the views flex children, never height:100%', () => {
    for (const sel of ['.cb-forum-scroll', '.cb-special-view', '.cb-posts-stream', '.cb-drawer-body']) {
      expect(d(sel).get('overflow-y'), `${sel} overflow-y`).toBe('auto')
    }
    expect(d('.cb-modal').get('overflow-y')).toBe('auto')
    for (const sel of ['.cb-forum-view', '.cb-thread-view', '.cb-special-view']) {
      expect(d(sel).get('flex'), `${sel} flex`).toBe('1 1 0')
      expect(d(sel).get('height'), `${sel} height`).toBeUndefined()
    }
    for (const r of rules) {
      for (const sel of r.selectors) {
        if (/^\.(cb-forum|cb-thread-view|cb-special|cb-posts|cb-drawer|cb-modal|sb-msg)/.test(sel)) {
          expect(r.decls.get('height'), `${sel} height:100%`).not.toBe('100%')
        }
      }
    }
  })

  it('floats the message action row so it never takes room from a card', () => {
    const actions = d('.cb-post-actions')
    expect(actions.get('position')).toBe('absolute')
    expect(d('.sb-msg').get('position')).toBe('relative')
  })

  it('styles the message block from the design tokens', () => {
    expect(d('.sb-msg-mk').get('width')).toBe('24px')
    expect(d('.cb-author-name').get('font-size')).toBe('14px')
    expect(d('.cb-author-name').get('font-weight')).toBe('600')
    expect(d('.cb-band-header').get('height')).toBe('34px')
    expect(d('.cb-band-header').get('background')).toBe('var(--band)')
  })
})

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------

describe('new-thread helpers', () => {
  it('normalizes recipients to @handles and rejects everything else', () => {
    expect(vwNormalizeRecipient('claude')).toBe('@claude')
    expect(vwNormalizeRecipient(' @codex, ')).toBe('@codex')
    expect(vwNormalizeRecipient('@all-agents')).toBe('@all-agents')
    expect(vwNormalizeRecipient('@repos/x')).toBe('@repos/x')
    expect(vwNormalizeRecipient('')).toBeNull()
    expect(vwNormalizeRecipient('@')).toBeNull()
    expect(vwNormalizeRecipient('a b')).toBeNull()
    expect(vwNormalizeRecipient('<script>')).toBeNull()
  })

  it('splits a recipient string into unique handles', () => {
    expect(vwSplitRecipients('@a, @b c @a')).toEqual(['@a', '@b', '@c'])
    expect(vwSplitRecipients('')).toEqual([])
    expect(vwSplitRecipients('  ; ,')).toEqual([])
  })

  it('offers Message, Question and Brainstorm', () => {
    expect(VW_THREAD_KINDS.map((k) => k.label)).toEqual(['Message', 'Question', 'Brainstorm'])
  })

  it('requires a subject, and recipients for anything but a plain message', () => {
    expect(vwThreadProblem('message', [], '')).toBe('Add a subject.')
    expect(vwThreadProblem('message', [], 'Hello')).toBeNull()
    expect(vwThreadProblem('question', [], 'Hello')).toContain('recipient')
    expect(vwThreadProblem('brainstorm', ['@claude'], 'Ideas')).toBeNull()
  })
})

describe('connect dialog text', () => {
  it('gives the setup line and a join prompt that names the skill, inbox, claim and wait steps', () => {
    expect(VW_SETUP_LINE).toBe('swarmboard setup')
    const prompt = vwJoinPrompt()
    expect(prompt).toContain('~/.agents/skills/swarmboard/SKILL.md')
    expect(prompt).toContain('board_inbox')
    expect(prompt).toContain('swarmboard tasks claim')
    expect(prompt).toContain('board_wait')
    expect(prompt).toContain('board_ask')
  })
})

describe('thread and forum helpers', () => {
  it('writes the message meta line as "in <project> · to <recipients>"', () => {
    expect(thRecipientsLine(undefined)).toBe('')
    expect(thRecipientsLine({ to: ['claude', '@codex'] })).toBe('to @claude, @codex')
    expect(thMetaLine('repos/billing-svc/dev', undefined)).toBe('in billing-svc')
    expect(thMetaLine('repos/billing-svc/dev', { to: ['@claude'] })).toBe('in billing-svc · to @claude')
    expect(thMetaLine('decisions', undefined)).toBe('in decisions')
    expect(thMetaLine('dm/a--b', undefined)).toBe('in a direct message')
  })

  it('keys forum bands by channel and band, and resolves logos from profile or name', () => {
    expect(fmBandKey('work/x', 'sticky')).not.toBe(fmBandKey('work/x', 'active'))
    expect(fmBandKey('work/x', 'sticky')).not.toBe(fmBandKey('work/y', 'sticky'))
    expect(fmLogoId({ actor: 'local:user:a+claude-foo-1', profile: 'claude-foo-1' }, 'Claude Foo')).toBe('local:user:a+claude-foo-1')
    expect(fmLogoId({ actor: 'local:user:andrew', profile: null }, 'Andrew')).toBe('Andrew')
  })

  it('matches presence by agent id, then by short handle', () => {
    const p = (agent: string, profile: string | null, handle: string): UiPresenceView => ({
      agent,
      principal: 'p',
      profile,
      handle,
      harness: 'codex',
      model: null,
      status: 'active',
      channel: null,
      taskId: null,
      note: null,
      updatedAt: '',
      expiresAt: '',
    })
    const list = [p('x1', 'codex-1', 'local/codex-1')]
    expect(fmPresenceFor('x1', 'whatever', list)?.harness).toBe('codex')
    expect(fmPresenceFor('other', 'proj/codex-1', list)?.harness).toBe('codex')
    expect(fmPresenceFor('other', 'nobody', list)).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------
// Render smoke tests against a minimal fake DOM
// ---------------------------------------------------------------------------------------------

class FNode {
  children: FNode[] = []
  parent: FNode | null = null
  attrs = new Map<string, string>()
  listeners = new Map<string, ((ev: unknown) => void)[]>()
  className = ''
  hidden = false
  inert = false
  disabled = false
  selected = false
  style: Record<string, unknown> = { setProperty: () => undefined }
  private text = ''
  private val: string | null = null
  readonly tag: string
  readonly ns: string | undefined
  constructor(tag: string, ns?: string) {
    this.tag = tag
    this.ns = ns
  }
  /** Like the DOM: a select reports its selected (else first) option until a value is set. */
  get value(): string {
    if (this.val !== null) return this.val
    if (this.tag === 'select') {
      const opts = this.children.filter((c) => c.tag === 'option')
      const chosen = opts.find((o) => o.selected) ?? opts[0]
      return chosen?.getAttribute('value') ?? ''
    }
    return ''
  }
  set value(v: string) {
    this.val = v
  }
  get childNodes(): FNode[] {
    return this.children
  }
  get firstChild(): FNode | null {
    return this.children[0] ?? null
  }
  get lastElementChild(): FNode | null {
    return this.children[this.children.length - 1] ?? null
  }
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join('')
  }
  set textContent(v: string) {
    this.children = []
    this.text = v
  }
  appendChild(c: FNode): FNode {
    c.parent = this
    this.children.push(c)
    return c
  }
  removeChild(c: FNode): FNode {
    this.children = this.children.filter((x) => x !== c)
    return c
  }
  prepend(...nodes: FNode[]): void {
    this.children.unshift(...nodes)
  }
  append(...nodes: FNode[]): void {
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
    for (const fn of this.listeners.get(type) ?? []) fn({ preventDefault: () => undefined, stopPropagation: () => undefined, target: this, ...ev })
  }
  click(): void {
    this.fire('click')
  }
  focus(): void {}
  setSelectionRange(): void {}
  get selectionStart(): number {
    return this.value.length
  }
  classes(): string[] {
    return this.className.split(/\s+/).filter(Boolean)
  }
  all(): FNode[] {
    return [this, ...this.children.flatMap((c) => c.all())]
  }
  byClass(cls: string): FNode[] {
    return this.all().filter((n) => n.classes().includes(cls))
  }
  one(cls: string): FNode {
    const found = this.byClass(cls)[0]
    if (!found) throw new Error(`no .${cls} under <${this.tag} class="${this.className}">`)
    return found
  }
  buttons(label: string): FNode[] {
    return this.all().filter((n) => n.tag === 'button' && n.textContent.trim() === label)
  }
}

const doc = {
  createElement: (tag: string) => new FNode(tag),
  createElementNS: (ns: string, tag: string) => new FNode(tag, ns),
  createTextNode: (text: string) => {
    const n = new FNode('#text')
    n.textContent = text
    return n
  },
  createDocumentFragment: () => new FNode('#fragment'),
}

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

const AUTHOR = { actor: 'local:user:a+claude-foo-1', principal: 'local:user:a', profile: 'claude-foo-1' }

function message(id: string, extra: Partial<UiMessageView> = {}): UiMessageView {
  return {
    id,
    channel: 'repos/billing-svc/dev',
    text: `Message ${id}\n\nBody of ${id}`,
    re: null,
    replyTo: null,
    thread: '1',
    labels: {},
    reactions: {},
    by: AUTHOR,
    createdAt: '2026-11-28T10:00:00.000Z',
    editedAt: null,
    deleted: false,
    revision: 1,
    author: { kind: 'agent', handle: 'claude-foo-1', name: 'Claude Foo', avatar: null },
    blocks: [],
    ...extra,
  }
}

const ASK: UiAsk = {
  id: '2',
  kind: 'question',
  by: AUTHOR,
  to: ['@codex'],
  state: 'open',
  stale: false,
  stopped: null,
  holds: [],
  decision: false,
  quorum: 1,
  questions: [{ key: 'q1', prompt: 'Which way?', kind: 'single', options: [{ label: 'Retry' }, { label: 'Abort' }], answers: [] }],
  responders: 0,
  declined: 0,
  closedAt: null,
  waitingOnViewer: false,
  viewerAnswered: false,
  viewerMayDecide: true,
}

function summary(m: UiMessageView, replies = 0): UiThreadSummaryView {
  return { message: m, replies, last: null, participants: [AUTHOR.actor] }
}

function baseState(): UiState {
  const s = createInitialState()
  s.me = {
    actor: 'local:user:andrew',
    principal: 'local:user:andrew',
    handle: 'andrew',
    kind: 'person',
    can: { '*': ['post', 'manage'] },
  } as unknown as UiState['me']
  return s
}

const realDocument = (globalThis as { document?: unknown }).document
beforeAll(() => {
  ;(globalThis as { document?: unknown }).document = doc
})
afterAll(() => {
  ;(globalThis as { document?: unknown }).document = realDocument
})

const asNode = (e: unknown): FNode => e as FNode

describe('forum index render', () => {
  it('renders collapsible rounded bands with logos, inside one scroll container', () => {
    const s = baseState()
    const pinned = summary(message('10'), 2)
    s.channelThreads = [
      { ...summary(message('9', { task: { state: 'ready' } as UiMessageView['task'] }), 3), pin: undefined },
      { ...pinned, pin: { scope: 'channel', note: 'read me', pinnedBy: 'x', pinnedAt: '2026-11-28T10:00:00.000Z' } },
      { ...summary(message('8'), 0), pin: { scope: 'announcement', note: null, pinnedBy: 'x', pinnedAt: '2026-11-28T10:00:00.000Z' } },
    ]
    const { actions, calls } = fakeActions()
    const root = asNode(renderForumIndex('repos/billing-svc/dev', s, actions))
    expect(root.classes()).toContain('cb-forum-view')
    const scroll = root.one('cb-forum-scroll')
    const bands = scroll.children.filter((c) => c.classes().includes('cb-forum-band'))
    expect(bands.length).toBe(3)
    for (const band of bands) {
      const head = band.children[0]!
      expect(head.classes()).toContain('cb-band-header')
      expect(head.getAttribute('aria-expanded')).toBe('true')
    }
    expect(scroll.byClass('cb-thread-row').length).toBe(3)
    expect(scroll.byClass('sb-mk').length).toBeGreaterThan(0)
    expect(scroll.byClass('cb-avatar').length).toBe(0)
    // the header toggles the band through the shared collapse action
    bands[0]!.children[0]!.click()
    expect(calls.some(([n]) => n === 'toggleGroupCollapse')).toBe(true)
    // the footer is a scroll child too, not a sibling outside it
    expect(scroll.children[scroll.children.length - 1]!.classes()).toContain('cb-forum-footer')
  })

  it('hides the rows of a collapsed band and marks the header', () => {
    const s = baseState()
    s.channelThreads = [summary(message('9'), 1)]
    s.collapsedGroups[fmBandKey('repos/billing-svc/dev', 'active')] = true
    const { actions } = fakeActions()
    const root = asNode(renderForumIndex('repos/billing-svc/dev', s, actions))
    expect(root.byClass('cb-thread-row').length).toBe(0)
    expect(root.one('cb-band-header').getAttribute('aria-expanded')).toBe('false')
  })
})

describe('thread view render', () => {
  function thread(extra: Partial<UiMessageView> = {}, replies: UiMessageView[] = []): UiThreadView {
    return { message: message('1', extra), replies, cursor: '' }
  }

  it('renders Plannotator-style message blocks: 24px logo, name, meta line, time, body', () => {
    const s = baseState()
    s.activeThread = thread({ ask: { ...ASK } }, [message('3', { re: '1' })])
    const { actions } = fakeActions()
    const root = asNode(renderThreadView(s, actions))
    expect(root.classes()).toContain('cb-thread-view')
    const stream = root.one('cb-posts-stream')
    const blocks = stream.children.filter((c) => c.classes().includes('sb-msg'))
    expect(blocks.length).toBe(2)
    const head = blocks[0]!.one('sb-msg-head')
    expect(head.one('sb-mk').style['width']).toBe('24px')
    expect(head.one('sb-msg-meta').textContent).toBe('in billing-svc · to @codex')
    expect(head.byClass('cb-post-time').length).toBe(1)
    expect(head.byClass('cb-post-actions').length).toBe(1)
    expect(blocks[0]!.one('sb-msg-body').byClass('cb-post-body').length).toBe(1)
  })

  it('shows the ask card under the body when the message carries an ask', () => {
    const s = baseState()
    s.activeThread = thread({ ask: { ...ASK } })
    const { actions } = fakeActions()
    const root = asNode(renderThreadView(s, actions))
    const body = root.one('sb-msg-body')
    expect(body.byClass('sb-q').length).toBeGreaterThan(0)
  })

  it('shows attachment tiles and raw download links', () => {
    const s = baseState()
    s.activeThread = thread({
      artifacts: [
        { id: 'art1', name: 'plan.md', title: null, kind: 'markdown', version: 1, headVersion: 1, editedSinceSent: false, size: 10, mediaType: 'text/markdown', annotations: 0 },
      ],
      attachments: [{ id: 'att1', name: 'log.txt', type: 'text/plain', size: 2048 }],
    })
    const { actions } = fakeActions()
    const root = asNode(renderThreadView(s, actions))
    expect(root.byClass('sb-atts').length).toBe(1)
    const chip = root.one('cb-file-chip')
    expect(chip.getAttribute('download')).toBe('log.txt')
    expect(chip.getAttribute('href')).toBe('/api/board/attachments/att1')
  })

  it('uses the draft foot for a thread that carries artifacts, the plain composer otherwise', () => {
    const s = baseState()
    const { actions } = fakeActions()
    s.activeThread = thread()
    const plain = asNode(renderThreadView(s, actions))
    expect(plain.byClass('cb-composer-wrap').length).toBe(1)
    expect(plain.byClass('sb-pane-foot').length).toBe(0)

    s.activeThread = thread({
      artifacts: [
        { id: 'art1', name: 'plan.md', title: null, kind: 'markdown', version: 1, headVersion: 1, editedSinceSent: false, size: 10, mediaType: 'text/markdown', annotations: 0 },
      ],
    })
    const withFoot = asNode(renderThreadView(s, actions))
    expect(withFoot.byClass('sb-pane-foot').length).toBe(1)
    expect(withFoot.byClass('cb-composer-wrap').length).toBe(0)
    // the foot sits after the scroller, as a sibling, never inside it
    expect(withFoot.children[withFoot.children.length - 1]!.classes()).toContain('sb-pane-foot')
  })

  it('keeps the task lifecycle bar and actions', () => {
    const s = baseState()
    s.activeThread = thread({ task: { state: 'ready', owner: 'local:user:a', by: 'x' } as unknown as UiMessageView['task'] })
    const { actions, calls } = fakeActions()
    const root = asNode(renderThreadView(s, actions))
    const bar = root.one('cb-task-bar')
    bar.buttons('Claim')[0]!.click()
    expect(calls.some(([n, a]) => n === 'claimTask' && a[0] === '1')).toBe(true)
    expect(bar.buttons('Block').length).toBe(1)
  })

  it('renders the chat feed with the same message blocks and the plain composer', () => {
    const s = baseState()
    s.channelMessages = [message('5'), message('6')]
    const { actions } = fakeActions()
    const root = asNode(renderLiveChatFeed('repos/billing-svc/dev', s, actions))
    expect(root.byClass('sb-msg').length).toBe(2)
    expect(root.byClass('cb-composer-wrap').length).toBe(1)
  })

  it('wires reactions and the react picker', () => {
    const s = baseState()
    s.activeThread = thread({ reactions: { '+1': ['local:user:andrew'] } })
    s.reactPickerMessageId = '1'
    const { actions, calls } = fakeActions()
    const root = asNode(renderThreadView(s, actions))
    expect(root.byClass('cb-react-chip').length).toBe(1)
    expect(root.byClass('cb-react-opt').length).toBeGreaterThan(0)
    root.one('cb-react-chip').click()
    expect(calls.some(([n]) => n === 'toggleReaction')).toBe(true)
  })
})

describe('drawer and special views render', () => {
  it('renders the tasks drawer with an owned scroll body', () => {
    const s = baseState()
    s.drawerOpen = true
    s.drawerTab = 'tasks'
    const { actions } = fakeActions()
    const root = asNode(renderRightDrawer(s, actions))
    expect(root.classes()).toContain('is-open')
    expect(root.byClass('cb-drawer-body').length).toBe(1)
    expect(root.byClass('cb-drawer-tab').length).toBe(5)
  })

  it('shows presence logos in the People tab', () => {
    const s = baseState()
    s.drawerOpen = true
    s.drawerTab = 'room'
    s.presence = [
      { agent: 'a1', principal: 'p', profile: 'codex-1', handle: 'x/codex-1', harness: 'codex', model: null, status: 'active', channel: null, taskId: null, note: null, updatedAt: '', expiresAt: '' },
    ]
    const { actions } = fakeActions()
    const root = asNode(renderRightDrawer(s, actions))
    expect(root.byClass('sb-mk').length).toBe(1)
    expect(root.byClass('cb-avatar').length).toBe(0)
  })

  it('renders Overview with a connect button, and Saved posts', () => {
    const s = baseState()
    const { actions, calls } = fakeActions()
    const home = asNode(renderHomeView(s, actions))
    expect(home.classes()).toContain('cb-special-view')
    home.buttons('Connect an agent')[0]!.click()
    expect(calls.find(([n]) => n === 'openModal')?.[1][0]).toEqual({ kind: 'connect' })
    const saved = asNode(renderPinnedView(s, actions))
    expect(saved.one('cb-view-head').textContent).toContain('Saved posts')
  })

  it('renders the recorded decisions panel above the decision threads', () => {
    const s = baseState()
    const { actions } = fakeActions()
    const root = asNode(renderDecisionsView(s, actions))
    expect(root.classes()).toContain('cb-special-view')
    expect(root.children[0]!.classes()).toContain('sb-view')
    expect(root.byClass('cb-panel-card').length).toBe(2)
  })

  it('renders toasts', () => {
    const s = baseState()
    s.toasts = [{ id: 1, tone: 'success', title: 'Posted' } as UiState['toasts'][number]]
    const { actions } = fakeActions()
    expect(asNode(renderToasts(s, actions)).byClass('cb-toast').length).toBe(1)
  })
})

describe('modals', () => {
  it('extends the new-thread dialog with kind, To, attach and the extended post input', () => {
    const s = baseState()
    s.groups = []
    s.presence = [
      { agent: 'a1', principal: 'p', profile: 'codex-1', handle: 'x/codex-1', harness: 'codex', model: null, status: 'active', channel: null, taskId: null, note: null, updatedAt: '', expiresAt: '' },
    ]
    s.pendingArtifacts = [{ id: 'pa1', name: 'notes.md', kind: 'markdown', version: 1 }]
    const { actions, calls } = fakeActions()
    const modal = { kind: 'new-thread', channel: 'repos/billing-svc/dev' } as const
    const root = asNode(renderModal(modal, s, actions))
    expect(root.one('cb-modal').classes()).toContain('cb-modal-new-thread')

    // kind choice
    const seg = root.one('cb-seg')
    expect(seg.byClass('cb-seg-btn').map((b) => b.textContent)).toEqual(['Message', 'Question', 'Brainstorm'])

    // the pending file shows as a removable chip
    const chip = root.one('cb-file-pending')
    expect(chip.textContent).toContain('notes.md')
    chip.one('cb-tag-remove').click()
    expect(calls.some(([n, a]) => n === 'removePendingArtifact' && a[0] === 'pa1')).toBe(true)

    // To field: autocomplete suggests presence handles, picking one adds a chip
    const toInput = root.one('cb-to-input')
    toInput.value = 'cod'
    toInput.fire('input')
    const pop = root.one('cb-autocomplete')
    expect(pop.hidden).toBe(false)
    const item = pop.byClass('cb-ac-item')[0]!
    expect(item.textContent).toContain('@codex-1')
    item.fire('mousedown')
    expect(root.one('cb-to-chips').textContent).toContain('@codex-1')

    // Question + a subject posts through postNewThread with `to` and `kind`
    seg.byClass('cb-seg-btn')[1]!.click()
    const title = root.one('cb-input-title')
    title.value = 'Which way?'
    title.fire('input')
    root.one('cb-modal-form').fire('submit')
    const post = calls.find(([n]) => n === 'postNewThread')
    expect(post).toBeDefined()
    expect(post![1][0]).toMatchObject({ channel: 'repos/billing-svc/dev', title: 'Which way?', to: ['@codex-1'], kind: 'question', tags: [] })
  })

  it('refuses a question without recipients and shows why', () => {
    const s = baseState()
    const { actions, calls } = fakeActions()
    const modal = { kind: 'new-thread', channel: 'decisions' } as const
    const root = asNode(renderModal(modal, s, actions))
    root.one('cb-seg').byClass('cb-seg-btn')[1]!.click()
    const title = root.one('cb-input-title')
    title.value = 'Ship it?'
    title.fire('input')
    root.one('cb-modal-form').fire('submit')
    expect(calls.some(([n]) => n === 'postNewThread')).toBe(false)
    expect(root.one('cb-form-error').textContent).toContain('recipient')
  })

  it('posts a plain message without recipients and keeps the draft across a re-render of the same modal', () => {
    const s = baseState()
    const { actions, calls } = fakeActions()
    const modal = { kind: 'new-thread', channel: 'decisions' } as const
    const first = asNode(renderModal(modal, s, actions))
    const title = first.one('cb-input-title')
    title.value = 'Draft survives'
    title.fire('input')
    // an upload finishing re-renders the same modal object
    const second = asNode(renderModal(modal, s, actions))
    expect(second.one('cb-input-title').value).toBe('Draft survives')
    second.one('cb-modal-form').fire('submit')
    const post = calls.find(([n]) => n === 'postNewThread')
    expect(post![1][0]).toMatchObject({ title: 'Draft survives', kind: 'message' })
    expect((post![1][0] as { to?: unknown }).to).toBeUndefined()
    // a freshly opened modal starts empty
    const fresh = asNode(renderModal({ kind: 'new-thread', channel: 'decisions' }, s, actions))
    expect(fresh.one('cb-input-title').value).toBe('')
  })

  it('attaches files through actions.attachFile for the chosen channel', () => {
    const s = baseState()
    const { actions, calls } = fakeActions()
    const root = asNode(renderModal({ kind: 'new-thread', channel: 'decisions' }, s, actions))
    expect(root.buttons('Attach file').length).toBe(1)
    const fileInput = root.all().find((n) => n.tag === 'input' && n.getAttribute('type') === 'file')!
    const file = { name: 'a.md' }
    ;(fileInput as unknown as { files: unknown[] }).files = [file]
    fileInput.fire('change')
    const attach = calls.find(([n]) => n === 'attachFile')
    expect(attach![1][0]).toBe(file)
    expect(attach![1][1]).toBe('decisions')
  })

  it('renders the connect dialog with the setup line, the join prompt and copy buttons', () => {
    const s = baseState()
    const { actions } = fakeActions()
    const root = asNode(renderModal({ kind: 'connect' }, s, actions))
    expect(root.one('cb-modal').classes()).toContain('cb-modal-connect')
    expect(root.one('cb-connect-cmd').textContent).toContain('swarmboard setup')
    const prompt = root.one('cb-connect-prompt')
    expect(prompt.value).toBe(vwJoinPrompt())
    expect(root.buttons('Copy').length + root.buttons('Copy prompt').length).toBe(2)
  })

  it('keeps the other dialogs: search, flag, feedback, new task, block task, groups', () => {
    const s = baseState()
    const { actions } = fakeActions()
    const m = message('1')
    for (const modal of [
      { kind: 'search' },
      { kind: 'flag', message: m },
      { kind: 'feedback' },
      { kind: 'new-task', channel: 'work/x' },
      { kind: 'block-task', taskId: '1' },
      { kind: 'new-group' },
      { kind: 'new-channel' },
      { kind: 'new-dm' },
    ] as const) {
      const root = asNode(renderModal(modal, s, actions))
      expect(root.byClass('cb-modal-head').length, modal.kind).toBe(1)
      expect(root.byClass('cb-modal-form').length, modal.kind).toBe(1)
    }
  })
})
