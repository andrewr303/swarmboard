import { describe, expect, it } from 'vitest'
import {
  akAnswerLine,
  akAnswerToInput,
  akAssuranceNote,
  akCanAnswer,
  akCanDecline,
  akCanWithdraw,
  akEyebrow,
  akHeadLine,
  akImageUrl,
  akNextAnswer,
  akOtherPicks,
  akOtherSays,
  akPreviewKind,
  akQuestionStatus,
  akQuestionTag,
  akSetNote,
  akSetOther,
  akSetText,
  akStepInNote,
  akToggleSkip,
  akViewerRole,
} from '../../src/ui/components/asks.ts'
import type { UiAsk, UiQuestionAnswer } from '../../src/ui/types.ts'

const author = (actor: string, principal = 'p1') => ({ actor, principal, profile: null })
const answer = (actor: string, over: Partial<UiQuestionAnswer> = {}): UiQuestionAnswer => ({
  by: author(actor),
  selected: [],
  at: '2026-11-28T10:51:00.000Z',
  ...over,
})
const ask = (over: Partial<UiAsk> = {}): UiAsk => ({
  id: '12',
  kind: 'question',
  by: author('a1'),
  to: ['@codex'],
  state: 'open',
  stale: false,
  stopped: null,
  holds: [],
  decision: false,
  quorum: 1,
  questions: [],
  responders: 0,
  declined: 0,
  closedAt: null,
  waitingOnViewer: false,
  viewerAnswered: false,
  viewerMayDecide: false,
  ...over,
})
const single = { key: 'q1', kind: 'single' as const }
const multi = { key: 'q2', kind: 'multi' as const }

