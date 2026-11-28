// Ask cards: question cards with options (text or pictures), answers and status, plus the compact response summary.
// Picking an option only writes to the viewer's private draft (actions.setDraftAnswer); nothing is sent until Send.
// Module-private helpers use the `ak` prefix. Pure helpers are exported so they can be tested without a DOM.
import type { UiActions } from '../actions.ts'
import { el, svgIcon } from '../dom.ts'
import { agentBrandOf, agentLogo, agentName } from '../logos.ts'
import { buildActorLabelMap, type UiState } from '../state.ts'
import type {
  AskKind,
  UiAnswerInput,
  UiArtifactRef,
  UiAsk,
  UiAuthor,
  UiDraft,
  UiDraftTarget,
  UiMessageView,
  UiMeView,
  UiQuestion,
  UiQuestionAnswer,
  UiQuestionOption,
  UiResponse,
  Verdict,
} from '../types.ts'

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------

const AK_KIND_LABELS: Readonly<Record<AskKind, string>> = {
  question: 'Question',
  review: 'Review',
  approval: 'Approval',
  brainstorm: 'Brainstorm',
  fyi: 'FYI',
}

export function akKindLabel(kind: AskKind): string {
  return AK_KIND_LABELS[kind] ?? kind
}

/** "QUESTION 1 OF 2", with " · PICK ANY" for multi-select questions. */
export function akEyebrow(index: number, total: number, kind: 'single' | 'multi' | 'text'): string {
  return `QUESTION ${index + 1} OF ${total}${kind === 'multi' ? ' · PICK ANY' : ''}`
}

export interface AkTag {
  readonly label: string
  readonly tone: 'answered' | 'open' | 'closed' | 'stale'
}

/** The state tag on a question card: Answered, Open, Withdrawn, Superseded or Stale. */
export function akQuestionTag(ask: Pick<UiAsk, 'state' | 'stale'>, question: Pick<UiQuestion, 'answers'>): AkTag {
  if (ask.state === 'withdrawn') return { label: 'Withdrawn', tone: 'closed' }
  if (ask.state === 'superseded') return { label: 'Superseded', tone: 'closed' }
  if (ask.state === 'answered' || question.answers.some((a) => a.skipped !== true)) {
    return { label: 'Answered', tone: 'answered' }
  }
  if (ask.stale) return { label: 'Stale', tone: 'stale' }
  return { label: 'Open', tone: 'open' }
}

export type AkRole = 'asker' | 'recipient' | 'stepin' | 'reader'

/**
 * What the viewer is to this ask. `stepin` is the person who owns the asking agent but is not a direct recipient:
 * their answer decides only for their own agents. Anyone else who may decide is a recipient.
 */
export function akViewerRole(
  asker: Pick<UiAuthor, 'actor' | 'principal'>,
  ask: Pick<UiAsk, 'viewerMayDecide' | 'waitingOnViewer' | 'viewerAnswered'>,
  me: Pick<UiMeView, 'actor' | 'principal' | 'kind'> | null,
): AkRole {
  if (!me) return 'reader'
  if (asker.actor === me.actor) return 'asker'
  if (!ask.viewerMayDecide) return 'reader'
  const owner = me.kind === 'person' && me.principal === asker.principal
  if (owner && !ask.waitingOnViewer && !ask.viewerAnswered) return 'stepin'
  return 'recipient'
}

/** True when the cards accept picks from this viewer. A closed ask only takes a person's overriding answer. */
export function akCanAnswer(
  ask: Pick<UiAsk, 'state' | 'viewerMayDecide'>,
  me: Pick<UiMeView, 'kind'> | null,
): boolean {
  if (!ask.viewerMayDecide || !me) return false
  if (ask.state === 'open') return true
  return ask.state === 'answered' && me.kind === 'person'
}

/** The asker, or the person who owns the asking agent, may withdraw an open ask. */
export function akCanWithdraw(
  asker: Pick<UiAuthor, 'actor' | 'principal'>,
  ask: Pick<UiAsk, 'state'>,
  me: Pick<UiMeView, 'actor' | 'principal' | 'kind'> | null,
): boolean {
  if (!me || ask.state !== 'open') return false
  return asker.actor === me.actor || (me.kind === 'person' && me.principal === asker.principal)
}

/** Recipients who have not answered or declined yet may decline. */
export function akCanDecline(ask: Pick<UiAsk, 'state' | 'waitingOnViewer'>): boolean {
  return ask.state === 'open' && ask.waitingOnViewer
}

