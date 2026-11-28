// Render smoke tests for the ask cards, attachment tiles and composer foot against a tiny fake DOM
// (the unit environment is node; the real DOM is covered by the browser).
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { akRenderAsk, akRenderResponse } from '../../src/ui/components/asks.ts'
import { atRenderArtifacts, atRenderChip } from '../../src/ui/components/attachments.ts'
import { cpRenderDecisionsPanel, cpRenderDraftsView, cpRenderReplyFoot } from '../../src/ui/components/composer.ts'
import type { UiState } from '../../src/ui/state.ts'
import type { UiActions } from '../../src/ui/actions.ts'
import type { UiAsk, UiDraft, UiMessageView, UiThreadView } from '../../src/ui/types.ts'

class FNode {
  childNodes: FNode[] = []
  parentNode: FNode | null = null
  attrs = new Map<string, string>()
  listeners = new Map<string, ((ev: unknown) => void)[]>()
  hidden = false
  value = ''
  style: Record<string, string> = {}
  data = ''
  files: unknown[] = []
  tag: string
  constructor(tag: string) {
    this.tag = tag
  }
  get className(): string {
    return this.attrs.get('class') ?? ''
  }
  set className(v: string) {
    this.attrs.set('class', v)
  }
  get classList(): { add: (c: string) => void; contains: (c: string) => boolean } {
    return {
      add: (c) => {
        if (!this.className.split(' ').includes(c)) this.className = `${this.className} ${c}`.trim()
      },
      contains: (c) => this.className.split(' ').includes(c),
    }
  }
  get firstChild(): FNode | null {
    return this.childNodes[0] ?? null
  }
  get parentElement(): FNode | null {
    return this.parentNode
  }
  get textContent(): string {
    return this.tag === '#text' ? this.data : this.childNodes.map((c) => c.textContent).join('')
  }
  set textContent(v: string) {
    this.childNodes = []
    const t = new FNode('#text')
    t.data = v
    this.appendChild(t)
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v)
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null
  }
  appendChild(c: FNode): FNode {
    c.parentNode = this
    this.childNodes.push(c)
    return c
  }
  removeChild(c: FNode): FNode {
    this.childNodes = this.childNodes.filter((x) => x !== c)
    c.parentNode = null
    return c
  }
  replaceChild(n: FNode, o: FNode): void {
    this.childNodes = this.childNodes.map((x) => (x === o ? n : x))
    n.parentNode = this
    o.parentNode = null
  }
  addEventListener(t: string, fn: (ev: unknown) => void): void {
    this.listeners.set(t, [...(this.listeners.get(t) ?? []), fn])
  }
  fire(t: string, ev: Record<string, unknown> = {}): void {
    for (const fn of this.listeners.get(t) ?? []) fn({ preventDefault() {}, stopPropagation() {}, ...ev })
  }
  focus(): void {}
  click(): void {
    this.fire('click')
  }
  all(): FNode[] {
    return this.childNodes.flatMap((c) => [c, ...c.all()])
  }
  byClass(cls: string): FNode[] {
    return this.all().filter((n) => n.className.split(' ').includes(cls))
  }
  querySelector(sel: string): FNode | null {
    return sel.startsWith('.') ? (this.byClass(sel.slice(1))[0] ?? null) : null
  }
  text(): string {
    return this.textContent
  }
  button(label: string): FNode {
    const b = this.all().find((n) => n.tag === 'button' && n.textContent === label)
    if (!b) throw new Error(`no button "${label}"`)
    return b
  }
}

const g = globalThis as unknown as { document?: unknown; navigator?: unknown }
let savedDoc: unknown
beforeAll(() => {
  savedDoc = g.document
  g.document = {
    createElement: (t: string) => new FNode(t),
    createElementNS: (_ns: string, t: string) => new FNode(t),
    createTextNode: (s: string) => {
      const n = new FNode('#text')
      n.data = s
      return n
    },
  }
})
afterAll(() => {
  g.document = savedDoc
})

