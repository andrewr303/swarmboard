import { afterEach, expect, it } from 'vitest'
import { createBoardClient } from '../../src/client/client.ts'
import { getBoardInsights } from '../../src/client/insights.ts'
import { InProcessTransport } from '../../src/client/transport-inproc.ts'
import { ada, openTestBoard, providerFor } from '../conformance/fixtures.ts'

const cleanup: (() => void)[] = []
afterEach(() => { while (cleanup.length) cleanup.pop()!() })

function fixture(now?: () => number) {
  const { board, close } = openTestBoard(':memory:', { now })
  cleanup.push(close)
  const make = (identity: ReturnType<typeof ada>) => createBoardClient(new InProcessTransport({ board, identity }),
    { selection: { mode: 'in-process', reason: 'test', source: 'option:service' } })
  return { member: make(ada()), restricted: make(providerFor({ userId: 'viewer', can: 'public=read' })) }
}

it('groups tasks by phase, counts a lapsed claim as ready, and matches run labels literally', async () => {
  const { member } = fixture(() => Date.now() - 3_600_000)
  const run = "a|b's"
  await member.tasks.create('work', { text: 'do it', labels: { run, phase: 'Build' }, claim: true, lease: 60 })
  await member.tasks.create('work', { text: 'also do it', labels: { run } })
  await member.tasks.create('work', { text: 'other', labels: { run: 'a' } })
  const report = await getBoardInsights(member, { channel: 'work', view: 'progress', run })
  expect(report.rows).toMatchObject([{ phase: 'Build', ready: 1, claimed: 0, total: 1 },
    { phase: 'Unassigned phase', ready: 1, total: 1 }])
  expect(report.coverage).toMatchObject({ truncated: false, rowsTruncated: false })
})

it('counts only live agent posts, attributes replies to their run and honors channel read grants', async () => {
  const { member, restricted } = fixture()
  const root = await member.as('w1').post('work', { text: 'question', labels: { run: 'green' } })
  await member.as('w2').reply(root.id, 'answer')
  await member.reply(root.id, 'human')
  await member.as('w1').post('work', 'off run')
  const removed = await member.as('w2').reply(root.id, 'withdrawn')
  await member.as('w2').delete(removed.id)
  const report = await getBoardInsights(member, { channel: 'work', view: 'activity', run: 'green' })
  expect(report.rows).toMatchObject([{ actor: root.by.actor, posts: 1, replies: 0 }, { posts: 1, replies: 1 }])
  for (const view of ['unanswered', 'activity', 'progress'] as const) {
    expect((await getBoardInsights(restricted, { channel: 'work', view })).rows).toEqual([])
  }
})

it('ranks explicit holds by direct waiting dependents within the selected run and channel', async () => {
  const { member, restricted } = fixture()
  const run = 'build|ship'
  const create = async (text: string, needs: string[] = [], label = run, channel = 'work') =>
    (await member.tasks.create(channel, { text, needs, labels: { run: label } })).task.id
  const idle = await create('Independent hold')
  const first = await create('Missing fixture')
  const second = await create('Missing schema')
  for (const id of [idle, first, second]) await member.tasks.block(id, 'Waiting for input', { kind: 'input' })
  const shared = await create('Needs both', [first, second])
  await create('Indirect', [shared])
  await create('Only schema', [second])
  await create('Different run', [first], 'build')
  await create('Different channel', [first], run, 'general')
  const discarded = await create('Abandoned', [first])
  await member.tasks.cancel(discarded, 'No longer needed')
  const input = { view: 'blockers' as const, channel: 'work', run }
  const report = await getBoardInsights(member, { ...input, limit: 2 })
  expect(report.rows).toEqual([
    { id: second, state: 'blocked', text: 'Missing schema', kind: 'input', reason: 'Waiting for input', waitingDependents: 2 },
    { id: first, state: 'blocked', text: 'Missing fixture', kind: 'input', reason: 'Waiting for input', waitingDependents: 1 },
  ])
  expect(report.coverage).toMatchObject({ truncated: false, rowsTruncated: true })
  expect((await getBoardInsights(restricted, input)).rows).toEqual([])
  await member.tasks.unblock(second)
  // The unblocked task is still holding up two waiting tasks, so it stays ranked first as a ready holder.
  expect((await getBoardInsights(member, input)).rows.map(row => [row.id, row.state, row.waitingDependents]))
    .toEqual([[second, 'ready', 2], [first, 'blocked', 1], [idle, 'blocked', 0]])
})

it('ranks ready and claimed tasks that waiting tasks need, even with no explicit block', async () => {
  const { member } = fixture()
  const create = async (text: string, needs: string[] = []) => (await member.tasks.create('work', { text, needs })).task.id
  const root = await create('Ready root')
  const claimed = await create('Claimed root')
  await create('Ready leaf')
  const mid = await create('Middle', [root, claimed])
  await create('Tail', [mid])
  await create('Also needs root', [root])
  await member.tasks.claim(claimed)
  const report = await getBoardInsights(member, { view: 'blockers', channel: 'work' })
  // Waiting tasks and ready tasks nobody needs are not blockers; only actionable holders are.
  expect(report.rows).toEqual([
    { id: root, state: 'ready', text: 'Ready root', kind: null, reason: null, waitingDependents: 2 },
    { id: claimed, state: 'claimed', text: 'Claimed root', kind: null, reason: null, waitingDependents: 1 },
  ])
})

