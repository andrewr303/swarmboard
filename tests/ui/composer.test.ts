import { describe, expect, it } from 'vitest'
import {
  cpAnnotationGroups,
  cpArtifactName,
  cpBodyHasContent,
  cpDecidingAnswer,
  cpDecisionFacts,
  cpDecisionText,
  cpDraftCounts,
  cpDraftTargetFor,
  cpDraftsInThread,
  cpPickLines,
  cpProjectOf,
  cpReplyLabel,
  cpSendHint,
  cpSumCounts,
  cpSummarySentence,
  cpWantsDraftFoot,
  cpWantsVerdict,
} from '../../src/ui/components/composer.ts'
import type { UiAskListItem, UiAsk, UiDraft, UiMessageView, UiQuestionAnswer, UiThreadView } from '../../src/ui/types.ts'

const by = { actor: 'a1', principal: 'p1', profile: null }
const ASK_BASE: UiAsk = {
  id: '0',
  kind: 'question',
  by,
  to: ['@codex'],
  state: 'open',
  stale: false,
  stopped: null,
  holds: [],
  decision: false,
  quorum: 1,
  questions: [{ key: 'q1', prompt: 'Which way?', kind: 'single', answers: [] }],
  responders: 0,
  declined: 0,
  closedAt: null,
  waitingOnViewer: false,
  viewerAnswered: false,
  viewerMayDecide: true,
}
function msg(id: string, extra: Partial<UiMessageView> = {}): UiMessageView {
  return {
    id,
    channel: 'repos/billing-svc/dev',
    text: '',
    re: null,
    replyTo: null,
    thread: '1',
    labels: {},
    reactions: {},
    by,
    createdAt: '2026-11-28T10:00:00.000Z',
    editedAt: null,
    deleted: false,
    revision: 1,
    author: null,
    blocks: [],
    ...extra,
  }
}
const art = (id: string, extra = {}) => ({
  id,
  name: `${id}.md`,
  title: null,
  kind: 'markdown' as const,
  version: 1,
  headVersion: 1,
  editedSinceSent: false,
  size: 10,
  mediaType: 'text/markdown',
  annotations: 0,
  ...extra,
})
function draft(re: string, body: UiDraft['body'], updatedAt = '2026-11-28T10:00:00.000Z', root = '1'): UiDraft {
  const c = cpDraftCounts(body)
  return { re, root, channel: 'repos/billing-svc/dev', body, updatedAt, counts: { picks: c.picks, annotations: c.annotations, words: c.words } }
}
const thread = (replies: UiMessageView[], root = msg('1')): UiThreadView => ({ message: root, replies, cursor: '0' })
const st = (drafts: Record<string, UiDraft> = {}) => ({ drafts })

