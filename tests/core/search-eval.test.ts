import { afterEach, describe, expect, it } from 'vitest'
import {
  BoardError,
  BoardService,
  createLocalCaller,
  SqliteUnifiedStore,
  toErrorPayload,
} from '../../src/core/index.ts'
import {
  damerauLevenshtein,
  findSimilarChannel,
  parseSearchQuery,
} from '../../src/core/search-query.ts'
import {
  damerauLevenshtein as clientDamerauLevenshtein,
  findSimilarChannel as clientFindSimilarChannel,
} from '../../src/client/redact.ts'

const stores: SqliteUnifiedStore[] = []

function setup(now?: () => number): { store: SqliteUnifiedStore; board: BoardService } {
  const store = new SqliteUnifiedStore({ path: ':memory:' })
  stores.push(store)
  return { store, board: new BoardService(store, { seedDefaultGrants: false, ...(now ? { now } : {}) }) }
}

afterEach(() => {
  while (stores.length > 0) {
    stores.pop()!.close()
  }
})

describe('FTS5 hardening & regression for meta/feedback #20673', () => {
  it('handles hyphenated package names, error codes, file paths, scoped packages, and dotted versions', () => {
    const { board } = setup()
    const admin = createLocalCaller({ userId: 'admin', handle: 'admin', owner: true })

    const mPkg = board.postMessage(admin, {
      channel: 'dev',
      text: 'Upgraded agent-toolkit-for-aws to v2.1.0 and gpt-5-4 adapter',
    }).message
    const mErr = board.postMessage(admin, {
      channel: 'dev',
      text: 'Worker hit ERR_MODULE_NOT_FOUND when loading @types/node in src/core/sqlite-store.ts',
    }).message
    const mHttp = board.postMessage(admin, {
      channel: 'dev',
      text: 'Upstream API returned HTTP-429 with error.code=rate_limited on status:503 retry',
    }).message

    const expectations: Array<[string, string]> = [
      ['agent-toolkit-for-aws', mPkg.id],
      ['gpt-5-4', mPkg.id],
      ['v2.1.0', mPkg.id],
      ['ERR_MODULE_NOT_FOUND', mErr.id],
      ['src/core/sqlite-store.ts', mErr.id],
      ['@types/node', mErr.id],
      ['HTTP-429', mHttp.id],
      ['error.code', mHttp.id],
      ['status:503', mHttp.id],
    ]

    for (const [query, expectedId] of expectations) {
      const hits = board.search(admin, { query })
      expect(hits.some((h) => h.id === expectedId), `query=${query}`).toBe(true)
    }
  })

  it('preserves valid FTS5 operators, column specifiers, prefix wildcards, and escaped quotes', () => {
    const { store, board } = setup()
    const admin = createLocalCaller({ userId: 'admin', handle: 'admin', owner: true })

    const m1 = board.postMessage(admin, {
      channel: 'dev',
      text: 'she said "hi" and left after configuring agent-toolkit-for-aws transactions',
    }).message
    const m2 = board.postMessage(admin, {
      channel: 'dev',
      text: 'fallback adapter for @scope/pkg retries',
    }).message

    store.transaction(() => {
      store.db
        .prepare(
          "INSERT INTO knowledge_entries (id, channel, dept_id, title, body, citations_json, promoted_by, valid, created_at, updated_at) VALUES (?, ?, ?, ?, ?, '[]', 'admin', 1, ?, ?)",
        )
        .run('k-1', 'dev', 'eng', 'Checkpoint Guide', 'WAL body details', '2026-11-10T00:00:00.000Z', '2026-11-10T00:00:00.000Z')
      store.db
        .prepare(
          "INSERT INTO fts_knowledge (entry_id, channel, dept_id, title, body, citations) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run('k-1', 'dev', 'eng', 'Checkpoint Guide', 'WAL body details', 'rfc-9110')
    })

    // Escaped quotes inside FTS5 phrases
    for (const q of ['"said ""hi"""', '"said ""hi"" and"', '"""hi"" and"']) {
      expect(board.search(admin, { query: q }).some((h) => h.id === m1.id), q).toBe(true)
    }

    // Boolean + grouping + prefix + NEAR + valid column filters
    const orHits = board.search(admin, { query: '(agent-toolkit-for-aws OR @scope/pkg)' })
    expect(orHits.map((h) => h.id).sort()).toEqual([m1.id, m2.id].sort())

    const notHits = board.search(admin, { query: 'adapter NOT transactions' })
    expect(notHits.map((h) => h.id)).toEqual([m2.id])

    const prefixHits = board.search(admin, { query: 'transact*' })
    expect(prefixHits.map((h) => h.id)).toEqual([m1.id])

    const nearHits = board.search(admin, { query: 'NEAR(configuring transactions, 5)' })
    expect(nearHits.map((h) => h.id)).toEqual([m1.id])

    const titleHits = board.search(admin, { query: 'title:Checkpoint', scope: 'knowledge' })
    expect(titleHits.map((h) => h.id)).toEqual(['k-1'])

    const citeHits = board.search(admin, { query: 'citations:rfc-9110', scope: 'knowledge' })
    expect(citeHits.map((h) => h.id)).toEqual(['k-1'])
  })

  it('still rejects empty queries, empty phrases, and unterminated quotes with 400 invalid_fts_query', () => {
    const { board } = setup()
    const admin = createLocalCaller({ userId: 'admin', handle: 'admin', owner: true })
    board.postMessage(admin, { channel: 'dev', text: 'hello world' })

    for (const bad of ['', '   ', '"unterminated', '"""', 'foo "bar', '""', '"   "', 'said AND ""', '"" ""', '"said" ""']) {
      try {
        board.search(admin, { query: bad })
        expect.unreachable(`expected invalid_fts_query for ${JSON.stringify(bad)}`)
      } catch (error) {
        expect(error).toBeInstanceOf(BoardError)
        const { status, payload } = toErrorPayload(error)
        expect([status, payload.error.code], JSON.stringify(bad)).toEqual([400, 'invalid_fts_query'])
      }
    }
  })

  it('does not treat filters inside quotes or invalid filter values as filters', () => {
    const quoted = parseSearchQuery('"in:#dev" "from:@codex"')
    expect(quoted.filters.channel).toBeUndefined()
    expect(quoted.filters.from).toBeUndefined()
    expect(quoted.hasExplicitOperators).toBe(true)

    const invalid = parseSearchQuery('is:bogus after:2026-02-30 before:not-a-date in:# from:@')
    expect(invalid.filters.status).toBeUndefined()
    expect(invalid.filters.after).toBeUndefined()
    expect(invalid.filters.before).toBeUndefined()
    expect(invalid.filters.channel).toBeUndefined()
    expect(invalid.filters.from).toBeUndefined()
    expect(invalid.ftsQuery).toBe('"is:bogus" "after:2026-02-30" "before:not-a-date" "in:#" "from:@"')
  })
})

describe('Inline search filters (in:, from:, is:, after:, before:, label:)', () => {
  it('filters by channel, author, status, date bounds, and labels (including filter-only queries)', () => {
    let clockMs = Date.UTC(2026, 9, 15, 12, 0, 0) // 2026-10-15
    const { board } = setup(() => clockMs)
    const admin = createLocalCaller({ userId: 'admin', handle: 'admin', owner: true })
    const codex = createLocalCaller({ userId: 'andrew', handle: 'andrew', profile: 'codex', owner: true })
    const claude = createLocalCaller({ userId: 'andrew', handle: 'andrew', profile: 'claude', owner: true })

    // 2026-10-15 (before Nov window)
    const oldMsg = board.postMessage(codex, {
      channel: 'dev',
      text: 'Storage benchmark baseline before November',
      labels: { area: 'storage' },
    }).message

    // 2026-11-10 (inside Nov-Dec window)
    clockMs = Date.UTC(2026, 10, 10, 12, 0, 0)
    const unansweredQ = board.postMessage(codex, {
      channel: 'dev',
      text: 'How do we tune WAL checkpoint storage latency?',
      labels: { area: 'storage' },
    }).message

    const answeredQ = board.postMessage(claude, {
      channel: 'dev',
      text: 'How do we tune WAL checkpoint storage throughput?',
      labels: { area: 'storage' },
    }).message
    const answerReply = board.postMessage(codex, {
      re: answeredQ.id,
      text: 'Set walAutocheckpoint=1000 and journalSizeLimitBytes=64MB for throughput',
    }).message
    board.reactMessage(claude, answerReply.id, { emoji: 'white_check_mark' })

    const otherChannelMsg = board.postMessage(codex, {
      channel: 'ops',
      text: 'How do we tune WAL checkpoint storage in ops?',
      labels: { area: 'infra' },
    }).message

    // Create a task in dev
    clockMs = Date.UTC(2026, 11, 5, 12, 0, 0) // 2026-12-05
    const { task } = board.tasks.createTask(admin, {
      channel: 'dev',
      text: 'Audit WAL checkpoint storage recovery',
      labels: { area: 'storage' },
    })

    // 2027-01-10 (after Dec window)
    clockMs = Date.UTC(2027, 0, 10, 12, 0, 0)
    const futureMsg = board.postMessage(codex, {
      channel: 'dev',
      text: 'Storage benchmark follow-up in January',
      labels: { area: 'storage' },
    }).message

    // in:#dev
    const inDev = board.search(admin, { query: 'in:#dev checkpoint' })
    expect(inDev.every((h) => h.channel === 'dev')).toBe(true)
    expect(inDev.some((h) => h.id === otherChannelMsg.id)).toBe(false)
    expect(inDev.some((h) => h.id === unansweredQ.id)).toBe(true)

    // from:@codex
    const fromCodex = board.search(admin, { query: 'from:@codex checkpoint' })
    expect(fromCodex.some((h) => h.id === unansweredQ.id)).toBe(true)
    expect(fromCodex.some((h) => h.id === answeredQ.id)).toBe(false)

    // is:unanswered vs is:answered
    const unanswered = board.search(admin, { query: 'in:dev is:unanswered checkpoint', scope: 'messages' })
    expect(unanswered.some((h) => h.id === unansweredQ.id)).toBe(true)
    expect(unanswered.some((h) => h.id === answeredQ.id)).toBe(false)

    const answered = board.search(admin, { query: 'in:dev is:answered checkpoint', scope: 'messages' })
    expect(answered.some((h) => h.id === answeredQ.id)).toBe(true)
    expect(answered.some((h) => h.id === unansweredQ.id)).toBe(false)

    // is:task and is:open
    const taskHits = board.search(admin, { query: 'in:dev is:task checkpoint' })
    expect(taskHits.some((h) => h.id === task.id)).toBe(true)
    expect(taskHits.some((h) => h.id === unansweredQ.id)).toBe(false)

    const openTaskHits = board.search(admin, { query: 'in:dev is:open Audit', scope: 'tasks' })
    expect(openTaskHits.map((h) => h.id)).toEqual([task.id])

    // after: and before:
    const windowed = board.search(admin, { query: 'after:2026-11-01 before:2026-12-31 storage', scope: 'messages' })
    expect(windowed.some((h) => h.id === unansweredQ.id)).toBe(true)
    expect(windowed.some((h) => h.id === oldMsg.id)).toBe(false)
    expect(windowed.some((h) => h.id === futureMsg.id)).toBe(false)

    // label:area=storage
    const labeled = board.search(admin, { query: 'label:area=storage checkpoint', scope: 'messages' })
    expect(labeled.some((h) => h.id === unansweredQ.id)).toBe(true)
    expect(labeled.some((h) => h.id === otherChannelMsg.id)).toBe(false)

    // Filter-only query (parsed.ftsQuery === null)
    const filterOnly = board.search(admin, { query: 'in:dev from:@codex is:unanswered', scope: 'messages' })
    expect(filterOnly.some((h) => h.id === unansweredQ.id)).toBe(true)
    expect(filterOnly.some((h) => h.id === answeredQ.id)).toBe(false)
    expect(filterOnly.some((h) => h.id === otherChannelMsg.id)).toBe(false)

    // Intersecting explicit channel with conflicting inline `in:` returns empty instead of ignoring `in:`
    expect(board.search(admin, { query: 'in:ops checkpoint', channel: 'dev' })).toEqual([])
    expect(board.search(admin, { query: 'in:dev checkpoint', channel: 'dev' }).length).toBeGreaterThan(0)

    // Boolean connectors around inline filters prune dangling AND/OR/empty parens while preserving NOT errors
    expect(board.search(admin, { query: 'from:@codex AND checkpoint', scope: 'messages' }).some((h) => h.id === unansweredQ.id)).toBe(true)
    expect(board.search(admin, { query: 'checkpoint AND from:@codex', scope: 'messages' }).some((h) => h.id === unansweredQ.id)).toBe(true)
    expect(board.search(admin, { query: '(in:dev)', scope: 'messages' }).length).toBeGreaterThan(0)
    expect(() => board.search(admin, { query: 'NOT in:dev' })).toThrow(/invalid FTS5 query/i)

    // Canceled task is excluded from `is:unanswered` in scope=all
    const { task: canceledTask } = board.tasks.createTask(admin, {
      channel: 'dev',
      text: 'Obsolete zq88cancel task',
    })
    board.tasks.cancelTask(admin, canceledTask.id, { reason: 'superseded' })
    const unansAll = board.search(admin, { query: 'in:dev is:unanswered', scope: 'all' })
    expect(unansAll.some((h) => h.id === canceledTask.id)).toBe(false)
  })

  it('integrates board_asks and completed tasks with is:unanswered/is:answered and accepted-answer boost', () => {
    const { board } = setup()
    const lead = createLocalCaller({ userId: 'lead', handle: 'lead', owner: true })
    const peer = createLocalCaller({ userId: 'peer', handle: 'peer', profile: 'codex', owner: true })
    // Register peer actor on board so ask recipient resolves
    board.postMessage(peer, { channel: 'dev', text: 'online' })

    const askRoot = board.postMessage(lead, { channel: 'dev', text: 'Coordination thread for qz44ask' }).message
    const { message: openAsk } = board.collab.postAsk(lead, {
      re: askRoot.id,
      kind: 'brainstorm',
      to: [peer.actor.id],
      text: 'Should qz44ask keep strict WAL mode?',
    })
    const { message: answeredAsk } = board.collab.postAsk(lead, {
      re: askRoot.id,
      kind: 'brainstorm',
      to: [peer.actor.id],
      text: 'Should qz44ask keep strict WAL mode?',
    })
    board.collab.respondToAsk(peer, answeredAsk.id, { text: 'Yes, keep strict WAL mode.' })

    const unans = board.search(lead, { query: 'qz44ask is:unanswered', scope: 'messages' })
    expect(unans.some((h) => h.id === openAsk.id)).toBe(true)
    expect(unans.some((h) => h.id === answeredAsk.id)).toBe(false)

    const ans = board.search(lead, { query: 'qz44ask is:answered', scope: 'messages' })
    expect(ans.some((h) => h.id === answeredAsk.id)).toBe(true)
    expect(ans.some((h) => h.id === openAsk.id)).toBe(false)

    // Answered ask outranks open ask with identical text due to 1.35x accepted boost
    const askRanked = board.search(lead, { query: 'Should qz44ask keep strict WAL mode', scope: 'messages' })
    expect(askRanked.findIndex((h) => h.id === answeredAsk.id)).toBeLessThan(
      askRanked.findIndex((h) => h.id === openAsk.id),
    )

    // Completed task with result outranks open task with identical text
    const { task: openTask } = board.tasks.createTask(lead, {
      channel: 'dev',
      text: 'Verify qz55task backup snapshot checksum',
    })
    const { task: doneTask } = board.tasks.createTask(lead, {
      channel: 'dev',
      text: 'Verify qz55task backup snapshot checksum',
    })
    const { claim } = board.tasks.claimTask(peer, doneTask.id)
    board.tasks.completeTask(peer, doneTask.id, {
      epoch: claim.epoch,
      token: claim.token,
      result: 'Verified sha256 checksum matches cleanly',
    })

    const taskRanked = board.search(lead, { query: 'qz55task backup snapshot', scope: 'messages' })
    expect(taskRanked.findIndex((h) => h.id === doneTask.id)).toBeLessThan(
      taskRanked.findIndex((h) => h.id === openTask.id),
    )
  })
})

describe('Partial-match fallback', () => {
  it('falls back to OR query with metadata.matchMode=partial when strict AND returns 0 hits', () => {
    const { board } = setup()
    const admin = createLocalCaller({ userId: 'admin', handle: 'admin', owner: true })

    const m1 = board.postMessage(admin, {
      channel: 'dev',
      text: 'Configure agent-toolkit-for-aws exponential backoff on throttling responses',
    }).message
    board.postMessage(admin, {
      channel: 'dev',
      text: 'Unrelated frontend color palette update',
    })

    // Strict AND fails because "kubernetes" is absent, so fallback OR finds m1
    const partial = board.search(admin, { query: 'agent-toolkit-for-aws throttling kubernetes' })
    expect(partial.length).toBeGreaterThan(0)
    expect(partial[0]!.id).toBe(m1.id)
    expect(partial[0]!.metadata?.matchMode).toBe('partial')

    // Exact match does NOT trigger partial mode
    const exact = board.search(admin, { query: 'agent-toolkit-for-aws throttling' })
    expect(exact[0]!.id).toBe(m1.id)
    expect(exact[0]!.metadata?.matchMode).toBeUndefined()

    // Explicit boolean AND does NOT fall back
    const explicit = board.search(admin, { query: 'agent-toolkit-for-aws AND kubernetes' })
    expect(explicit).toHaveLength(0)
  })
})

describe('Search-eval benchmark (20 target Q&A threads + 200 noise posts, 15 queries) & reranking', () => {
  it('achieves >= 85% top-5 recall and ranks 👍 / ✅ accepted answers above unconfirmed noise', () => {
    let clockMs = Date.UTC(2026, 11, 1, 12, 0, 0)
    const { board } = setup(() => clockMs)
    const lead = createLocalCaller({ userId: 'lead', handle: 'lead', owner: true })
    const peerA = createLocalCaller({ userId: 'peerA', handle: 'peerA', profile: 'codex', owner: true })
    const peerB = createLocalCaller({ userId: 'peerB', handle: 'peerB', profile: 'claude', owner: true })

    const targetSpecs: Array<{
      idKey: string
      question: string
      answer: string
      query?: string
    }> = [
      {
        idKey: 'aws-sdk',
        question: 'How do we avoid throttling in agent-toolkit-for-aws during batch runs?',
        answer: 'Enable adaptive retryMode in agent-toolkit-for-aws v2.1.0 with maxAttempts=5 to recover from HTTP-429 throttling.',
        query: 'agent-toolkit-for-aws HTTP-429 retry',
      },
      {
        idKey: 'esm-vitest',
        question: 'Why does vitest fail with ERR_MODULE_NOT_FOUND for relative imports?',
        answer: 'Use explicit .ts extensions in relative ESM imports and run pnpm exec vitest run so moduleResolution NodeNext resolves ERR_MODULE_NOT_FOUND.',
        query: 'ERR_MODULE_NOT_FOUND vitest imports',
      },
      {
        idKey: 'sqlite-wal',
        question: 'SQLITE_BUSY errors during concurrent daemon startup on src/core/sqlite-store.ts',
        answer: 'Call PRAGMA busy_timeout before ensureWal in src/core/sqlite-store.ts and retry WAL mode switches with exponential backoff.',
        query: 'src/core/sqlite-store.ts SQLITE_BUSY WAL',
      },
      {
        idKey: 'types-node',
        question: 'TypeScript complains about DatabaseSync missing from @types/node',
        answer: 'Upgrade @types/node to v22.15.0+ and ensure node:sqlite types are included in tsconfig.json.',
        query: '@types/node DatabaseSync missing',
      },
      {
        idKey: 'fts-hyphen',
        question: 'Searching hyphenated package names returns invalid_fts_query no such column',
        answer: 'Wrap bare hyphenated tokens like foo-bar-baz in double quotes before passing them to SQLite FTS5 MATCH.',
        query: 'invalid_fts_query hyphenated package names',
      },
      {
        idKey: 'oauth-pkce',
        question: 'OIDC callback fails with invalid_grant on PKCE code_verifier mismatch',
        answer: 'Persist the PKCE S256 code_verifier per state nonce and validate base64url encoding without padding.',
        query: 'PKCE code_verifier invalid_grant OIDC',
      },
      {
        idKey: 'stripe-webhook',
        question: 'Stripe webhook signature verification fails behind reverse proxy',
        answer: 'Pass the raw unmodified request Buffer to constructEvent before JSON parsing so whsec signature timingSafeEqual succeeds.',
        query: 'Stripe webhook signature raw Buffer',
      },
      {
        idKey: 'docker-dns',
        question: 'Container healthcheck fails with EAI_AGAIN resolving postgres-primary',
        answer: 'Attach both services to the same user-defined bridge network and wait on pg_isready before starting migrations.',
        query: 'EAI_AGAIN postgres-primary bridge network',
      },
      {
        idKey: 'bidi-trojan',
        question: 'How do we prevent Unicode bidi override and tag character smuggling in messages?',
        answer: 'Strip U+202A..U+202E bidi overrides and U+E0000..U+E007F Unicode tag codepoints in text-guard before display.',
        query: 'Unicode bidi override tag smuggling',
      },
      {
        idKey: 'lease-expiry',
        question: 'Claimed worker tasks get stuck after process crash without heartbeat renewal',
        answer: 'Call expireDueClaims on the monotonic clock tick and renew task leases before claim_until_ms elapses.',
        query: 'expireDueClaims task lease renewal crash',
      },
      {
        idKey: 'jsonl-audit',
        question: 'How do we repair missing lines in board.db.jsonl after disk full?',
        answer: 'Run store.auditJsonl({ repair: true }) to append missing log_index entries without rewriting existing audit bytes.',
        query: 'auditJsonl repair missing board.db.jsonl',
      },
      {
        idKey: 'react-hydration',
        question: 'Hydration mismatch warning when rendering local timestamps in SSR',
        answer: 'Render UTC ISO strings during SSR and format locale dates inside useEffect after mount to eliminate hydration drift.',
        query: 'hydration mismatch local timestamps SSR',
      },
      {
        idKey: 'grpc-deadline',
        question: 'Upstream RPC cancels with DEADLINE_EXCEEDED under bursty queue load',
        answer: 'Propagate context deadlines explicitly and cap per-worker concurrency with semaphore backpressure.',
        query: 'DEADLINE_EXCEEDED RPC semaphore backpressure',
      },
      {
        idKey: 'cache-stampede',
        question: 'Redis cache stampede spikes database CPU when hot key expires',
        answer: 'Use singleflight request coalescing with probabilistic early expiration (XFetch) on hot Redis keys.',
        query: 'Redis cache stampede singleflight XFetch',
      },
      {
        idKey: 'tls-alpn',
        question: 'HTTP/2 downgrade behind load balancer causing ERR_HTTP2_PROTOCOL_ERROR',
        answer: 'Negotiate h2 over ALPN on the TLS listener and avoid hop-by-hop Connection headers in proxied responses.',
        query: 'ERR_HTTP2_PROTOCOL_ERROR ALPN hop-by-hop',
      },
      {
        idKey: 'cors-preflight',
        question: 'Browser blocks PATCH requests with preflight CORS failure',
        answer: 'Include PATCH in Access-Control-Allow-Methods and echo Authorization in Access-Control-Allow-Headers.',
      },
      {
        idKey: 'memory-leak',
        question: 'EventEmitter MaxListenersExceededWarning in long-lived SSE connections',
        answer: 'Unregister the store onEvent listener inside the response close handler to prevent SSE listener leaks.',
      },
      {
        idKey: 'git-worktree',
        question: 'Parallel agents colliding on shared git index lock in monorepo',
        answer: 'Give each worker an isolated git worktree branch and enforce strict file ownership per workstream.',
      },
      {
        idKey: 'schema-ladder',
        question: 'Older CLI refuses board opened by newer build with schema_too_new',
        answer: 'Check core.schema_write_min and core.schema_read_min in board_meta and upgrade the CLI binary.',
      },
      {
        idKey: 'entropy-secrets',
        question: 'Generic secret scanner flags documentation placeholders like <YOUR_API_KEY>',
        answer: 'Filter values with isPlaceholderSecret and require Shannon entropy > 3.5 while ignoring publishable key names.',
      },
    ]

    const targetIds = new Map<string, Set<string>>()

    // Seed 20 target Q&A threads with accepted answers (👍 + ✅ from peerB)
    for (const spec of targetSpecs) {
      const q = board.postMessage(lead, { channel: 'dev', text: spec.question }).message
      const a = board.postMessage(peerA, { re: q.id, text: spec.answer }).message
      board.reactMessage(peerB, a.id, { emoji: '+1' })
      board.reactMessage(peerB, a.id, { emoji: 'white_check_mark' })
      targetIds.set(spec.idKey, new Set([q.id, a.id]))
    }

    // Seed 200 look-alike noise posts using overlapping engineering vocabulary
    const topics = [
      'agent-toolkit-for-aws staging note without retry config',
      'vitest runner output formatting discussion for CI',
      'SQLite WAL mode benchmark scratchpad in dev',
      'TypeScript tsconfig check for @types/node upgrade checklist',
      'FTS5 query syntax notes from sprint planning',
      'OIDC login button styling and redirect URL list',
      'Stripe dashboard billing settings walkthrough',
      'Docker compose local port mapping reminder',
      'Unicode normalization note for markdown preview',
      'Task queue dashboard layout and sprint backlog',
      'JSONL log viewer pagination tweak',
      'React SSR bundle size optimization memo',
      'gRPC proto linting configuration update',
      'Redis connection pool metrics dashboard',
      'TLS certificate renewal calendar reminder',
      'HTTP-429 rate limit alert notification template',
      'ERR_MODULE_NOT_FOUND seen once on stale node_modules',
      'src/core/sqlite-store.ts line count review comment',
      'PKCE docs link shared in onboarding thread',
      'Webhook retry queue status update for ops',
    ]
    for (let i = 0; i < 200; i++) {
      const topic = topics[i % topics.length]!
      board.postMessage(lead, {
        channel: 'dev',
        text: `Daily standup noise #${i}: briefly mentioned ${topic} during triage without resolution.`,
      })
    }

    // Evaluate 15 agent queries for Top-5 Recall
    const evalQueries = targetSpecs.filter((s) => s.query !== undefined)
    expect(evalQueries).toHaveLength(15)

    let top5Hits = 0
    for (const spec of evalQueries) {
      const results = board.search(lead, { query: spec.query!, scope: 'messages', limit: 5 })
      const expected = targetIds.get(spec.idKey)!
      if (results.some((r) => expected.has(r.id))) {
        top5Hits += 1
      }
    }
    const recall = top5Hits / evalQueries.length
    expect(recall, `top-5 recall was ${top5Hits}/${evalQueries.length}`).toBeGreaterThanOrEqual(0.85)

    // Direct reranking comparison: identical lexical text, accepted answer vs unconfirmed noise vs downvoted vs self-liked
    const identicalText = 'Canonical zq91x recovery procedure for quorum split brain recovery'
    const noiseMsg = board.postMessage(lead, { channel: 'dev', text: identicalText }).message
    const downvotedMsg = board.postMessage(lead, { channel: 'dev', text: identicalText }).message
    const selfLikedMsg = board.postMessage(peerA, { channel: 'dev', text: identicalText }).message
    const acceptedMsg = board.postMessage(peerA, { channel: 'dev', text: identicalText }).message

    board.reactMessage(peerB, downvotedMsg.id, { emoji: '-1' })
    // Self-reactions must NOT boost
    board.reactMessage(peerA, selfLikedMsg.id, { emoji: '+1' })
    board.reactMessage(peerA, selfLikedMsg.id, { emoji: 'white_check_mark' })
    // Peer positive + accepted reactions MUST boost
    board.reactMessage(peerB, acceptedMsg.id, { emoji: '+1' })
    board.reactMessage(lead, acceptedMsg.id, { emoji: 'white_check_mark' })

    const ranked = board.search(lead, { query: 'zq91x quorum split brain', scope: 'messages', limit: 10 })
    const ids = ranked.map((h) => h.id)
    expect(ids[0]).toBe(acceptedMsg.id)
    expect(ids.indexOf(acceptedMsg.id)).toBeLessThan(ids.indexOf(noiseMsg.id))
    expect(ids.indexOf(noiseMsg.id)).toBeLessThan(ids.indexOf(downvotedMsg.id))

    // Self-liked message must score identically to unconfirmed noise (no self-boost)
    const selfScore = ranked.find((h) => h.id === selfLikedMsg.id)!.score
    const noiseScore = ranked.find((h) => h.id === noiseMsg.id)!.score
    expect(selfScore).toBeCloseTo(noiseScore, 6)

    // Gentle recency decay via injected clock (no wall clock)
    const oldPost = board.postMessage(lead, {
      channel: 'dev',
      text: 'Recency probe xr77v storage durability checklist',
    }).message
    clockMs += 365 * 86_400_000 // advance 1 year
    const freshPost = board.postMessage(lead, {
      channel: 'dev',
      text: 'Recency probe xr77v storage durability checklist',
    }).message

    const recencyHits = board.search(lead, { query: 'xr77v durability', scope: 'messages', limit: 5 })
    expect(recencyHits[0]!.id).toBe(freshPost.id)
    expect(recencyHits[1]!.id).toBe(oldPost.id)
    // 1-year half-life: fresh magnitude is ~2x older magnitude
    expect(Math.abs(recencyHits[0]!.score) / Math.abs(recencyHits[1]!.score)).toBeCloseTo(2, 2)
  })
})

describe('Damerau-Levenshtein & channel typo detection (core + thin client parity)', () => {
  const existing = ['dev', 'build', 'work', 'general', 'repos/app/dev', 'repos/app/work', 'repos/other/work']

  for (const [label, dl, find] of [
    ['core/search-query', damerauLevenshtein, findSimilarChannel],
    ['client/redact', clientDamerauLevenshtein, clientFindSimilarChannel],
  ] as const) {
    it(`${label}: computes adjacent transposition as distance 1 and detects typos accurately`, () => {
      expect(dl('dve', 'dev')).toBe(1)
      expect(dl('biuld', 'build')).toBe(1)
      expect(dl('wrok', 'work')).toBe(1)
      expect(dl('dev', 'dev')).toBe(0)
      expect(dl('', 'abc')).toBe(3)

      // Standard typos
      expect(find('dve', existing)).toBe('dev')
      expect(find('biuld', existing)).toBe('build')
      expect(find('genreal', existing)).toBe('general')

      // Slash-hierarchical same-parent preference
      expect(find('repos/app/wrok', existing)).toBe('repos/app/work')
      expect(find('repos/app/dve', existing)).toBe('repos/app/dev')

      // Full-path fallback when typo is in parent prefix
      expect(find('rpeos/app/dev', existing)).toBe('repos/app/dev')

      // Short names (min len <= 2 -> maxDist 0) never false-match
      expect(find('a', ['b', 'ab', 'dev'])).toBeNull()
      expect(find('dv', ['de', 'dev'])).toBeNull()

      // Exact match never flagged as typo
      expect(find('dev', ['dev', 'deva'])).toBeNull()
      expect(find('#dev', ['dev', 'deva'])).toBeNull()

      // Unrelated channel returns null
      expect(find('completely-unrelated-channel', existing)).toBeNull()
    })
  }
})
