// The collaboration engine end to end against a real store: artifacts with versions, asks, responses,
// annotations, drafts, the inbox rows and the digest. Every scenario runs through BoardService, as a
// transport would call it.
import { afterEach, describe, expect, it } from 'vitest'
import { BoardError, BoardService, createLocalCaller, SqliteUnifiedStore, type CallerContext } from '../../../src/core/index.ts'

const stores: SqliteUnifiedStore[] = []
afterEach(() => {
  for (const s of stores.splice(0)) s.close()
})

const MIN = 60_000
const HOUR = 60 * MIN

const alice = createLocalCaller({ userId: 'alice', handle: 'alice', owner: true })
const claude = createLocalCaller({ userId: 'alice', handle: 'alice', profile: 'claude' })
const codex = createLocalCaller({ userId: 'alice', handle: 'alice', profile: 'codex' })
const opencode = createLocalCaller({ userId: 'alice', handle: 'alice', profile: 'opencode' })
const bob = createLocalCaller({ userId: 'bob', handle: 'bob' })
const bobAgent = createLocalCaller({ userId: 'bob', handle: 'bob', profile: 'pi' })

function setup(): { board: BoardService; clock: { now: number }; store: SqliteUnifiedStore } {
  const store = new SqliteUnifiedStore({ path: ':memory:' })
  stores.push(store)
  const clock = { now: Date.UTC(2026, 10, 28, 12, 0, 0) }
  const board = new BoardService(store, { now: () => clock.now })
  // Everyone the tests address has said hello once, so the board knows them.
  for (const who of [alice, claude, codex, opencode, bob, bobAgent]) board.postMessage(who, { channel: 'repos/demo/general', text: `hello from ${who.actor.handle}` })
  return { board, clock, store }
}

function expectError(fn: () => unknown, status: number, code: string): BoardError {
  let caught: unknown
  try {
    fn()
  } catch (err) {
    caught = err
  }
  expect(caught, `expected ${status} ${code}`).toBeInstanceOf(BoardError)
  const err = caught as BoardError
  expect([err.status, err.code]).toEqual([status, code])
  return err
}

function upload(board: BoardService, who: CallerContext, name: string, body: string, type = 'text/plain'): string {
  return board.uploadAttachment(who, { name, type, data: Buffer.from(body, 'utf8') }).id
}

function publish(board: BoardService, who: CallerContext, name: string, body: string, extra: Record<string, unknown> = {}) {
  return board.publishArtifact(who, { attachment: upload(board, who, name, body), channel: 'repos/demo/dev', ...extra })
}

const DESIGN = ['# Retry worker', '', 'The worker retries on 409,', 'at most three times.', '', 'Rollout: behind a flag.'].join('\n')

