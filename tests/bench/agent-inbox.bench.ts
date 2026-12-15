// Run with node tests/bench/agent-inbox.bench.ts. Uses only a new, in-memory board.
import { strict as assert } from 'node:assert'
import { createLocalCaller } from '../../src/core/index.ts'
import { alice, makeBoard } from '../core/tasks/helpers.ts'

const reader = createLocalCaller({ userId: 'alice', handle: 'alice', profile: 'reader' })
const { board, close } = makeBoard()
try {
  const channels = 200
  for (let i = 0; i < channels; i++) {
    const channel = `repos/project-${i}/work`
    board.postMessage(alice, { channel, text: 'Starting' })
    board.postMessage(alice, { channel, text: 'Ready for review' })
  }
  const cases = [
    { scope: 'project', channel: 'repos/project-1/', expected: 1, times: [] as number[] },
    { scope: 'global', channel: undefined, expected: channels, times: [] as number[] },
  ]
  for (let i = 0; i < 220; i++) {
    for (const { channel, expected, times } of cases) {
      const start = performance.now()
      const { unreadChannels } = board.getAgentInbox(reader, { channel })
      if (i >= 20) times.push(performance.now() - start)
      assert.equal(unreadChannels.length, expected)
      assert.equal(unreadChannels[0]?.lastExcerpt, 'Ready for review')
      assert.equal(unreadChannels[0]?.unreadFromOthers, 2)
    }
  }
  for (const { scope, times } of cases) {
    times.sort((a, b) => a - b)
    const ms = (p: number) => times[Math.ceil(times.length * p) - 1]!.toFixed(3)
    console.log(`${scope} (${times.length} samples) p50 ${ms(0.5)} ms, p95 ${ms(0.95)} ms`)
  }
} finally {
  close()
}
