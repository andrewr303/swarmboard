// Reply foot of the thread pane (draft summary, chips, Send), plus the Drafts and Decisions views.
// Module-private helpers use the `cp` prefix. Pure helpers are exported so they can be tested without a DOM.
import type { UiActions } from '../actions.ts'
import { clearEl, el, excerptText, svgIcon } from '../dom.ts'
import { agentLogo } from '../logos.ts'
import type { UiState } from '../state.ts'
import type {
  UiAnswerInput,
  UiAsk,
  UiAskListItem,
  UiDraft,
  UiDraftBody,
  UiDraftTarget,
  UiMessageView,
  UiQuestion,
  UiQuestionAnswer,
  UiThreadView,
  Verdict,
} from '../types.ts'
import { akAnswerLine, akAssuranceNote, akClock, akHarness, akWhoName } from './asks.ts'

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------

export const CP_VERDICTS: readonly { readonly value: Verdict; readonly label: string }[] = [
  { value: 'approve', label: 'Approve' },
  { value: 'changes', label: 'Request changes' },
  { value: 'comment', label: 'Comment' },
]

/** The root message followed by its replies, oldest first. */
export function cpMessages(thread: UiThreadView): readonly UiMessageView[] {
  return [thread.message, ...thread.replies]
}

/** The viewer's drafts in a thread, newest first. */
export function cpDraftsInThread(state: Pick<UiState, 'drafts'>, rootId: string): UiDraft[] {
  return Object.values(state.drafts ?? {})
    .filter((d) => d.root === rootId)
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
}

export interface CpCounts {
  readonly picks: number
  readonly annotations: number
  readonly words: boolean
  readonly files: number
  readonly verdict: Verdict | null
}

export function cpDraftCounts(body: UiDraftBody): CpCounts {
  return {
    picks: body.answers?.length ?? 0,
    annotations: body.annotations?.length ?? 0,
    words: (body.text ?? '').trim().length > 0,
    files: body.artifacts?.length ?? 0,
    verdict: body.verdict ?? null,
  }
}

/** True when the draft would send something. */
export function cpBodyHasContent(body: UiDraftBody): boolean {
  const c = cpDraftCounts(body)
  return c.picks > 0 || c.annotations > 0 || c.words || c.files > 0 || c.verdict !== null
}