describe('artifacts', () => {
  it('publishes versions, pins what was sent, and tells an edit from the sent version', () => {
    const { board } = setup()
    const v1 = publish(board, claude, 'retry-design.md', DESIGN)
    expect(v1.created).toBe(true)
    expect(v1.artifact).toMatchObject({ name: 'retry-design.md', kind: 'markdown', channel: 'repos/demo/dev', headVersion: 1 })
    expect(v1.artifact.id).toMatch(/^art_[A-Za-z0-9_-]{22}$/)
    expect(v1.version.mediaType).toBe('text/markdown')

    const asked = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'Design doc for the retry worker.', to: ['@codex'], artifacts: [{ artifact: v1.artifact.id }] })
    expect(asked.message.artifacts).toEqual([expect.objectContaining({ id: v1.artifact.id, version: 1, headVersion: 1, editedSinceSent: false })])

    const v2 = board.publishArtifact(claude, { artifact: v1.artifact.id, attachment: upload(board, claude, 'retry-design.md', DESIGN + '\nMore.'), expectedVersion: 1, note: 'added more' })
    expect(v2.created).toBe(true)
    expect(v2.version.version).toBe(2)

    const thread = board.getMessageThread(codex, asked.message.id)
    expect(thread.message.artifacts).toEqual([expect.objectContaining({ version: 1, headVersion: 2, editedSinceSent: true })])

    const detail = board.getArtifact(codex, v1.artifact.id, { version: 1, content: true })
    expect(detail.versions.map((v) => v.version)).toEqual([1, 2])
    expect(detail.content).toMatchObject({ text: DESIGN, lines: 6, truncated: false, rendered: false })
    expect(detail.sentIn).toEqual([asked.message.id])
    expect(board.getArtifact(codex, v1.artifact.id, { content: true }).content!.text).toBe(DESIGN + '\nMore.')

    const bytes = board.getArtifactContent(codex, v1.artifact.id, { version: 1 })
    expect(bytes.data.toString('utf8')).toBe(DESIGN)
    expect(bytes.meta).toMatchObject({ kind: 'markdown', mediaType: 'text/markdown', version: 1 })
    expect(board.listArtifacts(codex, { channel: 'repos/demo/' }).artifacts.map((a) => a.id)).toEqual([v1.artifact.id])
  })

  it('guards versions: stale expectation, identical bytes, replay, authorship and limits', () => {
    const { board } = setup()
    const first = publish(board, claude, 'a.md', 'one', { id: 'pub-1' })
    // A repeated client id returns the same version and writes nothing.
    const again = board.publishArtifact(claude, { attachment: upload(board, claude, 'a.md', 'one'), channel: 'repos/demo/dev', id: 'pub-1' })
    expect(again.created).toBe(false)
    expect(again.artifact.id).toBe(first.artifact.id)
    expect(board.listArtifacts(claude).artifacts).toHaveLength(1)

    expectError(() => board.publishArtifact(claude, { artifact: first.artifact.id, attachment: upload(board, claude, 'a.md', 'two'), expectedVersion: 7 }), 409, 'artifact_version_conflict')
    const same = board.publishArtifact(claude, { artifact: first.artifact.id, attachment: upload(board, claude, 'a.md', 'one') })
    expect(same.created).toBe(false)
    expect(same.version.version).toBe(1)

    // Another agent may not publish over it; nor may a person of another principal. Its owner's person may.
    expectError(() => board.publishArtifact(codex, { artifact: first.artifact.id, attachment: upload(board, codex, 'a.md', 'x') }), 403, 'forbidden')
    expectError(() => board.publishArtifact(bob, { artifact: first.artifact.id, attachment: upload(board, bob, 'a.md', 'x') }), 403, 'forbidden')
    const byOwner = board.publishArtifact(alice, { artifact: first.artifact.id, attachment: upload(board, alice, 'a.md', 'owner edit') })
    expect(byOwner.version.version).toBe(2)

    // The bytes must be an upload of the caller's own principal.
    const foreign = upload(board, bob, 'b.md', 'bob file')
    expectError(() => board.publishArtifact(claude, { attachment: foreign, channel: 'repos/demo/dev' }), 404, 'attachment_not_found')
    expectError(() => board.publishArtifact(claude, { attachment: upload(board, claude, 'c.md', 'x') }), 400, 'invalid_request')
    expectError(() => board.getArtifact(claude, 'art_aaaaaaaaaaaaaaaaaaaaaa'), 404, 'artifact_not_found')
  })

  it('infers the kind from the file', () => {
    const { board } = setup()
    const kindOf = (name: string, type = 'text/plain'): string =>
      board.publishArtifact(claude, { attachment: board.uploadAttachment(claude, { name, type, data: Buffer.from('x') }).id, channel: 'repos/demo/dev' }).artifact.kind
    expect(kindOf('proto.html')).toBe('html')
    expect(kindOf('flow.mmd')).toBe('mermaid')
    expect(kindOf('deps.dot')).toBe('graphviz')
    expect(kindOf('change.patch')).toBe('diff')
    expect(kindOf('main.ts')).toBe('code')
    expect(kindOf('shot.png', 'image/png')).toBe('image')
    expect(kindOf('clip.mp4', 'video/mp4')).toBe('video')
    expect(kindOf('notes.txt')).toBe('text')
    expect(kindOf('thing.bin', 'application/octet-stream')).toBe('file')
  })

  it('checks a guided review against its diff and renders it for reading', () => {
    const { board } = setup()
    const patch = ['diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1,2 +1,3 @@', ' const a = 1', '+const b = 2', ' export { a }', 'diff --git a/src/z.ts b/src/z.ts', 'new file mode 100644', '--- /dev/null', '+++ b/src/z.ts', '@@ -0,0 +1 @@', '+export const z = 1', ''].join('\n')
    const guide = { kind: 'swarmboard-review', version: 1, title: 'Add b', sections: [{ title: 'The constant', summary: 'Adds b.', files: [{ path: 'src/a.ts' }] }], patch }
    const bad = { ...guide, sections: [{ title: 'Wrong', summary: 's', files: [{ path: 'src/nope.ts' }] }] }
    const err = expectError(() => publish(board, claude, 'change.review.json', JSON.stringify(bad)), 422, 'invalid_review')
    expect(JSON.stringify(err.details)).toContain('src/nope.ts')
    expectError(() => publish(board, claude, 'broken.review.json', '{not json'), 422, 'invalid_review')

    const ok = publish(board, claude, 'change.review.json', JSON.stringify(guide))
    expect(ok.artifact.kind).toBe('review')
    expect(ok.version.review).toEqual({ sections: 1, files: 2, additions: 2, deletions: 0, unplaced: ['src/z.ts'] })
    const read = board.getArtifact(codex, ok.artifact.id, { content: true })
    expect(read.content!.rendered).toBe(true)
    expect(read.content!.text).toContain('## 1. The constant')
    expect(read.content!.text).toContain('## Everything else')
    expect(read.content!.text).toContain('const b = 2')
  })

  it('hides an artifact, its annotations and its carriers behind channel access', () => {
    const { board } = setup()
    board.createChannel(claude, { path: 'secret/room', private: true, members: ['codex'] })
    const hidden = board.publishArtifact(claude, { attachment: upload(board, claude, 'secret.md', 'private plan'), channel: 'secret/room' })
    expectError(() => board.getArtifact(opencode, hidden.artifact.id), 404, 'artifact_not_found')
    expectError(() => board.getArtifactContent(opencode, hidden.artifact.id), 404, 'artifact_not_found')
    expect(board.listArtifacts(opencode).artifacts).toEqual([])
    // A private artifact cannot ride on an ask in another channel: its name would leak.
    expectError(() => board.postAsk(claude, { channel: 'repos/demo/dev', text: 'look', to: ['@codex'], artifacts: [{ artifact: hidden.artifact.id }] }), 400, 'invalid_request')

    // A public artifact annotated inside a private channel: outsiders see the artifact, not that annotation.
    const open = publish(board, claude, 'open.md', 'line one\nline two')
    const inPrivate = board.postAsk(claude, { channel: 'secret/room', text: 'review privately', to: ['@codex'], artifacts: [{ artifact: open.artifact.id }] })
    board.respondToAsk(codex, inPrivate.message.id, { annotations: [{ artifact: open.artifact.id, anchor: { type: 'lines', start: 1 }, body: 'private remark' }], verdict: 'comment' })
    const outsider = board.getArtifact(opencode, open.artifact.id)
    expect(outsider.annotations).toEqual([])
    expect(outsider.sentIn).toEqual([])
    expect(outsider.artifact.annotations).toBe(0)
    const insider = board.getArtifact(codex, open.artifact.id)
    expect(insider.annotations.map((a) => a.body)).toEqual(['private remark'])
    expect(insider.sentIn).toEqual([inPrivate.message.id])
  })
})