const by = (actor: string, principal = 'p1') => ({ actor, principal, profile: null })
interface Call {
  readonly name: string
  readonly args: unknown[]
}
function recorder(): { actions: UiActions; calls: Call[] } {
  const calls: Call[] = []
  const actions = new Proxy({}, { get: (_t, name: string) => (...args: unknown[]) => { calls.push({ name, args }); return Promise.resolve() } }) as unknown as UiActions
  return { actions, calls }
}
function stateOf(over: Partial<UiState> = {}): UiState {
  return {
    me: { actor: 'person1', principal: 'p1', kind: 'person', handle: 'andrew', name: 'Andrew', avatar: null, profile: null, can: {} },
    drafts: {},
    presence: [],
    actors: [],
    activeThread: null,
    channelMessages: [],
    pendingArtifacts: [],
    inboxRows: [],
    decisions: [],
    ...over,
  } as unknown as UiState
}
const baseAsk = (over: Partial<UiAsk> = {}): UiAsk => ({
  id: '12',
  kind: 'question',
  by: by('claude-foo-1'),
  to: ['@codex'],
  state: 'open',
  stale: false,
  stopped: 'cannot continue without a retry policy',
  holds: ['12', '14'],
  decision: true,
  quorum: 1,
  questions: [
    {
      key: 'q1',
      prompt: 'Which way?',
      detail: 'Pick one.',
      kind: 'single',
      allowOther: true,
      options: [
        { label: 'Retry', detail: 'Same key', recommended: true, why: 'it is idempotent' },
        { label: 'Fail fast' },
      ],
      answers: [{ by: by('codex-c1b0-1', 'p2'), selected: ['Fail fast'], at: '2026-11-28T10:00:00.000Z' }],
    },
    { key: 'q2', prompt: 'Which pictures?', kind: 'multi', options: [{ label: 'A', image: { artifact: 'art_aaaaaaaaaaaaaaaaaaaaaa', version: 2 } }, { label: 'B', image: { artifact: 'art_bbbbbbbbbbbbbbbbbbbbbb' } }], answers: [] },
  ],
  responders: 1,
  declined: 0,
  closedAt: null,
  waitingOnViewer: false,
  viewerAnswered: false,
  viewerMayDecide: true,
  ...over,
})
const art = (id: string, kind: 'html' | 'image' | 'markdown' | 'review', extra = {}) => ({
  id, name: `${id}.x`, title: null, kind, version: 2, headVersion: 3, editedSinceSent: false, size: 1, mediaType: 'x', annotations: 0, ...extra,
})
function msgOf(id: string, extra: Partial<UiMessageView> = {}): UiMessageView {
  return { id, channel: 'repos/billing-svc/dev', text: '', re: null, replyTo: null, thread: '1', labels: {}, reactions: {}, by: by('claude-foo-1'), createdAt: '2026-11-28T10:00:00.000Z', editedAt: null, deleted: false, revision: 1, author: null, blocks: [], ...extra }
}