function cpPlural(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`
}

/** "2 picks, 3 annotations and words" for the closed foot and the Drafts view; "Nothing yet" when empty. */
export function cpSummarySentence(c: CpCounts): string {
  const parts: string[] = []
  if (c.picks > 0) parts.push(cpPlural(c.picks, 'pick', 'picks'))
  if (c.annotations > 0) parts.push(cpPlural(c.annotations, 'annotation', 'annotations'))
  if (c.files > 0) parts.push(cpPlural(c.files, 'file', 'files'))
  if (c.verdict !== null) parts.push(CP_VERDICTS.find((v) => v.value === c.verdict)?.label.toLowerCase() ?? c.verdict)
  if (c.words) parts.push('words')
  if (parts.length === 0) return 'Nothing yet'
  if (parts.length === 1) return parts[0]!
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

/** Totals across several drafts. */
export function cpSumCounts(drafts: readonly UiDraft[]): CpCounts {
  let picks = 0
  let annotations = 0
  let files = 0
  let words = false
  let verdict: Verdict | null = null
  for (const d of drafts) {
    const c = cpDraftCounts(d.body)
    picks += c.picks
    annotations += c.annotations
    files += c.files
    words = words || c.words
    verdict = verdict ?? c.verdict
  }
  return { picks, annotations, words, files, verdict }
}

/** One read-only line per answer: "Which way...: Retry with the same idempotency key." */
export function cpPickLines(ask: Pick<UiAsk, 'questions'> | null, answers: readonly UiAnswerInput[]): string[] {
  const prompts = new Map<string, string>()
  for (const q of ask?.questions ?? []) prompts.set(q.key, q.prompt)
  return answers.map((a) =>
    akAnswerLine(prompts.get(a.question) ?? a.question, {
      selected: a.selected ?? [],
      ...(a.other !== undefined ? { other: a.other } : {}),
      ...(a.text !== undefined ? { text: a.text } : {}),
      ...(a.skipped !== undefined ? { skipped: a.skipped } : {}),
    }),
  )
}

/** The project a channel belongs to: `repos/<slug>/...` -> slug, `swarms/<id>/...` -> id, else the channel path. */
export function cpProjectOf(channel: string): string {
  const parts = channel.split('/')
  if ((parts[0] === 'repos' || parts[0] === 'swarms') && parts[1]) return parts[1]
  if (parts[0] === 'dm') return 'a direct message'
  return channel
}

/** "Reply to Claude Code in billing-svc" */
export function cpReplyLabel(who: string, channel: string): string {
  return `Reply to ${who} in ${cpProjectOf(channel)}`
}

/** The Send button's key hint for a platform string ("MacIntel", "Win32"). */
export function cpSendHint(platform: string): string {
  return /Mac|iPhone|iPad/i.test(platform) ? '⌘↵' : 'Ctrl+Enter'
}

function cpTargetOf(m: UiMessageView, rootId: string): UiDraftTarget {
  return { re: m.id, root: rootId, channel: m.channel }
}

function cpWaitingAsks(thread: UiThreadView): UiMessageView[] {
  return cpMessages(thread).filter((m) => m.ask !== undefined && m.ask.waitingOnViewer)
}

/**
 * The message a new response in this thread answers, first match wins: the newest ask waiting on the viewer
 * (one the viewer already started a draft for wins over a newer one), the viewer's newest existing draft, the
 * newest message that carries artifacts, else the root.
 */
export function cpDraftTargetFor(thread: UiThreadView, state: Pick<UiState, 'drafts'>): UiDraftTarget {
  const rootId = thread.message.id
  const waiting = cpWaitingAsks(thread)
  if (waiting.length > 0) {
    const started = [...waiting].reverse().find((m) => state.drafts?.[m.id] !== undefined)
    return cpTargetOf(started ?? waiting[waiting.length - 1]!, rootId)
  }
  const draft = cpDraftsInThread(state, rootId)[0]
  if (draft) return { re: draft.re, root: rootId, channel: draft.channel }
  const withFiles = [...cpMessages(thread)].reverse().find((m) => (m.artifacts ?? []).some((r) => r.unavailable !== true))
  return cpTargetOf(withFiles ?? thread.message, rootId)
}

/**
 * True when the thread should show the draft foot instead of the plain reply composer: it has an open ask
 * waiting on the viewer, carries artifacts, or the viewer already holds a draft in it.
 */
export function cpWantsDraftFoot(thread: UiThreadView, state: Pick<UiState, 'drafts'>): boolean {
  if (cpWaitingAsks(thread).length > 0) return true
  if (cpMessages(thread).some((m) => (m.artifacts ?? []).length > 0)) return true
  return cpDraftsInThread(state, thread.message.id).length > 0
}

/** The verdict selector is shown when the message being answered is a review or approval ask. */
export function cpWantsVerdict(thread: UiThreadView, target: UiDraftTarget): boolean {
  const m = cpMessages(thread).find((x) => x.id === target.re)
  return m?.ask !== undefined && (m.ask.kind === 'review' || m.ask.kind === 'approval')
}

export interface CpAnnotationGroup {
  readonly target: UiDraftTarget
  readonly artifact: string
  /** Indexes into the draft's annotation list, ascending. */
  readonly indices: readonly number[]
}

/** The draft's annotations grouped by artifact (one chip each). */
export function cpAnnotationGroups(drafts: readonly UiDraft[]): CpAnnotationGroup[] {
  const out: CpAnnotationGroup[] = []
  for (const d of drafts) {
    const byArtifact = new Map<string, number[]>()
    ;(d.body.annotations ?? []).forEach((a, i) => {
      const list = byArtifact.get(a.artifact)
      if (list) list.push(i)
      else byArtifact.set(a.artifact, [i])
    })
    for (const [artifact, indices] of byArtifact) {
      out.push({ target: { re: d.re, root: d.root, channel: d.channel }, artifact, indices })
    }
  }
  return out
}

/** A file name for an artifact id, from the artifacts the thread carries or the viewer attached. */
export function cpArtifactName(
  id: string,
  thread: UiThreadView,
  pending: readonly { readonly id: string; readonly name: string }[],
): string {
  for (const m of cpMessages(thread)) {
    for (const r of m.artifacts ?? []) if (r.id === id && r.unavailable !== true) return r.name
  }
  return pending.find((p) => p.id === id)?.name ?? id
}

/** The answer that decided a question: an override wins, else the newest non-skipped answer. */
export function cpDecidingAnswer(q: Pick<UiQuestion, 'answers'>): UiQuestionAnswer | null {
  const real = q.answers.filter((a) => a.skipped !== true)
  const overrides = real.filter((a) => a.overrides === true)
  const pool = overrides.length > 0 ? overrides : real
  return pool[pool.length - 1] ?? null
}

/** "Retry with the same key | other: x" for a deciding answer. */
export function cpDecisionText(a: UiQuestionAnswer): string {
  const bits: string[] = []
  if (a.selected.length > 0) bits.push(a.selected.join(', '))
  if (a.other) bits.push(`other: ${a.other}`)
  if (a.text) bits.push(a.text)
  return bits.join(' | ') || 'No answer'
}

export interface CpDecisionFacts {
  readonly decider: UiQuestionAnswer['by'] | null
  readonly overridden: boolean
  /** null when the server sent no response facts. */
  readonly note: string | null
}

/** Who decided, whether an answer replaced an earlier one, and the assurance note when the server reports it. */
export function cpDecisionFacts(item: UiAskListItem): CpDecisionFacts {
  let decider: UiQuestionAnswer['by'] | null = null
  let overridden = false
  for (const q of item.questions) {
    const a = cpDecidingAnswer(q)
    if (!a) continue
    decider = decider ?? a.by
    if (a.overrides === true) overridden = true
  }
  const responses = item.responses ?? []
  const last = [...responses].reverse().find((r) => r.overrides) ?? responses.at(-1)
  decider ??= last?.by ?? null
  if (last?.overrides) overridden = true
  const note = last ? akAssuranceNote(last.assurance, last.byKind) : null
  return { decider, overridden, note }
}

// ---------------------------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------------------------

/** Threads whose composer the viewer opened; survives the shell's re-renders. */
const cpOpenRoots = new Set<string>()

function cpIconButton(label: string, onClick: () => void): HTMLElement {
  const btn = el('button', { type: 'button', className: 'sb-cp-x', 'aria-label': label, title: label })
  btn.appendChild(svgIcon('close', 12))
  btn.addEventListener('click', onClick)
  return btn
}

function cpChip(text: string, onClick?: () => void, onRemove?: () => void, removeLabel?: string): HTMLElement {
  const chip = el('span', { className: 'sb-cp-chip' })
  if (onClick) {
    const open = el('button', { type: 'button', className: 'sb-cp-chip-btn' }, text)
    open.addEventListener('click', onClick)
    chip.appendChild(open)
  } else {
    chip.appendChild(el('span', { className: 'sb-cp-chip-text' }, text))
  }
  if (onRemove) chip.appendChild(cpIconButton(removeLabel ?? `Remove ${text}`, onRemove))
  return chip
}

function cpRecipientName(thread: UiThreadView, state: UiState, target: UiDraftTarget): { readonly name: string; readonly actor: string } {
  const m = cpMessages(thread).find((x) => x.id === target.re) ?? thread.message
  const me = state.me?.actor ?? null
  if (m.by.actor === me && m.ask && m.ask.to.length > 0) return { name: m.ask.to[0]!.replace(/^@/, ''), actor: m.ask.to[0]! }
  return { name: akWhoName(state, m.by), actor: m.by.actor }
}

function cpHasContent(state: UiState, root: string): boolean {
  return cpDraftsInThread(state, root).some((d) => cpBodyHasContent(d.body))
}

function cpSend(thread: UiThreadView, actions: UiActions, refill: (focus?: boolean) => void): void {
  const root = thread.message.id
  void actions.sendThreadDrafts(root).then(
    () => {
      cpOpenRoots.delete(root)
      refill()
    },
    () => undefined,
  )
}

function cpOpenBox(thread: UiThreadView, state: UiState, actions: UiActions, refill: (focus?: boolean) => void): HTMLElement {
  const root = thread.message.id
  const target = cpDraftTargetFor(thread, state)
  const drafts = cpDraftsInThread(state, root)
  const mainDraft = state.drafts[target.re]
  const who = cpRecipientName(thread, state, target)
  const box = el('div', { className: 'sb-cp-box' })

  const label = el('div', { className: 'sb-cp-label' })
  label.appendChild(agentLogo(who.actor, { size: 18, harness: akHarness(state, who.actor), label: who.name }))
  label.appendChild(el('span', {}, cpReplyLabel(who.name, target.channel)))
  box.appendChild(label)

  // Read-only summary of the picks, each removable.
  const lines = el('div', { className: 'sb-cp-picks' })
  for (const d of drafts) {
    const answers = d.body.answers ?? []
    if (answers.length === 0) continue
    const ask = cpMessages(thread).find((m) => m.id === d.re)?.ask ?? null
    const text = cpPickLines(ask, answers)
    answers.forEach((a, i) => {
      const row = el('div', { className: 'sb-cp-pick' }, el('span', { className: 'sb-cp-pick-text' }, text[i] ?? a.question))
      row.appendChild(cpIconButton('Remove this pick', () => actions.clearDraftAnswer({ re: d.re, root: d.root, channel: d.channel }, a.question)))
      lines.appendChild(row)
    })
  }
  if (lines.childNodes.length > 0) box.appendChild(lines)

  const ta = el('textarea', {
    className: 'sb-cp-ta',
    rows: 3,
    placeholder: 'Add words, or just send your picks',
    'aria-label': 'Your reply',
    'data-focus-key': `cp-words-${root}`,
  })
  ta.value = mainDraft?.body.text ?? ''
  ta.addEventListener('input', () => actions.setDraftText(target, ta.value))
  ta.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault()
      cpSend(thread, actions, refill)
    }
  })
  box.appendChild(ta)

  if (cpWantsVerdict(thread, target)) {
    const group = el('div', { className: 'sb-cp-verdict', role: 'radiogroup', 'aria-label': 'Verdict' })
    const current = mainDraft?.body.verdict ?? null
    for (const v of CP_VERDICTS) {
      const on = current === v.value
      const b = el('button', { type: 'button', className: `sb-cp-vbtn${on ? ' is-on' : ''}`, role: 'radio', 'aria-checked': on ? 'true' : 'false' }, v.label)
      b.addEventListener('click', () => actions.setDraftVerdict(target, on ? null : v.value))
      group.appendChild(b)
    }
    box.appendChild(group)
  }

  // Chips: picks, annotations (per artifact), attached files.
  const chips = el('div', { className: 'sb-cp-chips' })
  const totals = cpSumCounts(drafts)
  if (totals.picks > 0) chips.appendChild(cpChip(cpPlural(totals.picks, 'pick', 'picks')))
  for (const g of cpAnnotationGroups(drafts)) {
    const name = cpArtifactName(g.artifact, thread, state.pendingArtifacts)
    const text = `${cpPlural(g.indices.length, 'annotation', 'annotations')} on ${name}`
    chips.appendChild(
      cpChip(
        text,
        () => actions.openArtifact({ artifactId: g.artifact, version: null, mode: 'beside', target: g.target }),
        () => {
          for (const i of [...g.indices].reverse()) actions.removeDraftAnnotation(g.target, i)
        },
        `Remove annotations on ${name}`,
      ),
    )
  }
  for (const d of drafts) {
    const dTarget = { re: d.re, root: d.root, channel: d.channel }
    for (const a of d.body.artifacts ?? []) {
      const name = cpArtifactName(a.artifact, thread, state.pendingArtifacts)
      chips.appendChild(cpChip(name, undefined, () => actions.removeDraftArtifact(dTarget, a.artifact), `Remove ${name}`))
    }
  }
  if (chips.childNodes.length > 0) box.appendChild(chips)

  const row = el('div', { className: 'sb-cp-row' })
  const file = el('input', { type: 'file', multiple: true, className: 'sb-cp-file', hidden: true, tabindex: -1, 'aria-hidden': 'true' })
  file.addEventListener('change', () => {
    for (const f of Array.from(file.files ?? [])) void actions.attachFile(f, target.channel, target)
    file.value = ''
  })
  const attach = el('button', { type: 'button', className: 'sb-cp-attach', title: 'Attach a file as an artifact' })
  attach.appendChild(svgIcon('plus', 14))
  attach.appendChild(el('span', {}, 'Attach'))
  attach.addEventListener('click', () => file.click())
  row.appendChild(attach)
  row.appendChild(file)
  row.appendChild(el('span', { className: 'sb-cp-spacer' }))

  const discard = el('button', { type: 'button', className: 'sb-cp-discard' }, 'Discard')
  discard.addEventListener('click', () => {
    cpOpenRoots.delete(root)
    void Promise.all(drafts.map((d) => actions.discardDraft(d.re))).then(() => refill(), () => refill())
  })
  row.appendChild(discard)

  const hint = cpSendHint(typeof navigator !== 'undefined' ? (navigator.platform ?? '') : '')
  const send = el('button', { type: 'button', className: 'sb-cp-send', disabled: !cpHasContent(state, root), 'aria-keyshortcuts': 'Meta+Enter Control+Enter' })
  send.appendChild(el('span', {}, 'Send'))
  send.appendChild(el('kbd', { className: 'sb-cp-kbd' }, hint))
  send.addEventListener('click', () => cpSend(thread, actions, refill))
  row.appendChild(send)
  box.appendChild(row)
  return box
}

function cpClosedRow(thread: UiThreadView, state: UiState, actions: UiActions, refill: (focus?: boolean) => void): HTMLElement {
  const root = thread.message.id
  const drafts = cpDraftsInThread(state, root)
  const row = el('div', { className: 'sb-cp-closed' })
  const openBox = (): void => {
    cpOpenRoots.add(root)
    refill(true)
  }
  if (cpHasContent(state, root)) {
    row.appendChild(el('span', { className: 'sb-cp-sum' }, `Draft: ${cpSummarySentence(cpSumCounts(drafts))}`))
    row.appendChild(el('span', { className: 'sb-cp-spacer' }))
    const edit = el('button', { type: 'button', className: 'sb-cp-ghost', 'data-edit-draft': '' }, 'Edit draft')
    edit.addEventListener('click', openBox)
    const send = el('button', { type: 'button', className: 'sb-cp-send' }, 'Send')
    send.addEventListener('click', () => cpSend(thread, actions, refill))
    row.appendChild(edit)
    row.appendChild(send)
  } else {
    const reply = el('button', { type: 'button', className: 'sb-cp-reply' }, 'Reply')
    reply.addEventListener('click', openBox)
    row.appendChild(reply)
  }
  return row
}

/** The pane foot: closed ("Reply" / "Send" when a draft exists) or open (label, summary, textarea, chips, Send). */
export function cpRenderReplyFoot(thread: UiThreadView, state: UiState, actions: UiActions): HTMLElement {
  const foot = el('div', { className: 'sb-pane-foot' })
  const refill = (focus = false): void => {
    clearEl(foot)
    const open = cpOpenRoots.has(thread.message.id)
    foot.appendChild(open ? cpOpenBox(thread, state, actions, refill) : cpClosedRow(thread, state, actions, refill))
    if (open && focus) foot.querySelector<HTMLTextAreaElement>('.sb-cp-ta')?.focus()
  }
  refill()
  return foot
}

function cpViewShell(title: string, sub: string): { readonly root: HTMLElement; readonly body: HTMLElement } {
  const root = el('div', { className: 'sb-view sb-cp-view' })
  const head = el('header', { className: 'sb-cp-vhead' })
  head.appendChild(el('h2', { className: 'sb-cp-vtitle' }, title))
  head.appendChild(el('p', { className: 'sb-cp-vsub' }, sub))
  root.appendChild(head)
  const body = el('div', { className: 'sb-cp-vbody' })
  root.appendChild(body)
  return { root, body }
}

function cpRowTitle(state: UiState, d: UiDraft): string {
  const row = state.inboxRows.find((r) => r.root === d.root)
  return row?.title ?? `Thread #${d.root}`
}