describe('composer helpers', () => {
  it('targets the newest ask waiting on the viewer', () => {
    const t = thread([msg('2', { ask: { ...ASK_BASE, id: '2', waitingOnViewer: true } }), msg('3', { ask: { ...ASK_BASE, id: '3', waitingOnViewer: true } })])
    expect(cpDraftTargetFor(t, st())).toEqual({ re: '3', root: '1', channel: 'repos/billing-svc/dev' })
  })

  it('prefers a waiting ask the viewer already started', () => {
    const t = thread([msg('2', { ask: { ...ASK_BASE, id: '2', waitingOnViewer: true } }), msg('3', { ask: { ...ASK_BASE, id: '3', waitingOnViewer: true } })])
    expect(cpDraftTargetFor(t, st({ '2': draft('2', { text: 'hi' }) })).re).toBe('2')
  })

  it('falls back to the viewer draft, then the newest artifact message, then the root', () => {
    const withArt = msg('4', { artifacts: [art('art_a')] })
    const t = thread([msg('2'), withArt, msg('5')])
    expect(cpDraftTargetFor(t, st()).re).toBe('4')
    expect(cpDraftTargetFor(t, st({ '5': draft('5', { text: 'x' }) })).re).toBe('5')
    expect(cpDraftTargetFor(thread([msg('2')]), st()).re).toBe('1')
    // an unavailable artifact does not attract the reply
    expect(cpDraftTargetFor(thread([msg('2', { artifacts: [{ ...art('art_x'), unavailable: true }] })]), st()).re).toBe('1')
  })

  it('wants the draft foot for a waiting ask, artifacts, or an existing draft', () => {
    expect(cpWantsDraftFoot(thread([msg('2')]), st())).toBe(false)
    expect(cpWantsDraftFoot(thread([msg('2', { ask: { ...ASK_BASE, id: '2', waitingOnViewer: true } })]), st())).toBe(true)
    expect(cpWantsDraftFoot(thread([msg('2', { ask: { ...ASK_BASE, id: '2', waitingOnViewer: false } })]), st())).toBe(false)
    expect(cpWantsDraftFoot(thread([msg('2', { artifacts: [art('art_a')] })]), st())).toBe(true)
    expect(cpWantsDraftFoot(thread([msg('2')]), st({ '2': draft('2', { text: 'x' }) }))).toBe(true)
    // a draft in another thread does not count
    expect(cpWantsDraftFoot(thread([msg('2')]), st({ '9': draft('9', { text: 'x' }, undefined, '77') }))).toBe(false)
  })

  it('lists the thread drafts newest first', () => {
    const s = st({
      '2': draft('2', { text: 'a' }, '2026-11-28T10:00:00.000Z'),
      '3': draft('3', { text: 'b' }, '2026-11-28T11:00:00.000Z'),
      '9': draft('9', { text: 'c' }, undefined, '77'),
    })
    expect(cpDraftsInThread(s, '1').map((d) => d.re)).toEqual(['3', '2'])
  })

  it('counts and words the draft summary', () => {
    const c = cpDraftCounts({
      text: ' hi ',
      answers: [{ question: 'q1', selected: ['A'] }, { question: 'q2', skipped: true }],
      annotations: [
        { artifact: 'art_a', anchor: { type: 'global' }, body: 'x' },
        { artifact: 'art_a', anchor: { type: 'global' }, body: 'y' },
        { artifact: 'art_b', anchor: { type: 'global' }, body: 'z' },
      ],
      verdict: 'approve',
    })
    expect(c).toEqual({ picks: 2, annotations: 3, words: true, files: 0, verdict: 'approve' })
    expect(cpSummarySentence(c)).toBe('2 picks, 3 annotations, approve and words')
    expect(cpSummarySentence(cpDraftCounts({}))).toBe('Nothing yet')
    expect(cpSummarySentence({ picks: 1, annotations: 0, words: false, files: 0, verdict: null })).toBe('1 pick')
    expect(cpSummarySentence({ picks: 0, annotations: 1, words: true, files: 0, verdict: null })).toBe('1 annotation and words')
    expect(cpBodyHasContent({ text: '   ' })).toBe(false)
    expect(cpBodyHasContent({ verdict: 'comment' })).toBe(true)
    expect(cpSumCounts([draft('2', { answers: [{ question: 'q', selected: ['A'] }] }), draft('3', { text: 'w' })])).toMatchObject({ picks: 1, words: true })
  })

  it('writes the read-only pick lines from the ask prompts', () => {
    const lines = cpPickLines(ASK_BASE, [
      { question: 'q1', selected: ['Retry with the same idempotency key'] },
      { question: 'zz', other: 'x' },
    ])
    expect(lines).toEqual(['Which way?: Retry with the same idempotency key', 'zz: other: x'])
    expect(cpPickLines(null, [{ question: 'q1', skipped: true }])).toEqual(['q1: skipped'])
  })

  it('groups annotations by artifact', () => {
    const d = draft('2', {
      annotations: [
        { artifact: 'art_a', anchor: { type: 'global' }, body: '1' },
        { artifact: 'art_b', anchor: { type: 'global' }, body: '2' },
        { artifact: 'art_a', anchor: { type: 'global' }, body: '3' },
      ],
    })
    const groups = cpAnnotationGroups([d])
    expect(groups.map((g) => [g.artifact, g.indices])).toEqual([['art_a', [0, 2]], ['art_b', [1]]])
    expect(groups[0]?.target).toEqual({ re: '2', root: '1', channel: 'repos/billing-svc/dev' })
  })

  it('finds an artifact name in the thread, then the pending list, then the id', () => {
    const t = thread([msg('2', { artifacts: [art('art_a', { name: 'retry-plan.md' })] })])
    expect(cpArtifactName('art_a', t, [])).toBe('retry-plan.md')
    expect(cpArtifactName('art_p', t, [{ id: 'art_p', name: 'mine.png' }])).toBe('mine.png')
    expect(cpArtifactName('art_z', t, [])).toBe('art_z')
  })

  it('shows the verdict selector only for review and approval asks', () => {
    const t = thread([
      msg('2', { ask: { ...ASK_BASE, id: '2', kind: 'review' } }),
      msg('3', { ask: { ...ASK_BASE, id: '3', kind: 'question' } }),
    ])
    expect(cpWantsVerdict(t, { re: '2', root: '1', channel: 'c' })).toBe(true)
    expect(cpWantsVerdict(t, { re: '3', root: '1', channel: 'c' })).toBe(false)
    expect(cpWantsVerdict(t, { re: '1', root: '1', channel: 'c' })).toBe(false)
  })

  it('words the label, project and key hint', () => {
    expect(cpProjectOf('repos/billing-svc/dev')).toBe('billing-svc')
    expect(cpProjectOf('swarms/s1/work')).toBe('s1')
    expect(cpProjectOf('dm/a--b')).toBe('a direct message')
    expect(cpProjectOf('general')).toBe('general')
    expect(cpReplyLabel('Claude Code', 'repos/billing-svc/dev')).toBe('Reply to Claude Code in billing-svc')
    expect(cpSendHint('MacIntel')).toBe('⌘↵')
    expect(cpSendHint('Win32')).toBe('Ctrl+Enter')
  })

  it('picks the deciding answer: an override wins, skips never decide', () => {
    const a = (actor: string, over: Partial<UiQuestionAnswer>): UiQuestionAnswer => ({ by: { actor, principal: 'p', profile: null }, selected: [], at: 't', ...over })
    expect(cpDecidingAnswer({ answers: [a('x', { selected: ['A'] }), a('y', { selected: ['B'] })] })?.by.actor).toBe('y')
    expect(cpDecidingAnswer({ answers: [a('x', { selected: ['A'], overrides: true }), a('y', { selected: ['B'] })] })?.by.actor).toBe('x')
    expect(cpDecidingAnswer({ answers: [a('x', { skipped: true })] })).toBeNull()
    expect(cpDecisionText(a('x', { selected: ['A', 'B'], other: 'c' }))).toBe('A, B | other: c')
    expect(cpDecisionText(a('x', {}))).toBe('No answer')
  })

  it('reads decision facts, with the assurance note only when the server reports it', () => {
    const base: UiAskListItem = {
      ...ASK_BASE,
      id: '2',
      state: 'answered',
      decision: true,
      channel: 'repos/x/dev',
      root: '1',
      text: 't',
      artifacts: [],
      createdAt: 'c',
      questions: [
        {
          key: 'q1',
          prompt: 'P',
          kind: 'single',
          answers: [{ by: { actor: 'person1', principal: 'p1', profile: null }, selected: ['A'], at: 't', overrides: true }],
        },
      ],
    }
    expect(cpDecisionFacts(base)).toEqual({ decider: base.questions[0]!.answers[0]!.by, overridden: true, note: null })
    const withFacts = {
      ...base,
      responses: [{ ask: '2', verdict: null, counted: true, overrides: true, byKind: 'person', assurance: 'local_unverified', answers: [], annotations: 0 }],
    } as UiAskListItem
    expect(cpDecisionFacts(withFacts).note).toBe('unverified local session')
    const verified = { ...withFacts, responses: [{ ...(withFacts as unknown as { responses: object[] }).responses[0], assurance: 'human_verified' }] } as unknown as UiAskListItem
    expect(cpDecisionFacts(verified).note).toBeNull()
  })
})