describe('akRenderAsk', () => {
  it('renders the banner, both cards, tags, holds, why, chips and the step-in note', () => {
    const { actions } = recorder()
    const msg = msgOf('12', { ask: baseAsk(), artifacts: [art('art_aaaaaaaaaaaaaaaaaaaaaa', 'html'), art('art_bbbbbbbbbbbbbbbbbbbbbb', 'image')] })
    const root = akRenderAsk(msg, stateOf(), actions) as unknown as FNode
    const text = root.text()
    expect(text).toContain('Stopped cannot continue without a retry policy')
    expect(text).toContain('QUESTION 1 OF 2')
    expect(text).toContain('QUESTION 2 OF 2 · PICK ANY')
    expect(text).toContain('Records a decision')
    expect(text).toContain('Holds up: #12, #14')
    expect(text).toContain('Recommended')
    expect(text).toContain('Why Retry: it is idempotent')
    expect(text).toContain('Step in: your answer decides only for your own agents.')
    expect(text).toContain('No answer yet')
    expect(root.byClass('sb-ak-chip').length).toBe(1)
    expect(root.byClass('sb-q').length).toBe(2)
    // no Decline for a non-recipient; the owner of the asking agent may withdraw
    expect(() => root.button('Decline')).toThrow()
    expect(root.button('Withdraw')).toBeTruthy()
  })

  it('renders html options as a sandboxed, inert, scaled iframe (sandbox set before src) and image options as <img>', () => {
    const { actions, calls } = recorder()
    const msg = msgOf('12', { ask: baseAsk(), artifacts: [art('art_aaaaaaaaaaaaaaaaaaaaaa', 'html')] })
    const root = akRenderAsk(msg, stateOf(), actions) as unknown as FNode
    const frame = root.all().find((n) => n.tag === 'iframe')!
    const order = [...frame.attrs.keys()]
    expect(frame.getAttribute('sandbox')).toBe('')
    expect(order.indexOf('sandbox')).toBeLessThan(order.indexOf('src'))
    expect(frame.getAttribute('src')).toBe('/api/v2/artifacts/art_aaaaaaaaaaaaaaaaaaaaaa/raw?v=2')
    expect(frame.getAttribute('tabindex')).toBe('-1')
    expect(frame.getAttribute('aria-hidden')).toBe('true')
    const img = root.all().find((n) => n.tag === 'img')!
    expect(img.getAttribute('src')).toBe('/api/v2/artifacts/art_bbbbbbbbbbbbbbbbbbbbbb/raw')
    // zoom opens the artifact full screen
    root.byClass('sb-ak-zoom')[0]!.click()
    expect(calls.at(-1)).toEqual({ name: 'openArtifact', args: [{ artifactId: 'art_aaaaaaaaaaaaaaaaaaaaaa', version: 2, mode: 'full', target: null }] })
  })

  it('picking writes to the draft with the ask as target, nothing is sent', () => {
    const { actions, calls } = recorder()
    const msg = msgOf('12', { ask: baseAsk() })
    const root = akRenderAsk(msg, stateOf(), actions) as unknown as FNode
    const radio = root.all().find((n) => n.tag === 'input' && n.getAttribute('value') === 'Retry')!
    radio.fire('change')
    expect(calls).toEqual([{ name: 'setDraftAnswer', args: [{ re: '12', root: '1', channel: 'repos/billing-svc/dev' }, { question: 'q1', selected: ['Retry'] }] }])
    root.button('Skip').click()
    expect(calls.at(-1)?.name).toBe('setDraftAnswer')
  })

  it('shows the draft pick as picked and not sent, and the sent answer as sent', () => {
    const { actions } = recorder()
    const draft: UiDraft = { re: '12', root: '1', channel: 'c', updatedAt: '2026-11-28T10:51:00.000Z', body: { answers: [{ question: 'q1', selected: ['Retry'] }] }, counts: { picks: 1, annotations: 0, words: false } }
    const ask = baseAsk()
    const withMine = { ...ask, questions: [{ ...ask.questions[0]!, answers: [...ask.questions[0]!.answers, { by: by('person1'), selected: ['Retry'], at: '2026-11-28T10:52:00.000Z' }] }, ask.questions[1]!] }
    const root = akRenderAsk(msgOf('12', { ask: withMine }), stateOf({ drafts: { '12': draft } }), actions) as unknown as FNode
    expect(root.text()).toMatch(/Picked .*, not sent/)
    expect(root.byClass('is-picked').length).toBeGreaterThan(0)
    const sentRoot = akRenderAsk(msgOf('12', { ask: withMine }), stateOf(), actions) as unknown as FNode
    expect(sentRoot.text()).toMatch(/Sent /)
    expect(sentRoot.all().filter((n) => n.className.includes('sb-opt') && n.className.includes('is-sent')).length).toBe(1)
  })

  it('is read-only without viewerMayDecide, offers Decline to waiting recipients, and hides fyi', () => {
    const { actions, calls } = recorder()
    const ro = akRenderAsk(msgOf('12', { ask: baseAsk({ viewerMayDecide: false }) }), stateOf(), actions) as unknown as FNode
    expect(ro.all().filter((n) => n.tag === 'input').every((n) => n.attrs.has('disabled'))).toBe(true)
    expect(() => ro.button('Skip')).toThrow()
    const waiting = akRenderAsk(msgOf('12', { ask: baseAsk({ waitingOnViewer: true, viewerMayDecide: true }), by: by('claude-foo-1', 'p9') }), stateOf(), actions) as unknown as FNode
    waiting.button('Decline').click()
    expect(calls.at(-1)).toEqual({ name: 'declineAsk', args: ['12'] })
    expect(akRenderAsk(msgOf('12', { ask: baseAsk({ kind: 'fyi', questions: [], stopped: null }) }), stateOf(), actions)).toBeNull()
    expect(akRenderAsk(msgOf('12'), stateOf(), actions)).toBeNull()
  })
})