/** The note under the cards that explains whose answer this is, or null. */
export function akStepInNote(
  role: AkRole,
  ask: Pick<UiAsk, 'state' | 'viewerMayDecide'>,
  me: Pick<UiMeView, 'kind'> | null,
): string | null {
  if (role === 'stepin' && ask.viewerMayDecide) return 'Step in: your answer decides only for your own agents.'
  if (ask.state === 'answered' && ask.viewerMayDecide && me?.kind === 'person') {
    return 'Already answered. Sending your answer overrides the earlier one.'
  }
  return null
}

/** "unverified local session" for a person whose answer was not made by a verified human, else null. */
export function akAssuranceNote(assurance: string | null | undefined, byKind: string | null | undefined): string | null {
  if (byKind !== 'person') return null
  if (assurance === 'human_verified') return null
  return 'unverified local session'
}

function akEmptyAnswer(a: UiAnswerInput): boolean {
  return (
    (a.selected === undefined || a.selected.length === 0) &&
    !a.other &&
    !a.text &&
    !a.note &&
    a.skipped !== true
  )
}

function akTidy(a: UiAnswerInput): UiAnswerInput | null {
  const out: { -readonly [K in keyof UiAnswerInput]: UiAnswerInput[K] } = { question: a.question }
  if (a.selected && a.selected.length > 0) out.selected = a.selected
  if (a.other) out.other = a.other
  if (a.text) out.text = a.text
  if (a.note) out.note = a.note
  if (a.skipped === true) out.skipped = true
  return akEmptyAnswer(out) ? null : out
}

/** A sent answer, as the draft input that would resend it. */
export function akAnswerToInput(a: UiQuestionAnswer, key: string): UiAnswerInput {
  const out: { -readonly [K in keyof UiAnswerInput]: UiAnswerInput[K] } = { question: key }
  if (a.selected.length > 0) out.selected = a.selected
  if (a.other) out.other = a.other
  if (a.text) out.text = a.text
  if (a.note) out.note = a.note
  if (a.skipped === true) out.skipped = true
  return out
}

/**
 * Picking an option: single questions hold one label (and drop typed "Other" text), multi questions toggle it.
 * Returns null when nothing is left, which clears the answer.
 */
export function akNextAnswer(
  prev: UiAnswerInput | undefined,
  question: Pick<UiQuestion, 'key' | 'kind'>,
  label: string,
): UiAnswerInput | null {
  const cur = prev?.selected ?? []
  let selected: string[]
  let other = prev?.other
  if (question.kind === 'multi') {
    selected = cur.includes(label) ? cur.filter((l) => l !== label) : [...cur, label]
  } else {
    selected = cur.length === 1 && cur[0] === label ? [] : [label]
    other = undefined
  }
  const next: { -readonly [K in keyof UiAnswerInput]: UiAnswerInput[K] } = { question: question.key, selected }
  if (other) next.other = other
  if (prev?.note) next.note = prev.note
  return akTidy(next)
}

/** Typing in "Other...": for single questions it replaces the picked label. */
export function akSetOther(
  prev: UiAnswerInput | undefined,
  question: Pick<UiQuestion, 'key' | 'kind'>,
  text: string,
): UiAnswerInput | null {
  const next: { -readonly [K in keyof UiAnswerInput]: UiAnswerInput[K] } = { question: question.key }
  if (question.kind === 'multi' && prev?.selected) next.selected = prev.selected
  next.other = text
  if (prev?.note) next.note = prev.note
  return akTidy(next)
}

/** The free-text answer of a question that has no options. */
export function akSetText(
  prev: UiAnswerInput | undefined,
  question: Pick<UiQuestion, 'key'>,
  text: string,
): UiAnswerInput | null {
  const next: { -readonly [K in keyof UiAnswerInput]: UiAnswerInput[K] } = { question: question.key, text }
  if (prev?.note) next.note = prev.note
  return akTidy(next)
}

export function akSetNote(
  prev: UiAnswerInput | undefined,
  question: Pick<UiQuestion, 'key'>,
  note: string,
): UiAnswerInput | null {
  const next: { -readonly [K in keyof UiAnswerInput]: UiAnswerInput[K] } = { ...(prev ?? { question: question.key }), question: question.key }
  if (note) next.note = note
  else delete next.note
  return akTidy(next)
}