it('discloses when waiting dependents can fall outside the source window', async () => {
  const { member } = fixture()
  const first = await member.tasks.create('work', { text: 'First hold' })
  const second = await member.tasks.create('work', { text: 'Second hold' })
  for (const { task } of [first, second]) await member.tasks.block(task.id, 'Approval pending')
  for (let i = 2; i < 499; i++) await member.tasks.create('work', { text: 'Unrelated' })
  const input = { view: 'blockers' as const, channel: 'work' }
  const full = await getBoardInsights(member, input)
  expect(full.coverage).toMatchObject({ scanned: 499, truncated: false })
  expect(full.rows.map(row => row.id)).toEqual([first.task.id, second.task.id])
  await member.tasks.create('work', { text: 'Outside the window', needs: [second.task.id] })
  const partial = await getBoardInsights(member, input)
  expect(partial.coverage).toMatchObject({ scanned: 499, truncated: true, rowsTruncated: false })
  expect(partial.rows).toEqual(full.rows)
})

it('counts live replies across the whole thread and distinguishes row and source truncation', async () => {
  const { member } = fixture()
  const roots = await Promise.all(['one', 'two', 'three'].map(text => member.post('work', text)))
  await member.reply(roots[0]!.id, 'answer')
  const deleted = await member.reply(roots[1]!.id, 'deleted answer')
  await member.delete(deleted.id)
  const result = await getBoardInsights(member, { channel: 'work', view: 'unanswered', limit: 1 })
  expect(result.rows).toHaveLength(1)
  expect(result.coverage).toMatchObject({ scanned: 3, truncated: false, rowsTruncated: true })
  const all = await getBoardInsights(member, { channel: 'work', view: 'unanswered' })
  expect(all.rows.map(row => row.text)).toEqual(['three', 'two'])
  await expect(getBoardInsights(member, { channel: 'work/', view: 'activity' })).rejects.toMatchObject({ code: 'invalid_request' })
})

it('marks a bounded source window as partial even when only one actor is returned', async () => {
  const { member } = fixture()
  const agent = member.as('w1')
  const root = await agent.post('work', { text: 'run root', labels: { run: 'r' } })
  for (let i = 0; i < 500; i++) await agent.reply(root.id, 'update')
  const report = await getBoardInsights(member, { channel: 'work', view: 'activity', run: 'r' })
  expect(report.coverage).toMatchObject({ scanned: 499, truncated: true, rowsTruncated: false })
  expect(report.rows).toMatchObject([{ actor: root.by.actor, posts: 499, replies: 499 }])
})

it('reconcile lists open tasks whose thread says the work is finished, labelled by cause', async () => {
  const { member, restricted } = fixture()
  const task = async (text: string) => (await member.tasks.create('work', { text })).task.id
  const forgotten = await task('Forgotten')
  const writeFailed = await task('Write failed')
  const superseded = await task('Superseded')
  const remaining = await task('Has remaining work')
  const none = await task('Remaining none')
  const progress = await task('Plain progress note')
  const cited = await task('Reported in channel')
  const live = await task('Live claim')
  const closed = await task('Already completed')
  await member.reply(forgotten, '[RESULT] Completed in commit 55a9d9e; tests passed.')
  await member.reply(writeFailed, 'Done. Claim refused: earlier attempt holds lease, so reporting here.')
  await member.reply(superseded, 'Lead integrated this; shipped in PR #4664.')
  await member.reply(remaining, 'Completed the API. Remaining: UI wiring.')
  await member.reply(none, 'Completed everything. Remaining: none.')
  await member.reply(progress, 'Progress update: sidebar half built.')
  await member.post('work', `Task ${cited} is done and merged.`)
  await member.reply(live, 'Completed.')
  await member.tasks.claim(live, { lease: 600 })
  await member.reply(closed, 'Completed.')
  await (await member.tasks.claim(closed)).complete('ok')

  const report = await getBoardInsights(member, { channel: 'work', view: 'reconcile' })
  const byId = new Map(report.rows.map(row => [String(row['id']), row]))
  expect([...byId.keys()].sort()).toEqual([forgotten, writeFailed, superseded, none, cited].sort())
  expect(byId.get(forgotten)).toMatchObject({ cause: 'forgotten', proof: true, state: 'ready' })
  expect(byId.get(writeFailed)).toMatchObject({ cause: 'write-failed' })
  expect(byId.get(superseded)).toMatchObject({ cause: 'superseded' })
  expect(byId.get(cited)).toMatchObject({ cause: 'forgotten', proof: false })
  expect(report.rows[0]).toMatchObject({ id: forgotten })
  expect(report.coverage).toMatchObject({ truncated: false, rowsTruncated: false })
  expect((await getBoardInsights(restricted, { channel: 'work', view: 'reconcile' })).rows).toEqual([])
})