describe('akRenderResponse', () => {
  it('summarises answers, annotations, verdict and the override and uncounted notes', () => {
    const { actions, calls } = recorder()
    const askMsg = msgOf('12', { ask: baseAsk() })
    const resp = msgOf('20', {
      response: { ask: '12', verdict: 'changes', counted: false, overrides: true, byKind: 'person', assurance: 'local_unverified', answers: [{ question: 'q1', selected: ['Retry'], note: 'ok' }], annotations: 3 },
    })
    const state = stateOf({ activeThread: { message: msgOf('1', { artifacts: [art('art_cccccccccccccccccccccc', 'markdown', { annotations: 3 })] }), replies: [askMsg, resp], cursor: '0' } as UiThreadView })
    const root = akRenderResponse(resp, state, actions) as unknown as FNode
    const text = root.text()
    expect(text).toContain('Which way?: Retry')
    expect(text).toContain('note: ok')
    expect(text).toContain('Changes requested')
    expect(text).toContain('3 annotations')
    expect(text).toContain('unverified local session')
    expect(text).toContain('Overrides the earlier answer.')
    expect(text).toContain('Did not count toward the ask.')
    root.button('3 annotations').click()
    expect(calls.at(-1)?.args[0]).toMatchObject({ artifactId: 'art_cccccccccccccccccccccc', version: 2, mode: 'beside' })
    expect(akRenderResponse(msgOf('21'), state, actions)).toBeNull()
  })
})

describe('atRenderArtifacts', () => {
  it('renders tiles, the edited note and actions, a review tile and an unavailable tile', () => {
    const { actions, calls } = recorder()
    const msg = msgOf('40', {
      artifacts: [
        art('art_aaaaaaaaaaaaaaaaaaaaaa', 'markdown', { name: 'retry-plan.md', annotations: 2, editedSinceSent: true }),
        art('art_bbbbbbbbbbbbbbbbbbbbbb', 'review', { title: 'Retry rework', review: { sections: 4, files: 6, additions: 212, deletions: 38, unplaced: [] } }),
        { id: 'art_cccccccccccccccccccccc', unavailable: true },
      ] as never,
    })
    const root = atRenderArtifacts(msg, stateOf(), actions) as unknown as FNode
    const text = root.text()
    expect(text).toContain('3 attachments')
    expect(text).toContain('Markdown, 2 annotations')
    expect(text).toContain('Edited since sent: v2 sent, v3 is latest')
    expect(text).toContain('review: Retry rework')
    expect(text).toContain('4 sections, 6 files, +212 −38')
    expect(text).toContain('Not available to you')
    const target = { re: '40', root: '1', channel: 'repos/billing-svc/dev' }
    root.byClass('sb-att')[0]!.click()
    expect(calls.at(-1)).toEqual({ name: 'openArtifact', args: [{ artifactId: 'art_aaaaaaaaaaaaaaaaaaaaaa', version: 2, mode: 'beside', target }] })
    root.button('View latest').click()
    expect(calls.at(-1)?.args[0]).toMatchObject({ version: 3 })
    root.button('View sent version').click()
    expect(calls.at(-1)?.args[0]).toMatchObject({ version: 2 })
    expect(atRenderArtifacts(msgOf('41'), stateOf(), actions)).toBeNull()
    expect((atRenderChip({ name: 'a.md', kind: 'markdown' }) as unknown as FNode).text()).toContain('a.md')
    expect((atRenderChip({ name: 'x.review.json', kind: 'review' }) as unknown as FNode).text()).toContain('Guided review')
  })
})