describe('asks and responses between agents', () => {
  it('counts text answers from each addressed peer once in the original task thread', () => {
    const { board } = setup()
    const task = board.tasks.createTask(claude, { channel: 'repos/demo/work', text: 'Update retry policy' }).task
    const body = { re: task.id, text: 'Which behavior do you need?', to: ['@codex', '@opencode'], quorum: 2, id: 'retry-policy' }
    const { message } = board.postAsk(claude, body)
    expect(message).toMatchObject({ re: task.id, ask: { kind: 'brainstorm', state: 'open' } })
    expect(board.getAgentInbox(codex).asks!.waiting.map((ask) => ask.id)).toEqual([message.id])
    const reply = { text: 'Keep the request key.', id: 'retry-key' }
    expect(board.respondToAsk(codex, message.id, reply)).toMatchObject({ counted: true, ask: { state: 'open', responders: 1 } })
    expect(board.respondToAsk(codex, message.id, reply).ask!.responders).toBe(1)
    expect(board.getAgentInbox(codex).asks!.waiting).toEqual([])
    expect(board.respondToAsk(opencode, message.id, { text: 'Limit retries to three.' })).toMatchObject({
      counted: true, ask: { state: 'answered', responders: 2 },
    })
    expect(board.postAsk(claude, body).message).toMatchObject({ id: message.id, ask: { state: 'answered' } })
    expect(board.getAgentInbox(opencode).asks!.waiting).toEqual([])
  })

  it('leaves broadcasts and explicitly informational messages out of the waiting list', () => {
    const { board } = setup()
    const body = { channel: 'repos/demo/dev', text: 'Implementation started' }
    expect(board.postAsk(claude, body).message.ask!.kind).toBe('fyi')
    const info = board.postAsk(claude, { ...body, kind: 'fyi', to: ['@codex'] })
    expect(info.message.ask!.kind).toBe('fyi')
    expect(board.getAgentInbox(codex).asks!.waiting).toEqual([])
    expect(board.respondToAsk(codex, info.message.id, { text: 'Thanks' }).counted).toBe(false)
  })

  it('explains when plain text leaves a question card unanswered', () => {
    const { board } = setup()
    const { message } = board.postAsk(claude, {
      channel: 'repos/demo/dev', text: 'Choose a policy', to: ['@codex'], questions: [{ prompt: 'How many retries?' }],
    })
    expect(message.ask!.kind).toBe('question')
    const comment = board.respondToAsk(codex, message.id, { text: 'Three' })
    expect(comment).toMatchObject({ counted: false, ask: { state: 'open', waitingOnViewer: true } })
    expect(comment.warning).toContain('question card')
    const answer = board.respondToAsk(codex, message.id, { answers: [{ question: 'q1', text: 'Three' }] })
    expect(answer.counted).toBe(true)
  })

  it('runs the whole loop with no person: publish, ask, annotate with a verdict, new version, resolve', () => {
    const { board } = setup()
    const doc = publish(board, claude, 'retry-design.md', DESIGN)
    const asked = board.postAsk(claude, {
      channel: 'repos/demo/dev',
      text: 'I wrote the design for the retry worker.',
      to: ['@codex'],
      kind: 'review',
      artifacts: [{ artifact: doc.artifact.id }],
      questions: [{ prompt: 'Ship it behind a flag?', options: [{ label: 'Yes', recommended: true, why: 'easy to turn off' }, { label: 'No' }] }],
      holds: [],
    })
    const askId = asked.message.id
    expect(asked.recipients.map((r) => r.actor)).toEqual([codex.actor.id])
    expect(asked.message.ask).toMatchObject({ kind: 'review', state: 'open', quorum: 1, waitingOnViewer: false, viewerMayDecide: false })
    expect(asked.message.text).toContain('**Q1. Ship it behind a flag?**')
    expect(asked.message.text).toContain('Attached: retry-design.md (v1)')

    // Codex is told once, by an attention reminder; its digest lists the ask and nudges it.
    const inbox = board.getAgentInbox(codex)
    expect(inbox.notifications.filter((n) => n.messageId === askId).map((n) => n.reason)).toEqual(['attention'])
    expect(inbox.asks!.waiting.map((a) => a.id)).toEqual([askId])
    expect(inbox.nudges!.map((n) => n.kind)).toContain('answer_ask')
    expect(board.getMessageThread(codex, askId).message.ask).toMatchObject({ waitingOnViewer: true, viewerMayDecide: true })
    expect(board.listAsks(codex).asks.map((a) => a.id)).toEqual([askId])

    // Codex reads the doc and answers in one send.
    const numbered = board.getArtifact(codex, doc.artifact.id, { content: true }).content!.text.split('\n')
    expect(numbered[2]).toBe('The worker retries on 409,')
    const response = board.respondToAsk(codex, askId, {
      text: 'Two things before this ships.',
      answers: [{ question: 'q1', selected: ['yes'], note: 'flag per account' }],
      annotations: [
        { artifact: doc.artifact.id, anchor: { type: 'lines', start: 3, end: 4, quote: 'at most three times' }, body: 'How far apart are the retries?' },
        { artifact: doc.artifact.id, anchor: { type: 'text', quote: 'behind a flag' }, body: 'Name the flag.' },
        { artifact: doc.artifact.id, anchor: { type: 'global' }, body: 'Add a rollback section.', suggestion: '## Rollback\nTurn the flag off.' },
      ],
      verdict: 'changes',
    })
    expect(response.sent).toBe(true)
    expect(response.counted).toBe(true)
    expect(response.warning).toBeUndefined()
    expect(response.ask).toMatchObject({ state: 'answered', responders: 1 })
    expect(response.message!.response).toMatchObject({ ask: askId, verdict: 'changes', counted: true, annotations: 3 })
    expect(response.message!.text).toContain('## Answers')
    expect(response.message!.text).toContain('- Ship it behind a flag?: Yes')
    expect(response.message!.text).toContain('## Annotations on retry-design.md (v1): 3')
    expect(response.message!.text).toContain('Verdict: changes requested')
    expect(response.message!.replyTo ?? response.message!.re).toBe(askId)

    // Nothing is left waiting on Codex, and its reminder is cleared.
    const after = board.getAgentInbox(codex)
    expect(after.asks!.waiting).toEqual([])
    expect(after.notifications.filter((n) => n.messageId === askId)).toEqual([])
    // Claude hears about it through the ordinary reply reminder and sees the answer on the card.
    const claudeInbox = board.getAgentInbox(claude)
    expect(claudeInbox.notifications.some((n) => n.reason === 'reply' && n.messageId === response.message!.id)).toBe(true)
    expect(claudeInbox.asks!.mine.map((a) => [a.id, a.state, a.responders])).toEqual([[askId, 'answered', 1]])
    const card = board.getMessageThread(claude, askId).message.ask!
    expect(card.questions[0]!.answers).toEqual([expect.objectContaining({ selected: ['Yes'], note: 'flag per account' })])

    // Claude revises, publishes version 2 and resolves what it addressed, without a message.
    const annotations = board.getArtifact(claude, doc.artifact.id).annotations
    expect(annotations.map((a) => [a.version, a.state, a.anchor.type])).toEqual([[1, 'open', 'lines'], [1, 'open', 'text'], [1, 'open', 'global']])
    board.publishArtifact(claude, { artifact: doc.artifact.id, attachment: upload(board, claude, 'retry-design.md', DESIGN + '\n\n## Rollback\nTurn the flag off.'), expectedVersion: 1 })
    const before = board.getMessageThread(claude, askId).replies.length
    const resolved = board.respondToAsk(claude, askId, { resolve: annotations.map((a) => a.id) })
    expect(resolved).toEqual({ sent: false, resolved: 3 })
    expect(board.getMessageThread(claude, askId).replies.length).toBe(before)
    expect(board.getArtifact(codex, doc.artifact.id).annotations.every((a) => a.state === 'resolved')).toBe(true)
    // Only the author resolves.
    expectError(() => board.respondToAsk(codex, askId, { resolve: [annotations[0]!.id] }), 403, 'forbidden')
  })

  it('queues an ask for an assigned worker that has not connected yet', () => {
    const { board } = setup()
    const worker = `${claude.principal.id}+late-1`
    board.tasks.createTask(claude, { channel: 'repos/demo/work', text: 'Later', for: worker })
    const asked = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'Nulls ok?', to: ['@late-1'], kind: 'brainstorm' })
    expect(asked.recipients.map((r) => r.actor)).toEqual([worker])
    // The same lookup must not confirm that another person's unseen worker has a task.
    const foreign = `${claude.principal.id}-other+late-1`
    board.tasks.createTask(claude, { channel: 'repos/demo/work', text: 'Mine', for: worker })
    expectError(() => board.postAsk(claude, { channel: 'repos/demo/dev', text: 'q', to: [foreign], kind: 'brainstorm' }), 400, 'invalid_request')
  })

  it('refuses recipients the board does not know, and limits quorum and stopped asks', () => {
    const { board } = setup()
    const err = expectError(() => board.postAsk(claude, { channel: 'repos/demo/dev', text: 'q', to: ['@codex-review'], questions: [{ prompt: 'ok?' }] }), 400, 'invalid_request')
    expect(JSON.stringify(err.details)).toContain('codex-review')
    expectError(() => board.postAsk(claude, { channel: 'repos/demo/dev', text: 'q', to: ['@claude'], questions: [{ prompt: 'ok?' }] }), 400, 'invalid_request')
    expectError(() => board.postAsk(claude, { channel: 'repos/demo/dev', text: 'q', to: ['@codex'], quorum: 2, questions: [{ prompt: 'ok?' }] }), 400, 'invalid_request')
    expectError(() => board.postAsk(claude, { channel: 'repos/demo/dev', text: 'q', to: ['@codex'], kind: 'question' }), 400, 'invalid_request')
    expectError(() => board.postAsk(claude, { channel: 'repos/demo/dev', text: 'fyi', to: [], kind: 'fyi', stopped: 'x' }), 400, 'invalid_request')
    for (let i = 0; i < 3; i++) board.postAsk(claude, { channel: 'repos/demo/dev', text: `stuck ${i}`, to: ['@codex'], stopped: 'cannot continue', questions: [{ prompt: 'ok?' }] })
    expectError(() => board.postAsk(claude, { channel: 'repos/demo/dev', text: 'stuck again', to: ['@codex'], stopped: 'cannot continue', questions: [{ prompt: 'ok?' }] }), 409, 'ask_limit')
    // `human` is the asker's own person.
    const toHuman = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'need you', to: ['human'], questions: [{ prompt: 'ok?' }] })
    expect(toHuman.recipients.map((r) => r.actor)).toEqual([alice.actor.id])
    expect(board.getAgentInbox(alice).asks!.waiting.map((a) => a.id)).toContain(toHuman.message.id)
  })

  it('validates answers and anchors', () => {
    const { board } = setup()
    const doc = publish(board, claude, 'a.md', 'x\ny')
    const ask = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'pick', to: ['@codex'], artifacts: [{ artifact: doc.artifact.id }], questions: [{ key: 'layout', prompt: 'Which?', options: [{ label: 'A' }, { label: 'B' }], allowOther: false }, { prompt: 'Why?' }] }).message.id
    expectError(() => board.respondToAsk(codex, ask, { answers: [{ question: 'nope', selected: ['A'] }] }), 400, 'invalid_answer')
    expectError(() => board.respondToAsk(codex, ask, { answers: [{ question: 'layout', selected: ['C'] }] }), 400, 'invalid_answer')
    expectError(() => board.respondToAsk(codex, ask, { answers: [{ question: 'layout', selected: ['A', 'B'] }] }), 400, 'invalid_answer')
    expectError(() => board.respondToAsk(codex, ask, { answers: [{ question: 'layout', other: 'D' }] }), 400, 'invalid_answer')
    expectError(() => board.respondToAsk(codex, ask, { answers: [{ question: 'q2', selected: ['A'] }] }), 400, 'invalid_answer')
    expectError(() => board.respondToAsk(codex, ask, { annotations: [{ artifact: doc.artifact.id, anchor: { type: 'lines', start: 0 }, body: 'x' }] }), 400, 'invalid_anchor')
    expectError(() => board.respondToAsk(codex, ask, { annotations: [{ artifact: doc.artifact.id, anchor: { type: 'drawing', strokes: [{ points: [[0.1, 0.2]] }], color: 'red;background:url(x)' }, body: 'x' }] }), 400, 'invalid_anchor')
    expectError(() => board.respondToAsk(codex, ask, { annotations: [{ artifact: 'art_aaaaaaaaaaaaaaaaaaaaaa', anchor: { type: 'global' }, body: 'x' }] }), 404, 'artifact_not_found')
    expectError(() => board.respondToAsk(codex, ask, {}), 400, 'invalid_request')
    const ok = board.respondToAsk(codex, ask, { answers: [{ question: 'layout', selected: ['b'] }, { question: 'q2', text: 'because' }] })
    expect(ok.ask!.state).toBe('answered')
    expectError(() => board.respondToAsk(codex, ask, { answers: [{ question: 'layout', selected: ['A'] }] }), 409, 'ask_closed')
  })

  it('counts a review only when it carries a verdict, and honours quorum, decline and withdraw', () => {
    const { board } = setup()
    const doc = publish(board, claude, 'a.md', 'x')
    const review = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'review please', to: ['@codex', '@opencode'], quorum: 2, artifacts: [{ artifact: doc.artifact.id }] }).message.id
    const chatter = board.respondToAsk(codex, review, { text: 'looking now' })
    expect(chatter.counted).toBe(false)
    expect(chatter.warning).toContain('verdict')
    expect(chatter.ask!.state).toBe('open')
    expect(board.respondToAsk(codex, review, { verdict: 'approve' }).ask).toMatchObject({ state: 'open', responders: 1 })
    // The second reviewer declines: everyone has settled, so the ask closes.
    const declined = board.respondToAsk(opencode, review, { decline: true, text: 'not my area' })
    expect(declined.message!.text).toContain('Declined.')
    expect(declined.ask).toMatchObject({ state: 'answered', responders: 1, declined: 1 })
    expect(board.getAgentInbox(opencode).asks!.waiting).toEqual([])

    const other = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'ideas?', to: ['@codex', '@opencode'], kind: 'brainstorm', quorum: 2 }).message.id
    expectError(() => board.respondToAsk(codex, other, { withdraw: true }), 403, 'forbidden')
    expectError(() => board.respondToAsk(bobAgent, other, { decline: true }), 403, 'forbidden')
    expect(board.respondToAsk(codex, other, { text: 'option one, risk: slow' }).counted).toBe(true)
    const withdrawn = board.respondToAsk(claude, other, { withdraw: true })
    expect(withdrawn.ask!.state).toBe('withdrawn')
    expect(board.getAgentInbox(opencode).notifications.filter((n) => n.messageId === other)).toEqual([])
    expectError(() => board.respondToAsk(opencode, other, { verdict: 'approve' }), 409, 'ask_closed')
    expectError(() => board.respondToAsk(claude, other, { withdraw: true }), 409, 'ask_closed')
  })

  it('lets only a recipient or the asking agent\'s own person decide, and lets that person overrule', () => {
    const { board } = setup()
    const ask = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'which?', to: ['@codex'], decision: true, questions: [{ prompt: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] }).message.id
    // A bystander agent and a person of another principal can talk but cannot answer.
    expectError(() => board.respondToAsk(opencode, ask, { answers: [{ question: 'q1', selected: ['A'] }] }), 403, 'forbidden')
    expectError(() => board.respondToAsk(bob, ask, { answers: [{ question: 'q1', selected: ['A'] }] }), 403, 'forbidden')
    const aside = board.respondToAsk(opencode, ask, { text: 'B is cheaper to run' })
    expect(aside.counted).toBe(false)
    expect(aside.warning).toContain('not one of its recipients')
    expect(aside.ask!.state).toBe('open')
    // The asker's own response never counts either.
    expect(board.respondToAsk(claude, ask, { text: 'bump' }).warning).toContain('you asked it')

    expect(board.getMessageThread(alice, ask).message.ask).toMatchObject({ waitingOnViewer: false, viewerMayDecide: true })
    expect(board.getMessageThread(bob, ask).message.ask!.viewerMayDecide).toBe(false)

    board.respondToAsk(codex, ask, { answers: [{ question: 'q1', selected: ['A'] }] })
    // An agent cannot answer again; the owner can overrule, and the decision records who decided.
    expectError(() => board.respondToAsk(codex, ask, { answers: [{ question: 'q1', selected: ['B'] }] }), 409, 'ask_closed')
    const overruled = board.respondToAsk(alice, ask, { answers: [{ question: 'q1', selected: ['B'] }], text: 'B, we need the cost down.' })
    expect(overruled.message!.response).toMatchObject({ overrides: true, byKind: 'person' })
    expect(overruled.message!.text).toContain('Overrides the earlier answer.')
    const decisions = board.listAsks(alice, { box: 'decisions' }).asks
    expect(decisions.map((d) => d.id)).toEqual([ask])
    expect(decisions[0]!.questions[0]!.answers.map((a) => [a.selected[0], a.overrides ?? false])).toEqual([['A', false], ['B', true]])
  })

  it('replays an ask or a response by its client id without writing anything twice', () => {
    const { board, store } = setup()
    const doc = publish(board, claude, 'a.md', 'x')
    const body = { channel: 'repos/demo/dev', text: 'review', to: ['@codex'], artifacts: [{ artifact: doc.artifact.id }], id: 'ask-1' }
    const one = board.postAsk(claude, body)
    const two = board.postAsk(claude, body)
    expect(one.message.ask!.kind).toBe('review')
    expect(two.message.id).toBe(one.message.id)
    const count = (sql: string): number => Number((store.db.prepare(sql).get() as { n: number }).n)
    expect(count('SELECT COUNT(*) AS n FROM board_asks')).toBe(1)
    expect(count("SELECT COUNT(*) AS n FROM board_notifications WHERE reason = 'attention'")).toBe(1)
    const reply = { annotations: [{ artifact: doc.artifact.id, anchor: { type: 'global' }, body: 'note' }], verdict: 'approve', id: 'resp-1' }
    const r1 = board.respondToAsk(codex, one.message.id, reply)
    const r2 = board.respondToAsk(codex, one.message.id, reply)
    expect(r2.message!.id).toBe(r1.message!.id)
    expect(r2.counted).toBe(true)
    expect(count('SELECT COUNT(*) AS n FROM board_responses')).toBe(1)
    expect(count('SELECT COUNT(*) AS n FROM board_annotations')).toBe(1)
    expect(count("SELECT COUNT(*) AS n FROM board_events WHERE type = 'ask.answered'")).toBe(1)
  })

  it('withdraws an ask when its message is deleted, and supersedes an older ask', () => {
    const { board } = setup()
    const first = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'first', to: ['@codex'], questions: [{ prompt: 'ok?' }] }).message.id
    const second = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'second, clearer', to: ['@codex'], questions: [{ prompt: 'ok now?' }], supersedes: [first] }).message.id
    expect(board.getMessageThread(claude, first).message.ask!.state).toBe('superseded')
    expect(board.getAgentInbox(codex).asks!.waiting.map((a) => a.id)).toEqual([second])
    board.deleteMessage(claude, second)
    expect(board.getAgentInbox(codex).asks!.waiting).toEqual([])
    expect(board.listAsks(claude, { box: 'mine', state: 'withdrawn' }).asks).toEqual([])
  })

  it('never keeps an fyi or a stale ask waiting on anyone', () => {
    const { board, clock } = setup()
    const doc = publish(board, claude, 'a.md', 'x')
    const fyi = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'for your information', to: ['@codex'], kind: 'fyi', artifacts: [{ artifact: doc.artifact.id }] }).message.id
    expect(board.getAgentInbox(codex).asks!.waiting).toEqual([])
    expect(board.getMessageThread(codex, fyi).message.ask).toMatchObject({ kind: 'fyi', waitingOnViewer: false })
    const real = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'q', to: ['@codex'], questions: [{ prompt: 'ok?' }], fallback: { after: 600, option: 'Yes' } }).message.id
    expect(board.getAgentInbox(codex).asks!.waiting.map((a) => a.id)).toEqual([real])
    clock.now += 11 * MIN
    const nudge = board.getAgentInbox(claude).nudges!.find((n) => n.kind === 'ask_unanswered')!
    expect(nudge.text).toContain(`Ask #${real}`)
    expect(nudge.text).toContain('fallback time has passed')
    // Nudges carry ids and counts only: never the option text an asker wrote.
    expect(nudge.text).not.toContain('Yes')
    clock.now += 25 * HOUR
    expect(board.getAgentInbox(codex).asks!.waiting).toEqual([])
    expect(board.getAgentInbox(claude).nudges!.some((n) => n.kind === 'ask_unanswered')).toBe(false)
    expect(board.getMessageThread(codex, real).message.ask).toMatchObject({ state: 'open', stale: true, waitingOnViewer: false })
  })
})

