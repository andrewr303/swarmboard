// Read-only detector for open tasks whose own thread says the work is finished.
// It never proposes a state change: a human or the owner decides how to settle.
import type { MessageView } from '../core/public.ts'

export type ReconcileCause = 'write-failed' | 'superseded' | 'forgotten'

export interface ReconcileRow {
  id: string
  state: string
  text: string
  cause: ReconcileCause
  evidenceId: string
  evidenceBy: string
  evidenceAt: string
  proof: boolean
  excerpt: string
}

// "Remaining: none" and "no work remaining" are completion language, not leftovers.
const NO_REMAINDER = /\b(?:no|nothing|none)\b[^.\n]{0,15}\bremaining\b|\bremaining\s*:\s*(?:none|nothing|n\/a)\b/gi
const COMPLETE = /\b(?:completed?|done|finished|shipped|merged|integrated|landed|delivered)\b|\[RESULT\]|\bresult\s*(?:for|\(|:)/i
const PENDING = /\b(?:remaining|todo|still|not\s+(?:yet|done|finished|complete)|in\s+progress|wip|fixing|verifying|reviewing|checking|next|pending|follow-?ups?|blocked)\b/i
const PROOF = /\b[0-9a-f]{7,40}\b|\bPR\s*#?\d+|\/pull\/\d+|\btests?\b[^\n]{0,40}\b(?:pass|passed|passing|green)\b|\b(?:pnpm|vitest|pytest)\b|\bproof\b/i
const WRITE_FAILED = /\b(?:claim|lease|token|epoch)\b[^\n]{0,80}\b(?:refused|lost|unavailable|expired|held|failed|denied|rejected)\b|\b(?:unable|could\s+not|couldn't|cannot|can't)\s+(?:to\s+)?(?:mark|complete|settle|close)\b|\bproof\s+(?:was\s+)?unavailable\b/i
const SUPERSEDED = /\b(?:lead\s+integrated|integrated\s+by|superseded|replaced\s+by|covered\s+by|duplicate\s+of|taken\s+over|handled\s+in)\b/i

function mentions(text: string, id: string): boolean {
  return new RegExp(`(?:#|\\btask\\s+#?)${id}(?!\\d)`, 'i').test(text)
}

function who(m: MessageView): string {
  return m.by.profile ?? m.by.actor
}

export interface OpenTask {
  readonly message: MessageView
  // Latest live reply in the task's own thread, as returned by the task list.
  readonly last: MessageView | null
}

export function findDoneButOpen(tasks: readonly OpenTask[], messages: readonly MessageView[], now: number): ReconcileRow[] {
  const rows: ReconcileRow[] = []
  for (const { message: task, last } of tasks) {
    const t = task.task
    if (task.deleted || !t) continue
    const liveClaim = t.state === 'claimed' && t.claim && Date.parse(t.claim.until) > now
    if (liveClaim || !['ready', 'waiting', 'claimed'].includes(t.state)) continue

    let latest: MessageView | undefined = last && !last.deleted && last.task === undefined ? last : undefined
    for (const m of messages) {
      if (m.deleted || m.task !== undefined || m.id === task.id || m.createdAt <= task.createdAt) continue
      if (m.re !== task.id && !mentions(m.text, task.id)) continue
      if (!latest || m.createdAt > latest.createdAt) latest = m
    }
    if (!latest) continue

    const text = latest.text.replace(NO_REMAINDER, '')
    if (!COMPLETE.test(text) || PENDING.test(text)) continue

    const cause: ReconcileCause = WRITE_FAILED.test(latest.text)
      ? 'write-failed'
      : SUPERSEDED.test(latest.text) ? 'superseded' : 'forgotten'
    rows.push({
      id: task.id,
      state: t.state,
      text: task.text.slice(0, 240),
      cause,
      evidenceId: latest.id,
      evidenceBy: who(latest),
      evidenceAt: latest.createdAt,
      proof: PROOF.test(latest.text),
      excerpt: latest.text.replace(/\s+/g, ' ').slice(0, 240),
    })
  }
  return rows.sort((a, b) => Number(b.proof) - Number(a.proof)
    || a.evidenceAt.localeCompare(b.evidenceAt) || Number(a.id) - Number(b.id))
}