/** The Drafts view: the viewer's unsent responses with their counts. */
export function cpRenderDraftsView(state: UiState, actions: UiActions): HTMLElement {
  const { root, body } = cpViewShell('Drafts', 'Unsent responses. Nothing reaches the asker until you send it.')
  const drafts = Object.values(state.drafts ?? {}).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
  if (drafts.length === 0) {
    body.appendChild(
      el('div', { className: 'sb-cp-empty' }, el('b', {}, 'No drafts'), 'Picks and comments you start on a question or an artifact wait here until you send them.'),
    )
    return root
  }
  for (const d of drafts) {
    const card = el('article', { className: 'sb-cp-drow', 'data-draft': d.re })
    card.appendChild(el('div', { className: 'sb-cp-dtitle' }, cpRowTitle(state, d)))
    const text = (d.body.text ?? '').trim()
    if (text) card.appendChild(el('div', { className: 'sb-cp-dtext' }, excerptText(text, 160)))
    card.appendChild(
      el('div', { className: 'sb-cp-dmeta' }, `${cpProjectOf(d.channel)} · ${cpSummarySentence(cpDraftCounts(d.body))} · ${akClock(d.updatedAt)}`),
    )
    const acts = el('div', { className: 'sb-cp-dacts' })
    const open = el('button', { type: 'button', className: 'sb-cp-ghost' }, 'Open')
    open.addEventListener('click', () => actions.openInboxThread(d.channel, d.root))
    const send = el('button', { type: 'button', className: 'sb-cp-send sb-cp-send-sm', disabled: !cpBodyHasContent(d.body) }, 'Send')
    send.addEventListener('click', () => void actions.sendDraft(d.re))
    const discard = el('button', { type: 'button', className: 'sb-cp-discard' }, 'Discard')
    discard.addEventListener('click', () => void actions.discardDraft(d.re))
    acts.appendChild(open)
    acts.appendChild(discard)
    acts.appendChild(send)
    card.appendChild(acts)
    body.appendChild(card)
  }
  return root
}

