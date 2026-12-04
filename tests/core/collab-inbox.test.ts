// Backend tests for overhauled all-threads Home inbox rows:
// - limit > 300 up to 2000 (and rejection > 2000)
// - total readable threads in scope (global, project-scoped, channel-scoped, ACL-filtered)
// - additive row metadata: subchannel, taskState, replies
// - additive project metadata: threads count and lastAt timestamp while preserving alphabetical server sort
import { afterEach, describe, expect, it } from 'vitest'
import { BoardService, createLocalCaller, InboxRowsQuerySchema, SqliteUnifiedStore } from '../../src/core/index.ts'

const stores: SqliteUnifiedStore[] = []
afterEach(() => {
  for (const s of stores.splice(0)) s.close()
})

const alice = createLocalCaller({ userId: 'alice', handle: 'alice', owner: true })
const claude = createLocalCaller({ userId: 'alice', handle: 'alice', profile: 'claude' })
const codex = createLocalCaller({ userId: 'alice', handle: 'alice', profile: 'codex' })
const outsider = createLocalCaller({ userId: 'alice', handle: 'alice', profile: 'opencode' })

function setup(): { board: BoardService; clock: { now: number } } {
  const store = new SqliteUnifiedStore({ path: ':memory:' })
  stores.push(store)
  const clock = { now: Date.UTC(2026, 11, 1, 12, 0, 0) }
  const board = new BoardService(store, { now: () => clock.now })
  return { board, clock }
}

describe('inbox rows all-threads metadata & limits', () => {
  it('accepts limit up to 2000 and rejects values above 2000', () => {
    expect(InboxRowsQuerySchema.parse({ limit: 1000 })).toEqual({ limit: 1000 })
    expect(InboxRowsQuerySchema.parse({ limit: 2000 })).toEqual({ limit: 2000 })
    expect(() => InboxRowsQuerySchema.parse({ limit: 2001 })).toThrow()
  })

  it('loads > 300 thread roots when limit > 300 and reports accurate total in scope', () => {
    const { board, clock } = setup()
    for (let i = 1; i <= 325; i += 1) {
      clock.now += 1000
      const ch = i % 2 === 0 ? 'repos/alpha/dev' : 'repos/beta/work'
      board.postMessage(claude, { channel: ch, text: `Thread #${i}` })
    }

    const full = board.getInboxRows(alice, { limit: 1000 })
    expect(full.total).toBe(325)
    expect(full.rows).toHaveLength(325)

    const capped = board.getInboxRows(alice, { limit: 50 })
    expect(capped.total).toBe(325)
    expect(capped.rows).toHaveLength(50)

    const alphaOnly = board.getInboxRows(alice, { project: 'alpha', limit: 1000 })
    expect(alphaOnly.total).toBe(162)
    expect(alphaOnly.rows).toHaveLength(162)
    expect(alphaOnly.rows.every((r) => r.project === 'alpha')).toBe(true)
  })

  it('populates subchannel, taskState, replies, and project activity metadata (threads & lastAt)', () => {
    const { board, clock } = setup()

    clock.now += 60_000
    const repoDev = board.postMessage(claude, { channel: 'repos/hypestake/dev', text: 'Ship billing refactor' }).message.id
    clock.now += 60_000
    board.postMessage(codex, { re: repoDev, text: 'First reply' })
    clock.now += 60_000
    const latestHypestakeAt = new Date(clock.now).toISOString()
    board.postMessage(alice, { re: repoDev, text: 'Second reply' })

    clock.now += 60_000
    const readyTask = board.tasks.createTask(claude, { channel: 'repos/swarmboard/work', text: 'Overhaul sidebar' }).task.id
    clock.now += 60_000
    const claimedTask = board.tasks.createTask(claude, { channel: 'repos/swarmboard/work', text: 'Fix inbox rows' }).task.id
    board.tasks.claimTask(codex, claimedTask)
    const latestSwarmboardAt = new Date(clock.now).toISOString()

    clock.now += 60_000
    const swarmMsg = board.postMessage(claude, { channel: 'swarms/moa-123/work', text: 'Swarm kickoff' }).message.id

    clock.now += 60_000
    const globalMsg = board.postMessage(alice, { channel: 'general', text: 'Global update' }).message.id

    // Also create a repo channel with zero messages to verify empty-project metadata
    board.createChannel(alice, { path: 'repos/archive-empty/dev', kind: 'forum' })

    const page = board.getInboxRows(alice, { limit: 1000 })
    const byRoot = (id: string) => page.rows.find((r) => r.root === id)!

    expect(page.total).toBe(5)

    // Subchannel, replies, and taskState
    expect(byRoot(repoDev)).toMatchObject({
      project: 'hypestake',
      subchannel: 'dev',
      messages: 3,
      replies: 2,
    })
    expect(byRoot(repoDev).taskState).toBeUndefined()

    expect(byRoot(readyTask)).toMatchObject({
      project: 'swarmboard',
      subchannel: 'work',
      taskState: 'ready',
      replies: 0,
    })
    expect(byRoot(claimedTask)).toMatchObject({
      project: 'swarmboard',
      subchannel: 'work',
      taskState: 'claimed',
      replies: 0,
    })

    expect(byRoot(swarmMsg)).toMatchObject({
      project: null,
      subchannel: 'moa-123/work',
      replies: 0,
    })

    expect(byRoot(globalMsg)).toMatchObject({
      project: null,
      replies: 0,
    })
    expect(byRoot(globalMsg).subchannel).toBeUndefined()

    // Projects list keeps alphabetical server sort and carries exact threads + lastAt
    expect(page.projects.map((p) => p.slug)).toEqual(['archive-empty', 'hypestake', 'swarmboard'])
    expect(page.projects.find((p) => p.slug === 'archive-empty')).toMatchObject({
      threads: 0,
      lastAt: null,
    })
    expect(page.projects.find((p) => p.slug === 'hypestake')).toMatchObject({
      threads: 1,
      lastAt: latestHypestakeAt,
    })
    expect(page.projects.find((p) => p.slug === 'swarmboard')).toMatchObject({
      threads: 2,
      lastAt: latestSwarmboardAt,
    })
  })

  it('excludes private channels from total and project metadata for unreadable viewers', () => {
    const { board, clock } = setup()
    board.postMessage(claude, { channel: 'repos/public-app/dev', text: 'Visible thread' })
    board.createChannel(alice, { path: 'repos/secret-app/dev', private: true, members: ['claude'] })
    clock.now += 1000
    board.postMessage(claude, { channel: 'repos/secret-app/dev', text: 'Private thread' })

    const ownerPage = board.getInboxRows(alice, { limit: 1000 })
    expect(ownerPage.total).toBe(2)
    expect(ownerPage.projects.map((p) => p.slug)).toEqual(['public-app', 'secret-app'])

    const outsiderPage = board.getInboxRows(outsider, { limit: 1000 })
    expect(outsiderPage.total).toBe(1)
    expect(outsiderPage.rows).toHaveLength(1)
    expect(outsiderPage.projects.map((p) => p.slug)).toEqual(['public-app'])
  })
})