describe('drafts', () => {
  it('keeps a draft private until it is sent, then clears it', () => {
    const { board } = setup()
    const doc = publish(board, claude, 'a.md', 'one\ntwo')
    const ask = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'review', to: ['human'], artifacts: [{ artifact: doc.artifact.id }], questions: [{ prompt: 'Ship?', options: [{ label: 'Yes' }, { label: 'No' }] }] }).message.id
    const saved = board.respondToAsk(alice, ask, { draft: true, answers: [{ question: 'q1', selected: ['Yes'] }], annotations: [{ artifact: doc.artifact.id, anchor: { type: 'lines', start: 2 }, body: 'rename this' }], text: 'almost' })
    expect(saved).toMatchObject({ sent: false, draft: { re: ask, counts: { picks: 1, annotations: 1, words: true } } })
    // Nobody else sees it: not as a draft, not as an annotation, not as an answer, not as a message.
    expect(board.listDrafts(claude).drafts).toEqual([])
    expect(board.listDrafts(codex).drafts).toEqual([])
    expect(board.getArtifact(claude, doc.artifact.id).annotations).toEqual([])
    const seen = board.getMessageThread(claude, ask)
    expect(seen.replies).toEqual([])
    expect(seen.message.ask).toMatchObject({ state: 'open', responders: 0 })
    expect(seen.message.ask!.questions[0]!.answers).toEqual([])
    expect(board.listDrafts(alice, { thread: ask }).drafts.map((d) => d.re)).toEqual([ask])
    // A bad draft is refused like a bad send.
    expectError(() => board.respondToAsk(alice, ask, { draft: true, answers: [{ question: 'q1', selected: ['Maybe'] }] }), 400, 'invalid_answer')

    const sent = board.respondToAsk(alice, ask, { answers: [{ question: 'q1', selected: ['Yes'] }], annotations: [{ artifact: doc.artifact.id, anchor: { type: 'lines', start: 2 }, body: 'rename this' }], text: 'almost' })
    expect(sent.ask!.state).toBe('answered')
    expect(board.listDrafts(alice).drafts).toEqual([])
    expect(board.getArtifact(claude, doc.artifact.id).annotations.map((a) => a.body)).toEqual(['rename this'])
    // An empty draft body deletes the draft.
    board.respondToAsk(alice, ask, { draft: true, text: 'second thought' })
    expect(board.respondToAsk(alice, ask, { draft: true })).toEqual({ sent: false, draft: null })
    expect(board.listDrafts(alice).drafts).toEqual([])
  })
})

