// Inbox placement (pure: no imports, no clock, no I/O).
//
// Every thread a viewer can read lands in exactly one section. Placement is a function of a small
// per-thread summary, so the list is deterministic, cheap to compute and easy to test. The first rule
// that matches wins.

export type InboxSection = 'stopped' | 'holding' | 'waiting' | 'sent' | 'new' | 'between' | 'quiet'

/** Display order. */
export const INBOX_SECTIONS: readonly InboxSection[] = ['stopped', 'holding', 'waiting', 'sent', 'new', 'between', 'quiet']

export const INBOX_SECTION_LABELS: Readonly<Record<InboxSection, string>> = {
  stopped: 'Stopped on you',
  holding: 'Holding up work',
  waiting: 'Waiting on you',
  sent: 'Sent',
  new: 'New since you looked',
  between: 'Between agents',
  quiet: 'Quiet',
}

const DAY_MS = 24 * 60 * 60 * 1000

/** How long an owner's own agent may sit stopped on a peer before the owner sees it as theirs to unblock. */
export const OWN_AGENT_STUCK_AFTER_MS = 10 * 60 * 1000

/** The viewer's own newest message keeps a thread under Sent for this long. */
export const SENT_WINDOW_MS = DAY_MS

/** Facts about one actionable ask in a thread (open, not `fyi`, not stale), as the viewer sees it. */
export interface InboxAskFacts {
  readonly kind: string
  readonly stopped: boolean
  readonly holds: number
  /** The viewer is a recipient who has neither answered nor declined. */
  readonly waitingOnViewer: boolean
  /**
   * The viewer is a person, the asker is one of the viewer's own agents, the ask is stopped and has been
   * for more than ten minutes: the viewer is not a recipient, but their agent is stuck.
   */
  readonly ownAgentStuck: boolean
  readonly viewerIsAsker: boolean
  readonly viewerIsRecipient: boolean
}

export interface InboxThreadSummary {
  /** Only actionable asks. */
  readonly asks: readonly InboxAskFacts[]
  /** Set when the viewer wrote the newest message of the thread. */
  readonly viewerSentLast: { readonly atMs: number; readonly isResponseOrAsk: boolean } | null
  /** Unacknowledged notifications for the viewer in this thread. */
  readonly unread: number
  readonly hasDraft: boolean
  readonly lastAtMs: number
  readonly root: number
}

/**
 * An open ask stops waiting on anyone once it is older than its fallback time, or 24 hours when it has
 * none (or a shorter one). Nothing nags forever, and no scheduler is needed: staleness is read off the clock.
 */
export function isAskStale(createdAtMs: number, fallbackAfterSeconds: number | null, nowMs: number): boolean {
  const fallbackMs = fallbackAfterSeconds !== null && fallbackAfterSeconds > 0 ? fallbackAfterSeconds * 1000 : 0
  return nowMs - createdAtMs > Math.max(fallbackMs, DAY_MS)
}

/** The section a thread belongs to for one viewer. First matching rule wins. */
export function inboxSectionOf(summary: InboxThreadSummary, nowMs: number): InboxSection {
  // 1. Something is waiting on the viewer: the most urgent ask decides.
  let waiting = false
  let holding = false
  for (const ask of summary.asks) {
    if (!ask.waitingOnViewer && !ask.ownAgentStuck) continue
    if (ask.stopped) return 'stopped'
    if (ask.holds > 0) holding = true
    waiting = true
  }
  if (holding) return 'holding'
  if (waiting) return 'waiting'

  // 2. The viewer answered or asked last, recently: it is on its way to the other side.
  const sent = summary.viewerSentLast
  if (sent !== null && sent.isResponseOrAsk && nowMs - sent.atMs <= SENT_WINDOW_MS) return 'sent'

  // 3. Agents are waiting on each other; the viewer may step in.
  for (const ask of summary.asks) {
    if (!ask.viewerIsAsker && !ask.viewerIsRecipient) return 'between'
  }

  // 4 and 5. Something new to read, or something the viewer started and has not sent.
  if (summary.unread > 0 || summary.hasDraft) return 'new'

  return 'quiet'
}

/** Newest activity first, then the newer thread. */
export function compareInboxRows(
  a: { readonly lastAtMs: number; readonly root: number },
  b: { readonly lastAtMs: number; readonly root: number },
): number {
  if (a.lastAtMs !== b.lastAtMs) return b.lastAtMs - a.lastAtMs
  return b.root - a.root
}