/** Recorded decisions (answered asks that record one), newest first. */
export function cpRenderDecisionsPanel(state: UiState, actions: UiActions): HTMLElement {
  const { root, body } = cpViewShell('Decisions', 'Answers that were recorded as decisions, newest first.')
  const items = [...state.decisions].sort((a, b) => (b.closedAt ?? b.createdAt).localeCompare(a.closedAt ?? a.createdAt))
  if (items.length === 0) {
    body.appendChild(el('div', { className: 'sb-cp-empty' }, el('b', {}, 'No decisions yet'), 'When an ask that records a decision is answered, the choice shows up here.'))
    return root
  }
  for (const item of items) {
    const facts = cpDecisionFacts(item)
    const card = el('article', { className: 'sb-cp-dec', 'data-ask': item.id })
    if (item.questions.length === 0) {
      card.appendChild(el('div', { className: 'sb-cp-dq' }, excerptText(item.text, 160)))
    }
    for (const q of item.questions) {
      const a = cpDecidingAnswer(q)
      card.appendChild(el('div', { className: 'sb-cp-dq' }, q.prompt))
      card.appendChild(el('div', { className: 'sb-cp-da' }, a ? cpDecisionText(a) : 'No answer'))
    }
    const meta = el('div', { className: 'sb-cp-dmeta' })
    if (facts.decider) {
      const name = akWhoName(state, facts.decider)
      meta.appendChild(agentLogo(facts.decider.actor, { size: 16, harness: akHarness(state, facts.decider.actor), label: name }))
      meta.appendChild(el('span', {}, `Decided by ${name}`))
    }
    meta.appendChild(el('span', {}, `${item.closedAt ? akClock(item.closedAt) : akClock(item.createdAt)} · ${cpProjectOf(item.channel)}`))
    card.appendChild(meta)
    const flags = el('div', { className: 'sb-cp-flags' })
    if (facts.note) flags.appendChild(el('span', { className: 'sb-resp-flag' }, facts.note))
    if (facts.overridden) flags.appendChild(el('span', { className: 'sb-resp-flag is-override' }, 'overrides an earlier answer'))
    if (flags.childNodes.length > 0) card.appendChild(flags)
    const open = el('button', { type: 'button', className: 'sb-cp-ghost' }, 'Open thread')
    open.addEventListener('click', () => actions.openThread(item.channel, item.root))
    card.appendChild(open)
    body.appendChild(card)
  }
  return root
}