describe('ask card helpers', () => {
  it('writes the eyebrow', () => {
    expect(akEyebrow(0, 2, 'single')).toBe('QUESTION 1 OF 2')
    expect(akEyebrow(1, 2, 'multi')).toBe('QUESTION 2 OF 2 · PICK ANY')
  })

  it('tags a question by ask state', () => {
    expect(akQuestionTag(ask(), { answers: [] })).toEqual({ label: 'Open', tone: 'open' })
    expect(akQuestionTag(ask({ stale: true }), { answers: [] }).label).toBe('Stale')
    expect(akQuestionTag(ask({ state: 'withdrawn' }), { answers: [] }).label).toBe('Withdrawn')
    expect(akQuestionTag(ask({ state: 'answered' }), { answers: [] }).label).toBe('Answered')
    expect(akQuestionTag(ask(), { answers: [answer('x', { selected: ['A'] })] }).label).toBe('Answered')
    expect(akQuestionTag(ask(), { answers: [answer('x', { skipped: true })] }).label).toBe('Open')
  })

  it('picks a single option and replaces it', () => {
    const a = akNextAnswer(undefined, single, 'A')
    expect(a).toEqual({ question: 'q1', selected: ['A'] })
    expect(akNextAnswer(a ?? undefined, single, 'B')).toEqual({ question: 'q1', selected: ['B'] })
    expect(akNextAnswer(a ?? undefined, single, 'A')).toBeNull()
  })

  it('a single pick drops typed Other text and a skip, keeping the note', () => {
    const prev = { question: 'q1', other: 'my own', note: 'because', skipped: true }
    expect(akNextAnswer(prev, single, 'A')).toEqual({ question: 'q1', selected: ['A'], note: 'because' })
  })

  it('toggles options of a multi question and keeps Other', () => {
    let a = akNextAnswer(undefined, multi, 'A')
    a = akNextAnswer(a ?? undefined, multi, 'B')
    expect(a?.selected).toEqual(['A', 'B'])
    a = akSetOther(a ?? undefined, multi, 'also this')
    expect(a).toEqual({ question: 'q2', selected: ['A', 'B'], other: 'also this' })
    a = akNextAnswer(a ?? undefined, multi, 'A')
    expect(a).toEqual({ question: 'q2', selected: ['B'], other: 'also this' })
  })

  it('Other replaces the pick on a single question and clears when emptied', () => {
    const prev = { question: 'q1', selected: ['A'] }
    expect(akSetOther(prev, single, 'custom')).toEqual({ question: 'q1', other: 'custom' })
    expect(akSetOther({ question: 'q1', other: 'x' }, single, '')).toBeNull()
  })

  it('sets free text and notes; an emptied note drops the answer when nothing else is left', () => {
    expect(akSetText(undefined, { key: 'q3' }, 'hello')).toEqual({ question: 'q3', text: 'hello' })
    const withNote = akSetNote({ question: 'q1', selected: ['A'] }, single, 'why')
    expect(withNote).toEqual({ question: 'q1', selected: ['A'], note: 'why' })
    expect(akSetNote(withNote ?? undefined, single, '')).toEqual({ question: 'q1', selected: ['A'] })
    expect(akSetNote({ question: 'q1', note: 'x' }, single, '')).toBeNull()
  })

  it('skip replaces a pick and a second skip undoes it', () => {
    const skipped = akToggleSkip({ question: 'q1', selected: ['A'] }, single)
    expect(skipped).toEqual({ question: 'q1', skipped: true })
    expect(akToggleSkip(skipped ?? undefined, single)).toBeNull()
  })

  it('reports the status line: picked, sent, others, open', () => {
    const q = { answers: [] as UiQuestionAnswer[] }
    expect(akQuestionStatus(q, undefined, 'me', null)).toEqual({ kind: 'open', label: 'No answer yet' })
    const picked = akQuestionStatus(q, { question: 'q1', selected: ['A'] }, 'me', '2026-11-28T10:51:00.000Z')
    expect(picked.kind).toBe('picked')
    expect(picked.label).toMatch(/^Picked .*, not sent$/)
    expect(akQuestionStatus(q, { question: 'q1', skipped: true }, 'me', null).label).toBe('Skipped, not sent')
    const sent = akQuestionStatus({ answers: [answer('me', { selected: ['A'] })] }, undefined, 'me', null)
    expect(sent.kind).toBe('sent')
    expect(sent.label).toMatch(/^Sent /)
    const others = akQuestionStatus({ answers: [answer('x'), answer('y')] }, undefined, 'me', null)
    expect(others).toEqual({ kind: 'others', label: '2 answers' })
    // a pending draft pick wins over an answer already sent
    expect(akQuestionStatus({ answers: [answer('me')] }, { question: 'q1', selected: ['B'] }, 'me', null).kind).toBe('picked')
  })

  it('separates other responders from the viewer', () => {
    const q = {
      answers: [
        answer('me', { selected: ['A'] }),
        answer('codex', { selected: ['A', 'B'], note: 'ok' }),
        answer('pi', { other: 'neither', skipped: false }),
        answer('agy', { skipped: true }),
      ],
    }
    const picks = akOtherPicks(q, 'me')
    expect(picks.get('A')?.map((a) => a.by.actor)).toEqual(['codex'])
    expect(picks.get('B')?.length).toBe(1)
    const says = akOtherSays(q, 'me')
    expect(says.map((s) => `${s.by.actor}:${s.kind}`)).toEqual(['codex:note', 'pi:other', 'agy:skipped'])
  })

  it('converts a sent answer back to a draft input', () => {
    expect(akAnswerToInput(answer('me', { selected: ['A'], note: 'n' }), 'q1')).toEqual({ question: 'q1', selected: ['A'], note: 'n' })
  })

  it('decides who may answer, decline and withdraw', () => {
    const owner = { actor: 'person1', principal: 'p1', kind: 'person' as const }
    const agent = { actor: 'a2', principal: 'p1', kind: 'agent' as const }
    const stranger = { actor: 'person2', principal: 'p9', kind: 'person' as const }
    const asker = author('a1', 'p1')

    expect(akViewerRole(asker, ask({ viewerMayDecide: true }), owner)).toBe('stepin')
    expect(akViewerRole(asker, ask({ viewerMayDecide: true, waitingOnViewer: true }), owner)).toBe('recipient')
    expect(akViewerRole(asker, ask({ viewerMayDecide: true }), agent)).toBe('recipient')
    expect(akViewerRole(asker, ask({ viewerMayDecide: false }), stranger)).toBe('reader')
    expect(akViewerRole(asker, ask(), { actor: 'a1', principal: 'p1', kind: 'agent' })).toBe('asker')
    expect(akViewerRole(asker, ask(), null)).toBe('reader')

    expect(akCanAnswer(ask({ viewerMayDecide: true }), owner)).toBe(true)
    expect(akCanAnswer(ask({ viewerMayDecide: false }), owner)).toBe(false)
    expect(akCanAnswer(ask({ viewerMayDecide: true, state: 'answered' }), owner)).toBe(true)
    expect(akCanAnswer(ask({ viewerMayDecide: true, state: 'answered' }), agent)).toBe(false)
    expect(akCanAnswer(ask({ viewerMayDecide: true, state: 'withdrawn' }), owner)).toBe(false)

    expect(akCanDecline(ask({ waitingOnViewer: true }))).toBe(true)
    expect(akCanDecline(ask({ waitingOnViewer: false }))).toBe(false)
    expect(akCanDecline(ask({ waitingOnViewer: true, state: 'answered' }))).toBe(false)

    expect(akCanWithdraw(asker, ask(), { actor: 'a1', principal: 'p1', kind: 'agent' })).toBe(true)
    expect(akCanWithdraw(asker, ask(), owner)).toBe(true)
    expect(akCanWithdraw(asker, ask(), stranger)).toBe(false)
    expect(akCanWithdraw(asker, ask(), agent)).toBe(false)
    expect(akCanWithdraw(asker, ask({ state: 'answered' }), owner)).toBe(false)
  })

  it('words the step-in note', () => {
    expect(akStepInNote('stepin', ask({ viewerMayDecide: true }), { kind: 'person' })).toBe(
      'Step in: your answer decides only for your own agents.',
    )
    expect(akStepInNote('recipient', ask({ viewerMayDecide: true }), { kind: 'person' })).toBeNull()
    expect(akStepInNote('reader', ask({ viewerMayDecide: false }), { kind: 'person' })).toBeNull()
    expect(akStepInNote('recipient', ask({ viewerMayDecide: true, state: 'answered' }), { kind: 'person' })).toMatch(/overrides/)
  })

  it('flags an unverified person only', () => {
    expect(akAssuranceNote('human_verified', 'person')).toBeNull()
    expect(akAssuranceNote('local_unverified', 'person')).toBe('unverified local session')
    expect(akAssuranceNote(null, 'person')).toBe('unverified local session')
    expect(akAssuranceNote('local_unverified', 'agent')).toBeNull()
  })

  it('describes the ask in one line', () => {
    const line = akHeadLine(ask({ to: ['@codex', '@reviewers'], responders: 1, quorum: 2, fallback: { after: 900, option: 'Retry' } }))
    expect(line).toBe('Question to @codex, @reviewers · 1 answered · needs 2 · if unanswered after 15 min: Retry')
    expect(akHeadLine(ask({ to: [], kind: 'review', state: 'answered', quorum: 3, fallback: { after: 60 } }))).toBe('Review')
  })

  it('builds artifact URLs and picks the preview kind', () => {
    expect(akImageUrl('art_abc', 2)).toBe('/api/v2/artifacts/art_abc/raw?v=2')
    expect(akImageUrl('art_abc')).toBe('/api/v2/artifacts/art_abc/raw')
    expect(akPreviewKind({ kind: 'html' })).toBe('html')
    expect(akPreviewKind({ kind: 'image' })).toBe('image')
    expect(akPreviewKind({ kind: 'markdown' })).toBe('unknown')
    expect(akPreviewKind(undefined)).toBe('unknown')
  })

  it('renders response answer lines like the server text', () => {
    expect(akAnswerLine('Which way?', { selected: ['A', 'B'], other: 'x', skipped: true })).toBe('Which way?: A, B | other: x | skipped')
    expect(akAnswerLine('Which way?', { selected: [] })).toBe('Which way?: no answer')
  })
})