/** Skip replaces any pick; skipping again undoes it. */
export function akToggleSkip(prev: UiAnswerInput | undefined, question: Pick<UiQuestion, 'key'>): UiAnswerInput | null {
  if (prev?.skipped === true) return akTidy({ question: question.key, ...(prev.note ? { note: prev.note } : {}) })
  return akTidy({ question: question.key, skipped: true, ...(prev?.note ? { note: prev.note } : {}) })
}

export interface AkStatus {
  readonly kind: 'picked' | 'sent' | 'open' | 'others'
  readonly label: string
}

/** "10:51 AM" style clock for status lines; the raw text when it does not parse. */
export function akClock(iso: string): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso
  try {
    return new Date(ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  } catch {
    return iso.slice(11, 16)
  }
}

/**
 * The footer status of a question: a pick waiting in the draft, an answer the viewer already sent, answers from
 * others only, or nothing yet.
 */
export function akQuestionStatus(
  question: Pick<UiQuestion, 'answers'>,
  draftAnswer: UiAnswerInput | undefined,
  viewerActor: string | null,
  draftAt: string | null,
): AkStatus {
  if (draftAnswer !== undefined) {
    const when = draftAt ? ` ${akClock(draftAt)}` : ''
    return { kind: 'picked', label: draftAnswer.skipped === true ? `Skipped${when}, not sent` : `Picked${when}, not sent` }
  }
  const mine = viewerActor === null ? undefined : question.answers.find((a) => a.by.actor === viewerActor)
  if (mine) return { kind: 'sent', label: `Sent ${akClock(mine.at)}` }
  if (question.answers.length > 0) {
    const n = question.answers.length
    return { kind: 'others', label: n === 1 ? '1 answer' : `${n} answers` }
  }
  return { kind: 'open', label: 'No answer yet' }
}

/** Authors, other than the viewer, who picked each option label. */
export function akOtherPicks(question: Pick<UiQuestion, 'answers'>, viewerActor: string | null): Map<string, UiQuestionAnswer[]> {
  const out = new Map<string, UiQuestionAnswer[]>()
  for (const a of question.answers) {
    if (viewerActor !== null && a.by.actor === viewerActor) continue
    for (const label of a.selected) {
      const list = out.get(label)
      if (list) list.push(a)
      else out.set(label, [a])
    }
  }
  return out
}

export interface AkSaysLine {
  readonly by: UiAuthor
  readonly kind: 'other' | 'text' | 'note' | 'skipped'
  readonly text: string
}

/** What other responders wrote beyond picking an option: Other text, free text, notes and skips. */
export function akOtherSays(question: Pick<UiQuestion, 'answers'>, viewerActor: string | null): AkSaysLine[] {
  const out: AkSaysLine[] = []
  for (const a of question.answers) {
    if (viewerActor !== null && a.by.actor === viewerActor) continue
    if (a.skipped === true) out.push({ by: a.by, kind: 'skipped', text: 'skipped' })
    if (a.other) out.push({ by: a.by, kind: 'other', text: a.other })
    if (a.text) out.push({ by: a.by, kind: 'text', text: a.text })
    if (a.note) out.push({ by: a.by, kind: 'note', text: a.note })
  }
  return out
}

/** One-line description under the ask: who it went to, how many answered, the fallback. */
export function akHeadLine(ask: UiAsk): string {
  const parts: string[] = []
  if (ask.to.length > 0) parts.push(`${akKindLabel(ask.kind)} to ${ask.to.join(', ')}`)
  else parts.push(akKindLabel(ask.kind))
  if (ask.responders > 0) parts.push(`${ask.responders} answered`)
  if (ask.declined > 0) parts.push(`${ask.declined} declined`)
  if (ask.quorum > 1 && ask.state === 'open') parts.push(`needs ${ask.quorum}`)
  if (ask.fallback && ask.state === 'open') {
    const mins = Math.max(1, Math.round(ask.fallback.after / 60))
    const what = ask.fallback.option ?? ask.fallback.note
    parts.push(what ? `if unanswered after ${mins} min: ${what}` : `fallback after ${mins} min`)
  }
  return parts.join(' · ')
}

/** URL of an artifact version's bytes (the response carries its own sandbox CSP). */
export function akImageUrl(artifactId: string, version?: number): string {
  const q = version !== undefined && Number.isFinite(version) ? `?v=${Math.trunc(version)}` : ''
  return `/api/v2/artifacts/${encodeURIComponent(artifactId)}/raw${q}`
}

/** How a picture option previews: an <img> (image), a static iframe (html), or try an image and fall back. */
export function akPreviewKind(ref: Pick<UiArtifactRef, 'kind'> | undefined): 'image' | 'html' | 'unknown' {
  if (!ref) return 'unknown'
  if (ref.kind === 'html') return 'html'
  if (ref.kind === 'image') return 'image'
  return 'unknown'
}