describe('inbox rows', () => {
  it('sorts threads into sections for each viewer', () => {
    const { board, clock } = setup()
    const doc = publish(board, claude, 'a.md', 'x')
    const task = board.tasks.createTask(alice, { channel: 'repos/demo/work', text: 'build the worker' })
    const taskId = task.task.id
    const stopped = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'Which way on a 409?\nmore', to: ['human'], stopped: 'cannot write the worker', questions: [{ prompt: 'Retry?', options: [{ label: 'Retry' }, { label: 'Dead-letter' }] }] }).message.id
    const holding = board.postAsk(codex, { channel: 'repos/demo/dev', text: 'Reindex archived projects too?', to: ['human'], holds: [taskId], questions: [{ prompt: 'Reindex?', options: [{ label: 'Yes' }, { label: 'No' }] }] }).message.id
    const waiting = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'Is this the install flow you want?', to: ['human'], artifacts: [{ artifact: doc.artifact.id }] }).message.id
    const between = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'Review my plan', to: ['@codex'], artifacts: [{ artifact: doc.artifact.id }] }).message.id
    const plain = board.postMessage(codex, { channel: 'repos/demo/dev', text: 'Rotated the gateway signing key @alice' }).message.id

    const page = board.getInboxRows(alice)
    const sectionOf = (root: string): string | undefined => page.rows.find((r) => r.root === root)?.section
    expect(sectionOf(stopped)).toBe('stopped')
    expect(sectionOf(holding)).toBe('holding')
    expect(sectionOf(waiting)).toBe('waiting')
    expect(sectionOf(between)).toBe('between')
    expect(sectionOf(plain)).toBe('new')
    expect(page.counts).toMatchObject({ stopped: 1, holding: 1, waiting: 1, between: 1 })
    expect(page.rows.map((r) => r.section).slice(0, 3)).toEqual(['stopped', 'holding', 'waiting'])
    const row = page.rows.find((r) => r.root === stopped)!
    expect(row).toMatchObject({ title: 'Which way on a 409?', project: 'demo', channel: 'repos/demo/dev', ask: { kind: 'question', questions: 1, stopped: true } })
    expect(page.rows.find((r) => r.root === holding)!.ask!.holds).toBe(1)
    expect(page.rows.find((r) => r.root === waiting)).toMatchObject({ artifactCount: 1, artifacts: [{ name: 'a.md', kind: 'markdown' }] })
    expect(page.projects).toEqual([expect.objectContaining({ slug: 'demo', waiting: 3 })])

    // Answering moves the thread to Sent ("queued" until the asker has seen it), then it goes quiet.
    board.respondToAsk(alice, stopped, { answers: [{ question: 'q1', selected: ['Retry'] }] })
    const sent = board.getInboxRows(alice).rows.find((r) => r.root === stopped)!
    expect(sent).toMatchObject({ section: 'sent', sent: { delivery: 'queued' } })
    for (const n of board.getAgentInbox(claude).notifications) board.ackNotification(claude, n.id)
    expect(board.getInboxRows(alice).rows.find((r) => r.root === stopped)!.sent).toMatchObject({ delivery: 'read' })
    clock.now += 25 * HOUR
    expect(board.getInboxRows(alice).rows.find((r) => r.root === stopped)!.section).toBe('quiet')

    // A draft marks its row; a project filter narrows the list; codex sees its own view.
    board.respondToAsk(alice, between, { draft: true, text: 'stepping in' })
    expect(board.getInboxRows(alice).rows.find((r) => r.root === between)!.draft).toMatchObject({ words: true })
    expect(board.getInboxRows(alice, { project: 'nope' }).rows).toEqual([])
    expect(board.getInboxRows(alice, { channel: 'repos/demo/dev' }).rows.every((r) => r.channel === 'repos/demo/dev')).toBe(true)
  })

  it("shows an owner their own agent's stopped ask once it has waited ten minutes", () => {
    const { board, clock } = setup()
    const stuck = board.postAsk(claude, { channel: 'repos/demo/dev', text: 'Blocked on the schema', to: ['@codex'], stopped: 'need the schema', questions: [{ prompt: 'ok?' }] }).message.id
    expect(board.getInboxRows(alice).rows.find((r) => r.root === stuck)!.section).toBe('between')
    clock.now += 11 * MIN
    expect(board.getInboxRows(alice).rows.find((r) => r.root === stuck)!.section).toBe('stopped')
    // Another principal's person only ever sees it as between agents.
    expect(board.getInboxRows(bob).rows.find((r) => r.root === stuck)!.section).toBe('between')
  })
})