describe('cpRenderReplyFoot', () => {
  const askMsg = msgOf('12', { ask: baseAsk({ waitingOnViewer: true, kind: 'review' }) })
  const thread: UiThreadView = { message: msgOf('1', { channel: 'repos/billing-svc/dev' }), replies: [askMsg], cursor: '0' }

  it('closed foot offers Reply, then opens with the label, textarea, verdicts and a disabled Send', () => {
    const { actions } = recorder()
    const foot = cpRenderReplyFoot(thread, stateOf(), actions) as unknown as FNode
    expect(foot.className).toBe('sb-pane-foot')
    foot.button('Reply').click()
    const text = foot.text()
    expect(text).toContain('Reply to Claude Code in billing-svc')
    expect(text).toContain('Approve')
    expect(text).toContain('Request changes')
    const ta = foot.byClass('sb-cp-ta')[0]!
    expect(ta.getAttribute('data-focus-key')).toBe('cp-words-1')
    const send = foot.byClass('sb-cp-send')[0]!
    expect(send.attrs.has('disabled')).toBe(true)
  })

  it('typing saves the draft, Cmd+Enter sends the thread drafts, the verdict button sets the verdict', () => {
    const { actions, calls } = recorder()
    // a distinct root: the open/closed state of a foot is remembered per thread
    const thread2: UiThreadView = { message: msgOf('7', { channel: 'repos/billing-svc/dev' }), replies: [askMsg], cursor: '0' }
    const draft: UiDraft = { re: '12', root: '7', channel: 'repos/billing-svc/dev', updatedAt: 'x', body: { text: 'hi', answers: [{ question: 'q1', selected: ['Retry'] }] }, counts: { picks: 1, annotations: 0, words: true } }
    const state = stateOf({ drafts: { '12': draft } })
    const foot = cpRenderReplyFoot(thread2, state, actions) as unknown as FNode
    expect(foot.text()).toContain('Draft: 1 pick and words')
    foot.button('Edit draft').click()
    expect(foot.text()).toContain('Which way?: Retry')
    const ta = foot.byClass('sb-cp-ta')[0]!
    ta.value = 'hello'
    ta.fire('input')
    expect(calls.at(-1)).toEqual({ name: 'setDraftText', args: [{ re: '12', root: '7', channel: 'repos/billing-svc/dev' }, 'hello'] })
    ta.fire('keydown', { key: 'Enter', metaKey: true })
    expect(calls.at(-1)).toEqual({ name: 'sendThreadDrafts', args: ['7'] })
    foot.button('Approve').click()
    expect(calls.at(-1)).toEqual({ name: 'setDraftVerdict', args: [{ re: '12', root: '7', channel: 'repos/billing-svc/dev' }, 'approve'] })
  })
})

describe('drafts and decisions views', () => {
  it('lists drafts with counts and actions; shows empty states', () => {
    const { actions, calls } = recorder()
    expect((cpRenderDraftsView(stateOf(), actions) as unknown as FNode).text()).toContain('No drafts')
    const d: UiDraft = { re: '12', root: '1', channel: 'repos/billing-svc/dev', updatedAt: '2026-11-28T10:00:00.000Z', body: { text: 'wip', answers: [{ question: 'q1', selected: ['A'] }] }, counts: { picks: 1, annotations: 0, words: true } }
    const view = cpRenderDraftsView(stateOf({ drafts: { '12': d } }), actions) as unknown as FNode
    expect(view.text()).toContain('1 pick and words')
    view.button('Send').click()
    expect(calls.at(-1)).toEqual({ name: 'sendDraft', args: ['12'] })
    view.button('Open').click()
    expect(calls.at(-1)).toEqual({ name: 'openInboxThread', args: ['repos/billing-svc/dev', '1'] })
  })

  it('lists decisions with the decider, override and assurance notes', () => {
    const { actions, calls } = recorder()
    expect((cpRenderDecisionsPanel(stateOf(), actions) as unknown as FNode).text()).toContain('No decisions yet')
    const item = {
      ...baseAsk({ state: 'answered' }),
      channel: 'repos/billing-svc/dev',
      root: '1',
      text: 't',
      artifacts: [],
      createdAt: '2026-11-28T10:00:00.000Z',
      questions: [{ key: 'q1', prompt: 'Which way?', kind: 'single' as const, answers: [{ by: by('person1'), selected: ['Retry'], at: 'x', overrides: true }] }],
      responses: [{ ask: '12', verdict: null, counted: true, overrides: true, byKind: 'person', assurance: 'local_unverified', answers: [], annotations: 0 }],
    }
    const view = cpRenderDecisionsPanel(stateOf({ decisions: [item] as never }), actions) as unknown as FNode
    const text = view.text()
    expect(text).toContain('Which way?')
    expect(text).toContain('Retry')
    expect(text).toContain('Decided by')
    expect(text).toContain('unverified local session')
    expect(text).toContain('overrides an earlier answer')
    view.button('Open thread').click()
    expect(calls.at(-1)).toEqual({ name: 'openThread', args: ['repos/billing-svc/dev', '1'] })
  })
})