/** "Retry now: Same key | other: x | skipped" lines for a response (matches the server's rendering). */
export function akAnswerLine(
  prompt: string,
  a: { readonly selected: readonly string[]; readonly other?: string; readonly text?: string; readonly skipped?: boolean },
): string {
  const bits: string[] = []
  if (a.selected.length > 0) bits.push(a.selected.join(', '))
  if (a.other) bits.push(`other: ${a.other}`)
  if (a.text) bits.push(a.text)
  if (a.skipped === true) bits.push('skipped')
  return `${prompt}: ${bits.join(' | ') || 'no answer'}`
}

export const AK_VERDICT_LABELS: Readonly<Record<Verdict, string>> = {
  approve: 'Approved',
  changes: 'Changes requested',
  comment: 'Comment',
}

/** Display name of an author: the agent's name, or a person's handle. */
export function akWhoName(state: Pick<UiState, 'presence' | 'actors' | 'me'>, author: UiAuthor): string {
  const harness = akHarness(state, author.actor)
  const brand = agentBrandOf(author.actor, harness)
  if (brand !== 'person' && brand !== 'unknown') return agentName(author.actor, harness)
  const label = buildActorLabelMap(state as UiState).get(author.actor)
  return label ?? agentName(author.actor, harness)
}

/** The harness presence reports for an actor, when known. */
export function akHarness(state: Pick<UiState, 'presence'>, actor: string): string | null {
  for (const p of state.presence ?? []) {
    if (p.agent === actor && p.harness) return p.harness
  }
  return null
}

// ---------------------------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------------------------

/** Notes the viewer opened with "Add note"; survives re-renders. Keyed by `<ask>:<question>`. */
const akNoteOpen = new Set<string>()

function akTag(label: string, tone: string): HTMLElement {
  return el('span', { className: `sb-tag sb-tag-${tone}` }, label)
}

function akChip(state: UiState, a: UiQuestionAnswer): HTMLElement {
  const name = akWhoName(state, a.by)
  const chip = el('span', { className: `sb-ak-chip${a.overrides === true ? ' is-override' : ''}`, title: `${name} picked this${a.overrides === true ? ' (overrides)' : ''}` })
  chip.appendChild(agentLogo(a.by.actor, { size: 16, harness: akHarness(state, a.by.actor), label: name }))
  return chip
}

interface AkCtx {
  readonly msg: UiMessageView
  readonly ask: UiAsk
  readonly state: UiState
  readonly actions: UiActions
  readonly target: UiDraftTarget
  readonly interactive: boolean
  readonly viewer: string | null
  readonly refs: ReadonlyMap<string, UiArtifactRef>
}

function akDraft(ctx: AkCtx): UiDraft | undefined {
  return ctx.state.drafts[ctx.ask.id]
}

/** The answer the viewer currently holds for a question: the draft pick, else what they already sent. */
function akCurrent(ctx: AkCtx, q: UiQuestion): UiAnswerInput | undefined {
  const draft = akDraft(ctx)?.body.answers?.find((a) => a.question === q.key)
  if (draft) return draft
  const sent = ctx.viewer === null ? undefined : q.answers.find((a) => a.by.actor === ctx.viewer)
  return sent ? akAnswerToInput(sent, q.key) : undefined
}

function akCommit(ctx: AkCtx, q: UiQuestion, next: UiAnswerInput | null): void {
  if (next === null) ctx.actions.clearDraftAnswer(ctx.target, q.key)
  else ctx.actions.setDraftAnswer(ctx.target, next)
}

function akZoomButton(ctx: AkCtx, artifactId: string, version: number | undefined): HTMLElement {
  const btn = el('button', { type: 'button', className: 'sb-ak-zoom', 'aria-label': 'Open picture full screen', title: 'Open full screen' })
  btn.appendChild(svgIcon('search', 14))
  btn.addEventListener('click', (ev) => {
    ev.preventDefault()
    ev.stopPropagation()
    ctx.actions.openArtifact({ artifactId, version: version ?? null, mode: 'full', target: null })
  })
  return btn
}

function akFrame(url: string): HTMLElement {
  const frame = el('iframe', { className: 'sb-ak-frame', tabindex: -1, 'aria-hidden': 'true', loading: 'lazy', referrerpolicy: 'no-referrer' })
  // sandbox before src so the document never loads unsandboxed; "" allows nothing (no scripts, no forms)
  frame.setAttribute('sandbox', '')
  frame.setAttribute('src', url)
  return frame
}

