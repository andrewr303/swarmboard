import { describe, expect, it } from 'vitest'
import {
  compareInboxRows,
  INBOX_SECTION_LABELS,
  INBOX_SECTIONS,
  inboxSectionOf,
  isAskStale,
  type InboxAskFacts,
  type InboxThreadSummary,
} from '../../../src/core/collab/inbox-sections.ts'

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0)
const HOUR = 3600_000

function ask(over: Partial<InboxAskFacts> = {}): InboxAskFacts {
  return { kind: 'question', stopped: false, holds: 0, waitingOnViewer: false, ownAgentStuck: false, viewerIsAsker: false, viewerIsRecipient: false, ...over }
}
function thread(over: Partial<InboxThreadSummary> = {}): InboxThreadSummary {
  return { asks: [], viewerSentLast: null, unread: 0, hasDraft: false, lastAtMs: NOW, root: 1, ...over }
}

describe('inbox sections', () => {
  it('lists the sections in display order with their labels', () => {
    expect(INBOX_SECTIONS).toEqual(['stopped', 'holding', 'waiting', 'sent', 'new', 'between', 'quiet'])
    expect(INBOX_SECTION_LABELS.stopped).toBe('Stopped on you')
    expect(INBOX_SECTION_LABELS.between).toBe('Between agents')
  })

  it('rule 1: an ask waiting on the viewer is stopped, then holding, then waiting', () => {
    expect(inboxSectionOf(thread({ asks: [ask({ waitingOnViewer: true, viewerIsRecipient: true, stopped: true })] }), NOW)).toBe('stopped')
    expect(inboxSectionOf(thread({ asks: [ask({ waitingOnViewer: true, viewerIsRecipient: true, holds: 3 })] }), NOW)).toBe('holding')
    expect(inboxSectionOf(thread({ asks: [ask({ waitingOnViewer: true, viewerIsRecipient: true })] }), NOW)).toBe('waiting')
  })

  it('rule 1: with several asks the most urgent one decides', () => {
    const asks = [ask({ waitingOnViewer: true, viewerIsRecipient: true }), ask({ waitingOnViewer: true, viewerIsRecipient: true, stopped: true })]
    expect(inboxSectionOf(thread({ asks }), NOW)).toBe('stopped')
    const holding = [ask({ waitingOnViewer: true, viewerIsRecipient: true }), ask({ waitingOnViewer: true, viewerIsRecipient: true, holds: 1 })]
    expect(inboxSectionOf(thread({ asks: holding }), NOW)).toBe('holding')
  })

  it("rule 1: an owner sees their own agent's long-stopped ask as stopped on them", () => {
    expect(inboxSectionOf(thread({ asks: [ask({ ownAgentStuck: true, stopped: true })] }), NOW)).toBe('stopped')
  })

  it('rule 1 beats everything else', () => {
    const summary = thread({ asks: [ask({ waitingOnViewer: true, viewerIsRecipient: true })], viewerSentLast: { atMs: NOW, isResponseOrAsk: true }, unread: 4, hasDraft: true })
    expect(inboxSectionOf(summary, NOW)).toBe('waiting')
  })

  it('rule 2: the viewer answered or asked last within 24 hours', () => {
    expect(inboxSectionOf(thread({ viewerSentLast: { atMs: NOW - HOUR, isResponseOrAsk: true } }), NOW)).toBe('sent')
    expect(inboxSectionOf(thread({ viewerSentLast: { atMs: NOW - 25 * HOUR, isResponseOrAsk: true } }), NOW)).toBe('quiet')
    expect(inboxSectionOf(thread({ viewerSentLast: { atMs: NOW - HOUR, isResponseOrAsk: false } }), NOW)).toBe('quiet')
  })

  it("rule 2: the viewer's own open ask reads as sent while it is the newest message", () => {
    const summary = thread({ asks: [ask({ viewerIsAsker: true })], viewerSentLast: { atMs: NOW - HOUR, isResponseOrAsk: true } })
    expect(inboxSectionOf(summary, NOW)).toBe('sent')
  })

  it('rule 3: an ask the viewer neither sent nor receives is between agents', () => {
    expect(inboxSectionOf(thread({ asks: [ask()], unread: 2 }), NOW)).toBe('between')
    // An answered recipient is not "between".
    expect(inboxSectionOf(thread({ asks: [ask({ viewerIsRecipient: true })] }), NOW)).toBe('quiet')
    expect(inboxSectionOf(thread({ asks: [ask({ viewerIsAsker: true })] }), NOW)).toBe('quiet')
  })

  it('rules 4 to 6: unread or a draft is new, the rest is quiet', () => {
    expect(inboxSectionOf(thread({ unread: 1 }), NOW)).toBe('new')
    expect(inboxSectionOf(thread({ hasDraft: true }), NOW)).toBe('new')
    expect(inboxSectionOf(thread(), NOW)).toBe('quiet')
  })

  it('an ask is stale after its fallback time or 24 hours, whichever is longer', () => {
    expect(isAskStale(NOW - 23 * HOUR, null, NOW)).toBe(false)
    expect(isAskStale(NOW - 25 * HOUR, null, NOW)).toBe(true)
    expect(isAskStale(NOW - 25 * HOUR, 600, NOW)).toBe(true)
    expect(isAskStale(NOW - 2 * HOUR, 600, NOW)).toBe(false)
    expect(isAskStale(NOW - 30 * HOUR, 48 * 3600, NOW)).toBe(false)
    expect(isAskStale(NOW - 49 * HOUR, 48 * 3600, NOW)).toBe(true)
  })

  it('sorts newest activity first, then the newer thread', () => {
    const rows = [
      { lastAtMs: 1, root: 9 },
      { lastAtMs: 5, root: 2 },
      { lastAtMs: 5, root: 7 },
    ]
    expect([...rows].sort(compareInboxRows)).toEqual([
      { lastAtMs: 5, root: 7 },
      { lastAtMs: 5, root: 2 },
      { lastAtMs: 1, root: 9 },
    ])
  })
})