function akPreview(ctx: AkCtx, opt: UiQuestionOption): HTMLElement {
  const img = opt.image
  const box = el('div', { className: 'sb-ak-pic' })
  if (!img) {
    box.classList.add('is-empty')
    return box
  }
  const ref = ctx.refs.get(img.artifact)
  const version = img.version ?? ref?.version
  const url = akImageUrl(img.artifact, version)
  const kind = akPreviewKind(ref)
  if (kind === 'html') {
    box.appendChild(akFrame(url))
  } else {
    const pic = el('img', { className: 'sb-ak-img', src: url, alt: opt.label, loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' })
    if (kind === 'unknown') {
      // The kind is not on the message: an html artifact cannot load as an image, so swap in the static frame.
      pic.addEventListener(
        'error',
        () => {
          if (pic.parentNode === box) box.replaceChild(akFrame(url), pic)
        },
        { once: true },
      )
    }
    box.appendChild(pic)
  }
  return box
}

function akOptionBody(opt: UiQuestionOption, who: readonly UiQuestionAnswer[], ctx: AkCtx): HTMLElement {
  const line = el('span', { className: 'sb-opt-line' }, el('span', { className: 'sb-opt-label' }, opt.label))
  if (opt.recommended === true) line.appendChild(akTag('Recommended', 'rec'))
  if (who.length > 0) {
    const chips = el('span', { className: 'sb-opt-who' })
    for (const a of who) chips.appendChild(akChip(ctx.state, a))
    line.appendChild(chips)
  }
  const body = el('span', { className: 'sb-opt-body' }, line)
  if (opt.detail) body.appendChild(el('span', { className: 'sb-opt-detail' }, opt.detail))
  return body
}

function akOptionInput(ctx: AkCtx, q: UiQuestion, opt: UiQuestionOption, checked: boolean): HTMLInputElement {
  const input = el('input', {
    type: q.kind === 'multi' ? 'checkbox' : 'radio',
    name: `sb-q-${ctx.ask.id}-${q.key}`,
    value: opt.label,
    className: 'sb-opt-in',
    checked,
    disabled: !ctx.interactive,
  })
  input.addEventListener('change', () => akCommit(ctx, q, akNextAnswer(akCurrent(ctx, q), q, opt.label)))
  return input
}

function akOptionRow(ctx: AkCtx, q: UiQuestion, opt: UiQuestionOption, selected: ReadonlySet<string>, sentOnly: boolean, others: Map<string, UiQuestionAnswer[]>): HTMLElement {
  const picked = selected.has(opt.label)
  const who = others.get(opt.label) ?? []
  const cls = ['sb-opt']
  if (picked) cls.push(sentOnly ? 'is-sent' : 'is-picked')
  else if (who.length > 0) cls.push('is-chosen')
  if (!ctx.interactive) cls.push('is-off')
  const row = el('label', { className: cls.join(' ') })
  row.appendChild(akOptionInput(ctx, q, opt, picked))
  row.appendChild(akOptionBody(opt, who, ctx))
  return row
}

function akOptionTile(ctx: AkCtx, q: UiQuestion, opt: UiQuestionOption, selected: ReadonlySet<string>, sentOnly: boolean, others: Map<string, UiQuestionAnswer[]>): HTMLElement {
  const picked = selected.has(opt.label)
  const who = others.get(opt.label) ?? []
  const cls = ['sb-tile']
  if (picked) cls.push(sentOnly ? 'is-sent' : 'is-picked')
  else if (who.length > 0) cls.push('is-chosen')
  if (!ctx.interactive) cls.push('is-off')
  const tile = el('div', { className: cls.join(' ') })
  const choice = el('label', { className: 'sb-tile-choice' }, akPreview(ctx, opt))
  const cap = el('span', { className: 'sb-tile-cap' })
  cap.appendChild(akOptionInput(ctx, q, opt, picked))
  cap.appendChild(akOptionBody(opt, who, ctx))
  choice.appendChild(cap)
  tile.appendChild(choice)
  if (opt.image) {
    const version = opt.image.version ?? ctx.refs.get(opt.image.artifact)?.version
    tile.appendChild(akZoomButton(ctx, opt.image.artifact, version))
  }
  return tile
}

function akOtherRow(ctx: AkCtx, q: UiQuestion, current: UiAnswerInput | undefined): HTMLElement {
  const has = !!current?.other
  const row = el('div', { className: `sb-opt sb-opt-other${has ? ' is-picked' : ''}${ctx.interactive ? '' : ' is-off'}` })
  row.appendChild(el('span', { className: 'sb-opt-plus', 'aria-hidden': 'true' }, '+'))
  const ta = el('textarea', {
    className: 'sb-ak-ta sb-opt-ta',
    rows: 1,
    placeholder: 'Other…',
    'aria-label': `Other answer for: ${q.prompt}`,
    'data-focus-key': `ak-other-${ctx.ask.id}-${q.key}`,
    disabled: !ctx.interactive,
  })
  ta.value = current?.other ?? ''
  ta.addEventListener('input', () => akCommit(ctx, q, akSetOther(akCurrent(ctx, q), q, ta.value)))
  row.appendChild(ta)
  return row
}

function akTextAnswer(ctx: AkCtx, q: UiQuestion, current: UiAnswerInput | undefined): HTMLElement {
  const ta = el('textarea', {
    className: 'sb-ak-ta sb-ak-free',
    rows: 2,
    placeholder: 'Your answer',
    'aria-label': q.prompt,
    'data-focus-key': `ak-text-${ctx.ask.id}-${q.key}`,
    disabled: !ctx.interactive,
  })
  ta.value = current?.text ?? ''
  ta.addEventListener('input', () => akCommit(ctx, q, akSetText(akCurrent(ctx, q), q, ta.value)))
  return ta
}

function akSays(ctx: AkCtx, lines: readonly AkSaysLine[]): HTMLElement | null {
  if (lines.length === 0) return null
  const wrap = el('div', { className: 'sb-q-says' })
  for (const l of lines) {
    const label = l.kind === 'other' ? 'other: ' : l.kind === 'note' ? 'note: ' : ''
    const row = el('div', { className: 'sb-q-say' })
    row.appendChild(agentLogo(l.by.actor, { size: 16, harness: akHarness(ctx.state, l.by.actor), label: akWhoName(ctx.state, l.by) }))
    row.appendChild(el('span', { className: 'sb-q-say-text' }, `${label}${l.text}`))
    wrap.appendChild(row)
  }
  return wrap
}

function akQuestionCard(ctx: AkCtx, q: UiQuestion, index: number, total: number): HTMLElement {
  const { ask } = ctx
  const current = akCurrent(ctx, q)
  const draftAns = akDraft(ctx)?.body.answers?.find((a) => a.question === q.key)
  const sentOnly = draftAns === undefined
  const selected = new Set(current?.selected ?? [])
  const others = akOtherPicks(q, ctx.viewer)
  const tag = akQuestionTag(ask, q)
  const opts = q.options ?? []
  const pictures = opts.some((o) => o.image !== undefined)
  const skipped = current?.skipped === true

  const card = el('fieldset', { className: `sb-q${skipped ? ' is-skipped' : ''}`, 'data-question': q.key })
  const eyebrow = el('div', { className: 'sb-q-eye' }, el('span', { className: 'sb-eyebrow' }, akEyebrow(index, total, q.kind)))
  const tags = el('span', { className: 'sb-q-tags' })
  if (ask.decision) tags.appendChild(akTag('Records a decision', 'decision'))
  tags.appendChild(akTag(tag.label, tag.tone))
  eyebrow.appendChild(tags)
  card.appendChild(eyebrow)

  card.appendChild(el('legend', { className: 'sb-q-prompt' }, q.prompt))
  if (q.detail) card.appendChild(el('div', { className: 'sb-q-detail' }, q.detail))
  if (ask.holds.length > 0) {
    card.appendChild(el('div', { className: 'sb-q-holds' }, `Holds up: ${ask.holds.map((h) => `#${h}`).join(', ')}`))
  }

  if (q.kind === 'text' || opts.length === 0) {
    card.appendChild(akTextAnswer(ctx, q, current))
  } else {
    const list = el('div', { className: pictures ? 'sb-tiles' : 'sb-opts', role: q.kind === 'multi' ? 'group' : 'radiogroup', 'aria-label': q.prompt })
    for (const opt of opts) {
      list.appendChild(pictures ? akOptionTile(ctx, q, opt, selected, sentOnly, others) : akOptionRow(ctx, q, opt, selected, sentOnly, others))
    }
    card.appendChild(list)
    if (q.allowOther !== false && (ctx.interactive || current?.other)) card.appendChild(akOtherRow(ctx, q, current))
    for (const opt of opts) {
      if (opt.why) card.appendChild(el('div', { className: 'sb-q-why' }, `Why ${opt.label}: ${opt.why}`))
    }
  }

  const says = akSays(ctx, akOtherSays(q, ctx.viewer))
  if (says) card.appendChild(says)

  const status = akQuestionStatus(q, draftAns, ctx.viewer, akDraft(ctx)?.updatedAt ?? null)
  const foot = el('div', { className: 'sb-q-foot' })
  if (ctx.interactive) {
    const noteKey = `${ask.id}:${q.key}`
    const noteWrap = el('div', { className: 'sb-q-note' })
    const showNote = !!current?.note || akNoteOpen.has(noteKey)
    if (!showNote) noteWrap.hidden = true
    const noteTa = el('textarea', {
      className: 'sb-ak-ta',
      rows: 2,
      placeholder: 'Add a note for the asker',
      'aria-label': `Note for: ${q.prompt}`,
      'data-focus-key': `ak-note-${ask.id}-${q.key}`,
    })
    noteTa.value = current?.note ?? ''
    noteTa.addEventListener('input', () => akCommit(ctx, q, akSetNote(akCurrent(ctx, q), q, noteTa.value)))
    noteWrap.appendChild(noteTa)
    card.appendChild(noteWrap)

    const noteBtn = el('button', { type: 'button', className: 'sb-ak-ghost', 'aria-expanded': showNote ? 'true' : 'false' }, showNote ? 'Hide note' : 'Add note')
    noteBtn.addEventListener('click', () => {
      const open = noteWrap.hidden
      noteWrap.hidden = !open
      if (open) akNoteOpen.add(noteKey)
      else akNoteOpen.delete(noteKey)
      noteBtn.setAttribute('aria-expanded', open ? 'true' : 'false')
      noteBtn.textContent = open ? 'Hide note' : 'Add note'
      if (open) noteTa.focus()
    })
    const skipBtn = el('button', { type: 'button', className: 'sb-ak-ghost' }, skipped ? 'Unskip' : 'Skip')
    skipBtn.addEventListener('click', () => akCommit(ctx, q, akToggleSkip(akCurrent(ctx, q), q)))
    foot.appendChild(noteBtn)
    foot.appendChild(skipBtn)
  } else if (current?.note) {
    card.appendChild(el('div', { className: 'sb-q-say-text' }, `note: ${current.note}`))
  }
  foot.appendChild(el('span', { className: `sb-q-status is-${status.kind}` }, status.label))
  card.appendChild(foot)
  return card
}

/** The ask a message carries (banner, question cards, footer), or null when it carries none. */
export function akRenderAsk(msg: UiMessageView, state: UiState, actions: UiActions): HTMLElement | null {
  const ask = msg.ask
  if (!ask) return null
  if (ask.kind === 'fyi' && ask.questions.length === 0 && !ask.stopped) return null

  const me = state.me
  const role = akViewerRole(msg.by, ask, me)
  const interactive = akCanAnswer(ask, me) && role !== 'asker'
  const refs = new Map<string, UiArtifactRef>()
  for (const r of msg.artifacts ?? []) refs.set(r.id, r)
  const ctx: AkCtx = {
    msg,
    ask,
    state,
    actions,
    target: { re: ask.id, root: msg.thread || msg.id, channel: msg.channel },
    interactive,
    viewer: me?.actor ?? null,
    refs,
  }

  const root = el('section', { className: `sb-ask sb-ask-${ask.state}`, 'data-ask': ask.id, 'aria-label': `${akKindLabel(ask.kind)} ask` })
  if (ask.stopped && ask.state === 'open') {
    const banner = el('div', { className: 'sb-ask-stop', role: 'status' })
    banner.appendChild(el('strong', {}, 'Stopped'))
    banner.appendChild(el('span', {}, ` ${ask.stopped}`))
    root.appendChild(banner)
  }

  const head = el('div', { className: 'sb-ask-head' }, el('span', { className: 'sb-ask-line' }, akHeadLine(ask)))
  if (ask.questions.length === 0) {
    const tag = akQuestionTag(ask, { answers: [] })
    const tags = el('span', { className: 'sb-q-tags' })
    if (ask.decision) tags.appendChild(akTag('Records a decision', 'decision'))
    tags.appendChild(akTag(tag.label, tag.tone))
    head.appendChild(tags)
  }
  root.appendChild(head)

  ask.questions.forEach((q, i) => root.appendChild(akQuestionCard(ctx, q, i, ask.questions.length)))

  const note = akStepInNote(role, ask, me)
  const acts = el('div', { className: 'sb-ask-acts' })
  if (note) acts.appendChild(el('span', { className: 'sb-ask-note' }, note))
  else if (!interactive && ask.state === 'open' && role === 'reader') {
    acts.appendChild(el('span', { className: 'sb-ask-note' }, 'Read-only: this ask is not addressed to you.'))
  }
  if (akCanDecline(ask)) {
    const decline = el('button', { type: 'button', className: 'sb-ak-ghost', title: 'Tell the asker you cannot help with this' }, 'Decline')
    decline.addEventListener('click', () => void actions.declineAsk(ask.id))
    acts.appendChild(decline)
  }
  if (akCanWithdraw(msg.by, ask, me)) {
    const withdraw = el('button', { type: 'button', className: 'sb-ak-ghost', title: 'Close this ask without an answer' }, 'Withdraw')
    withdraw.addEventListener('click', () => void actions.withdrawAsk(ask.id))
    acts.appendChild(withdraw)
  }
  if (acts.childNodes.length > 0) root.appendChild(acts)
  return root
}

// ---------------------------------------------------------------------------------------------
// Response summary
// ---------------------------------------------------------------------------------------------

function akFindMessage(state: UiState, id: string): UiMessageView | null {
  const t = state.activeThread
  if (t) {
    if (t.message.id === id) return t.message
    for (const r of t.replies) if (r.id === id) return r
  }
  for (const m of state.channelMessages) if (m.id === id) return m
  return null
}

/** The artifact this response's annotations most likely sit on: the first thread artifact that has any. */
function akAnnotatedArtifact(msg: UiMessageView, state: UiState): UiArtifactRef | null {
  const pool: UiArtifactRef[] = []
  const t = state.activeThread
  const rootId = msg.thread || msg.id
  if (t && t.message.id === rootId) {
    for (const m of [t.message, ...t.replies]) {
      if (m.id !== msg.id) pool.push(...(m.artifacts ?? []))
    }
  }
  pool.push(...(msg.artifacts ?? []))
  return pool.find((r) => r.unavailable !== true && r.annotations > 0) ?? pool.find((r) => r.unavailable !== true) ?? null
}

/** A one-line summary of what a response delivered (answers, annotation count, verdict), or null. */
export function akRenderResponse(msg: UiMessageView, state: UiState, actions: UiActions): HTMLElement | null {
  const resp: UiResponse | undefined = msg.response
  if (!resp) return null
  const askMsg = resp.ask ? akFindMessage(state, resp.ask) : null
  const prompts = new Map<string, string>()
  for (const q of askMsg?.ask?.questions ?? []) prompts.set(q.key, q.prompt)

  const root = el('section', { className: 'sb-resp', 'aria-label': 'Response summary' })
  for (const a of resp.answers) {
    root.appendChild(el('div', { className: 'sb-resp-line' }, akAnswerLine(prompts.get(a.question) ?? a.question, a)))
    if (a.note) root.appendChild(el('div', { className: 'sb-resp-note' }, `note: ${a.note}`))
  }

  const chips = el('div', { className: 'sb-resp-chips' })
  if (resp.verdict) {
    chips.appendChild(el('span', { className: `sb-badge sb-verdict sb-verdict-${resp.verdict}` }, AK_VERDICT_LABELS[resp.verdict] ?? resp.verdict))
  }
  if (resp.annotations > 0) {
    const label = resp.annotations === 1 ? '1 annotation' : `${resp.annotations} annotations`
    const btn = el('button', { type: 'button', className: 'sb-ak-link' }, label)
    btn.addEventListener('click', () => {
      const ref = akAnnotatedArtifact(msg, state)
      if (!ref) return
      actions.openArtifact({ artifactId: ref.id, version: ref.version, mode: 'beside', target: null, focusAnnotation: null })
    })
    chips.appendChild(btn)
  }
  const who = akAssuranceNote(resp.assurance, resp.byKind)
  if (who) chips.appendChild(el('span', { className: 'sb-resp-flag' }, who))
  if (chips.childNodes.length > 0) root.appendChild(chips)

  if (resp.overrides) root.appendChild(el('div', { className: 'sb-resp-flag is-override' }, 'Overrides the earlier answer.'))
  if (resp.ask !== null && !resp.counted) {
    root.appendChild(el('div', { className: 'sb-resp-flag is-uncounted' }, 'Did not count toward the ask.'))
  }
  return root.childNodes.length > 0 ? root : null
}
