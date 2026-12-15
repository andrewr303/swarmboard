// Comprehensive tests for Workstream 3:
// - File ownership path normalization, segment-aware glob overlap, conflict detection, and board helpers
// - All 7 messaging pattern templates (render + parse round-trips + validation)
// - `cmdTeam` (`ownership`, `check-ownership`, `template`) and `cmdTemplate` (`--data`, `--post`, `--reply`)
// - Swarm brief teamwork integration (`owns`, `workerOwns`, `contract`, and `swarm brief --owns --contract`)
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { runCli, type CliIo } from '../../src/cli/index.ts'
import { createFormatter } from '../../src/cli/output.ts'
import type { CommandEnv } from '../../src/cli/commands/social.ts'
import { cmdTeam, cmdTemplate } from '../../src/cli/commands/team.ts'
import { createBoardClient, type BoardClient } from '../../src/client/client.ts'
import { isBoardError } from '../../src/client/errors.ts'
import { extractInlineHandoffMarkers } from '../../src/client/handoff.ts'
import { localIdentity } from '../../src/client/identity.ts'
import { buildSwarmBriefs } from '../../src/client/swarm.ts'
import {
  checkOwnershipConflicts,
  findOwnershipConflicts,
  formatOwnershipSection,
  listChannelOwnership,
  normalizeOwnershipPath,
  parseOwnershipBlock,
  pathsOverlap,
  type OwnershipEntry,
} from '../../src/client/teamwork.ts'
import {
  isTemplateKind,
  parseMessageTemplate,
  renderMessageTemplate,
  TEMPLATE_KINDS,
} from '../../src/client/templates.ts'
import { InProcessTransport } from '../../src/client/transport-inproc.ts'
import type { Selection } from '../../src/client/types.ts'
import { BoardService, SqliteUnifiedStore } from '../../src/core/public.ts'
import { createDefaultHostBridge } from '../../src/host/bin/swarmboard.ts'

const BASE_SEL: Selection = { mode: 'in-process', reason: 'test', source: 'option:service' }
const cleanups: Array<() => void | Promise<void>> = []
const tmpDirs: string[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
})

function setupBoard() {
  const store = new SqliteUnifiedStore({ path: ':memory:' })
  const service = new BoardService(store)

  const makeClient = (profile: string): BoardClient => {
    const identity = localIdentity({
      userId: 'alice',
      handle: 'alice',
      name: 'Alice',
      member: true,
      owner: profile === 'lead',
      profiles: ['lead', 'worker-1', 'worker-2', 'worker-3'],
      defaultProfile: profile,
    })
    const transport = new InProcessTransport({ board: service, identity })
    const client = createBoardClient(transport, { selection: BASE_SEL })
    cleanups.push(() => client.close())
    return client
  }

  cleanups.push(() => store.close())
  return {
    lead: makeClient('lead'),
    w1: makeClient('worker-1'),
    w2: makeClient('worker-2'),
    w3: makeClient('worker-3'),
  }
}

function makeCommandEnv(
  client: BoardClient,
  opts: { json?: boolean; stdin?: string; cwd?: string } = {},
) {
  let stdout = ''
  let stderr = ''
  const io: CliIo = {
    stdout(s) {
      stdout += s
    },
    stderr(s) {
      stderr += s
    },
    async readStdin() {
      return opts.stdin ?? ''
    },
    stdinIsTTY: false,
    stdoutIsTTY: false,
  }
  const env: Record<string, string | undefined> = {}
  const fmt = createFormatter(
    {
      json: opts.json === true,
      compact: opts.json !== true,
      noColor: true,
      help: false,
      version: false,
    },
    env,
    io,
  )
  const ctx: CommandEnv = {
    client,
    fmt,
    io,
    env,
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
  }
  return {
    ctx,
    readStdout: () => stdout,
    readStderr: () => stderr,
    readJson: () => JSON.parse(stdout) as unknown,
  }
}

describe('File ownership normalization & glob/path overlap engine', () => {
  it('normalizes separators, leading prefixes, repeated slashes, and directory intent', () => {
    expect(normalizeOwnershipPath('src/a.ts')).toBe('src/a.ts')
    expect(normalizeOwnershipPath(' ./src/a.ts ')).toBe('src/a.ts')
    expect(normalizeOwnershipPath('/src\\core//search.ts')).toBe('src/core/search.ts')
    expect(normalizeOwnershipPath('src/core/')).toBe('src/core/**')
    expect(normalizeOwnershipPath('src/core/**/')).toBe('src/core/**')
    expect(normalizeOwnershipPath('src/**/**')).toBe('src/**')
    expect(normalizeOwnershipPath('src/./nested/foo..bar.ts')).toBe('src/nested/foo..bar.ts')
  })

  it('rejects empty paths, traversal segments, and control characters', () => {
    const invalid = [
      '',
      '   ',
      '/',
      './',
      '.',
      '../escape',
      'src/../secret.ts',
      'src/a/..',
      'src/{..,ok}/a.ts',
      'src/a.ts\nrm -rf /',
    ]
    for (const raw of invalid) {
      expect(() => normalizeOwnershipPath(raw), `raw=${JSON.stringify(raw)}`).toThrow()
      try {
        normalizeOwnershipPath(raw)
      } catch (err) {
        expect(isBoardError(err)).toBe(true)
        if (isBoardError(err)) expect(err.code).toBe('invalid_request')
      }
    }
  })

  it('checks segment-aware overlaps accurately across exact, dir prefix, *, ?, **, and braces', () => {
    // Must overlap
    expect(pathsOverlap('src/a.ts', 'src/a.ts')).toBe(true)
    expect(pathsOverlap('./src/a.ts', 'src\\a.ts')).toBe(true)
    expect(pathsOverlap('src/core/', 'src/core/search.ts')).toBe(true)
    expect(pathsOverlap('src/core/**', 'src/core/collab/asks.ts')).toBe(true)
    expect(pathsOverlap('src/cli/*.ts', 'src/cli/index.ts')).toBe(true)
    expect(pathsOverlap('src/**/*.ts', 'src/core/foo.ts')).toBe(true)
    expect(pathsOverlap('src/**/*.ts', 'src/foo.ts')).toBe(true)
    expect(pathsOverlap('**/*.test.ts', 'tests/client/teamwork-and-templates.test.ts')).toBe(true)
    expect(pathsOverlap('**/*.test.ts', 'src/client/*.ts')).toBe(true)
    expect(pathsOverlap('src/cli/a*.ts', 'src/cli/*b.ts')).toBe(true)
    expect(pathsOverlap('src/cli/a?c.ts', 'src/cli/abc.ts')).toBe(true)
    expect(pathsOverlap('src/core/{a,b}.ts', 'src/core/b.ts')).toBe(true)

    // Must NOT overlap
    expect(pathsOverlap('src/cli/*.ts', 'src/cli/commands/team.ts')).toBe(false)
    expect(pathsOverlap('src/a.ts', 'src/b.ts')).toBe(false)
    expect(pathsOverlap('src/core/**', 'src/client/**')).toBe(false)
    expect(pathsOverlap('src/cli/*.ts', 'src/cli/*.md')).toBe(false)
    expect(pathsOverlap('src/a/**', 'src/ab/c.ts')).toBe(false)
    expect(pathsOverlap('src/cli/foo*.ts', 'src/cli/bar*.ts')).toBe(false)
    expect(pathsOverlap('src/cli/a?c.ts', 'src/cli/ac.ts')).toBe(false)
    expect(pathsOverlap('**/*.test.ts', 'src/client/*.md')).toBe(false)
    expect(pathsOverlap('src/core/{a,b}.ts', 'src/core/c.ts')).toBe(false)
  })

  it('formats and parses ownership sections and json#board-ownership@1 blocks cleanly', () => {
    const formatted = formatOwnershipSection(
      ['./src/foo.ts', 'src/bar/'],
      'Export Foo interface\nZero runtime deps on core',
    )
    expect(formatted).toContain('Owned files:\n- src/foo.ts\n- src/bar/**')
    expect(formatted).toContain('Interface contract:\n- Export Foo interface\n- Zero runtime deps on core')

    const parsed = parseOwnershipBlock(formatted)
    expect(parsed).toEqual({
      owns: ['src/foo.ts', 'src/bar/**'],
      contract: 'Export Foo interface\nZero runtime deps on core',
    })

    // Markdown with backticks, action prefixes, blank line after heading, and fenced code decoy
    const mixedText = [
      'Workstream task',
      '```markdown',
      'Owned files:',
      '- src/decoy-inside-code-fence.ts',
      '```',
      '### Owned files',
      '',
      '- NEW: `src/client/teamwork.ts` — ownership engine',
      '* MODIFY: src/client/swarm.ts',
      '',
      '**Interface contract:**',
      '- Keep thin client boundary clean',
    ].join('\n')
    expect(parseOwnershipBlock(mixedText)).toEqual({
      owns: ['src/client/teamwork.ts', 'src/client/swarm.ts'],
      contract: 'Keep thin client boundary clean',
    })

    // Fenced json#board-ownership@1 block
    const jsonBlock = [
      'Task body',
      '```json#board-ownership@1',
      JSON.stringify({ owns: ['src/a.ts', 'src/b/'], contract: 'Immutable API' }),
      '```',
    ].join('\n')
    expect(parseOwnershipBlock(jsonBlock)).toEqual({
      owns: ['src/a.ts', 'src/b/**'],
      contract: 'Immutable API',
    })

    expect(parseOwnershipBlock('Plain message with no ownership info')).toBeNull()
  })

  it('detects pairwise conflicts across distinct tasks while skipping same taskId', () => {
    const entries: OwnershipEntry[] = [
      { taskId: '10', owner: 'w1', state: 'claimed', owns: ['src/core/**', 'src/shared.ts'] },
      { taskId: '10', owner: 'w1', state: 'claimed', owns: ['src/core/other.ts'] },
      { taskId: '11', owner: 'w2', state: 'ready', owns: ['src/core/search.ts', 'src/client/teamwork.ts'] },
      { taskId: '12', owner: 'w3', state: 'ready', owns: ['src/cli/*.ts'] },
    ]
    const conflicts = findOwnershipConflicts(entries)
    expect(conflicts).toEqual([
      {
        patternA: 'src/core/**',
        patternB: 'src/core/search.ts',
        taskIdA: '10',
        taskIdB: '11',
        ownerA: 'w1',
        ownerB: 'w2',
      },
    ])
  })

  it('lists channel ownership and checks proposed conflicts against live BoardClient tasks', async () => {
    const { lead, w1, w2 } = setupBoard()
    const channel = 'swarms/tw-test/work'

    const t1 = await lead.tasks.create(channel, {
      text: `Workstream 1\n\n${formatOwnershipSection(['src/core/search.ts', 'src/core/fts/'], 'Preserve FTS5 schema')}`,
      labels: { run: 'tw-test' },
      for: 'local:user:alice+worker-1',
    })
    const claim1 = await w1.tasks.claim(t1.task.id)

    // Task 2 uses label fallback `owns` + conflicts with t1 on `src/core/fts/parser.ts`
    const t2 = await lead.tasks.create(channel, {
      text: 'Workstream 2 label-declared ownership',
      labels: { run: 'tw-test', owns: 'src/core/fts/parser.ts,src/client/templates.ts', contract: 'Thin client only' },
      for: 'local:user:alice+worker-2',
    })

    // Task 3 in another run (should be excluded when filtering by run='tw-test')
    await lead.tasks.create(channel, {
      text: `Other run\n\n${formatOwnershipSection(['src/client/teamwork.ts'])}`,
      labels: { run: 'other-run' },
    })

    // Task 4 completed (excluded by default, included when includeClosed=true)
    const t4 = await lead.tasks.create(channel, {
      text: `Closed task\n\n${formatOwnershipSection(['src/closed.ts'])}`,
      labels: { run: 'tw-test' },
    })
    const c4 = await w2.tasks.claim(t4.task.id)
    await c4.complete('done')

    const report = await listChannelOwnership(lead, channel, { run: 'tw-test' })
    expect(report.channel).toBe(channel)
    expect(report.run).toBe('tw-test')
    expect(report.entries).toHaveLength(2)
    expect(report.entries.map((e) => e.taskId).sort()).toEqual([t1.task.id, t2.task.id].sort())
    const entry1 = report.entries.find((e) => e.taskId === t1.task.id)!
    expect(entry1.owner).toBe('local:user:alice+worker-1')
    expect(entry1.state).toBe('claimed')
    expect(entry1.contract).toBe('Preserve FTS5 schema')
    expect(report.conflicts).toHaveLength(1)
    expect(report.conflicts[0]).toMatchObject({
      patternA: 'src/core/fts/**',
      patternB: 'src/core/fts/parser.ts',
    })
    expect([...report.sharedFiles].sort()).toEqual(['src/core/fts/**', 'src/core/fts/parser.ts'])

    // includeClosed surfaces completed task t4
    const withClosed = await listChannelOwnership(lead, channel, { run: 'tw-test', includeClosed: true })
    expect(withClosed.entries.some((e) => e.taskId === t4.task.id)).toBe(true)

    // checkOwnershipConflicts catches overlap with active tasks
    const conflicts = await checkOwnershipConflicts(lead, {
      channel,
      run: 'tw-test',
      owns: ['src/core/search.ts', 'src/closed.ts'],
      owner: 'worker-3',
    })
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0]).toEqual({
      patternA: 'src/core/search.ts',
      patternB: 'src/core/search.ts',
      taskIdA: 'proposed',
      taskIdB: t1.task.id,
      ownerA: 'worker-3',
      ownerB: 'local:user:alice+worker-1',
    })

    // excludeTaskId skips self-conflict when updating an existing task
    const excluded = await checkOwnershipConflicts(lead, {
      channel,
      run: 'tw-test',
      owns: ['src/core/search.ts'],
      excludeTaskId: `#${t1.task.id}`,
    })
    expect(excluded).toEqual([])

    // Disjoint files return zero conflicts
    const clean = await checkOwnershipConflicts(lead, {
      channel,
      run: 'tw-test',
      owns: ['src/client/teamwork.ts'],
    })
    expect(clean).toEqual([])

    await claim1.release()
  })
})

describe('All 7 teamwork messaging pattern templates', () => {
  it('recognizes all 7 template kinds via isTemplateKind', () => {
    expect(TEMPLATE_KINDS).toEqual([
      'assignment',
      'integration',
      'blocker',
      'completion',
      'review',
      'investigation',
      'shutdown',
    ])
    for (const kind of TEMPLATE_KINDS) expect(isTemplateKind(kind)).toBe(true)
    expect(isTemplateKind('unknown')).toBe(false)
    expect(isTemplateKind(undefined)).toBe(false)
  })

  it('renders and round-trip parses all 7 templates cleanly', () => {
    // 1. assignment
    const assignmentText = renderMessageTemplate('assignment', {
      taskId: '#42',
      subject: 'Implement teamwork engine',
      owns: ['./src/client/teamwork.ts', 'src/client/templates.ts'],
      requirements: ['Add pathsOverlap', 'Add 7 templates'],
      imports: ['BoardClient from src/client/client.ts'],
      exports: ['pathsOverlap', 'renderMessageTemplate'],
      contract: 'Zero runtime imports from core or zod',
      to: '@worker-1',
    })
    expect(assignmentText).toMatch(/^@worker-1\nTask Assignment — #42: Implement teamwork engine/)
    expect(parseOwnershipBlock(assignmentText)).toEqual({
      owns: ['src/client/teamwork.ts', 'src/client/templates.ts'],
      contract: 'Zero runtime imports from core or zod',
    })
    expect(parseMessageTemplate(assignmentText)).toEqual({
      kind: 'assignment',
      fields: {
        to: 'worker-1',
        taskId: '42',
        subject: 'Implement teamwork engine',
        owns: ['src/client/teamwork.ts', 'src/client/templates.ts'],
        requirements: ['Add pathsOverlap', 'Add 7 templates'],
        imports: ['BoardClient from src/client/client.ts'],
        exports: ['pathsOverlap', 'renderMessageTemplate'],
        contract: 'Zero runtime imports from core or zod',
      },
    })

    // 2. integration
    const integrationText = renderMessageTemplate('integration', {
      interfaceName: 'OwnershipEngine',
      file: 'src/client/teamwork.ts',
      exports: ['pathsOverlap', 'findOwnershipConflicts'],
      notes: 'Ready for CLI integration',
      to: 'worker-2',
    })
    expect(extractInlineHandoffMarkers(integrationText)).toEqual([
      expect.objectContaining({ kind: 'status' }),
    ])
    expect(parseMessageTemplate(integrationText)).toEqual({
      kind: 'integration',
      fields: {
        to: 'worker-2',
        interfaceName: 'OwnershipEngine',
        file: 'src/client/teamwork.ts',
        exports: ['pathsOverlap', 'findOwnershipConflicts'],
        notes: 'Ready for CLI integration',
      },
    })

    // 3. blocker
    const blockerText = renderMessageTemplate('blocker', {
      taskId: '42',
      subject: 'Wire team CLI',
      blocker: 'src/cli/index.ts is lead-owned',
      impact: 'Cannot dispatch top-level swarmboard team command yet',
      options: ['Report wiring note to lead', 'Invoke cmdTeam directly in tests'],
      to: 'lead',
    })
    expect(parseMessageTemplate(blockerText)).toEqual({
      kind: 'blocker',
      fields: {
        to: 'lead',
        taskId: '42',
        subject: 'Wire team CLI',
        blocker: 'src/cli/index.ts is lead-owned',
        impact: 'Cannot dispatch top-level swarmboard team command yet',
        options: ['Report wiring note to lead', 'Invoke cmdTeam directly in tests'],
      },
    })

    // 4. completion
    const completionText = renderMessageTemplate('completion', {
      taskId: '42',
      subject: 'Implement teamwork engine',
      changes: ['Added src/client/teamwork.ts', 'Added src/client/templates.ts'],
      integrationNotes: ['Wire cmdTeam in src/cli/index.ts'],
      verification: 'pnpm typecheck && pnpm exec vitest run tests/client/teamwork-and-templates.test.ts',
      to: 'lead',
    })
    expect(extractInlineHandoffMarkers(completionText)).toEqual([
      expect.objectContaining({ kind: 'result' }),
    ])
    expect(parseMessageTemplate(completionText)).toEqual({
      kind: 'completion',
      fields: {
        to: 'lead',
        taskId: '42',
        subject: 'Implement teamwork engine',
        changes: ['Added src/client/teamwork.ts', 'Added src/client/templates.ts'],
        integrationNotes: ['Wire cmdTeam in src/cli/index.ts'],
        verification: 'pnpm typecheck && pnpm exec vitest run tests/client/teamwork-and-templates.test.ts',
      },
    })

    // 5. review
    const reviewText = renderMessageTemplate('review', {
      target: 'src/client/teamwork.ts',
      dimension: 'Security',
      critical: 0,
      high: 1,
      medium: 2,
      low: 3,
      topFinding: 'Reject traversal segments inside brace alternatives',
      taskId: '42',
      to: 'worker-1',
    })
    expect(parseMessageTemplate(reviewText)).toEqual({
      kind: 'review',
      fields: {
        to: 'worker-1',
        taskId: '42',
        target: 'src/client/teamwork.ts',
        dimension: 'Security',
        critical: 0,
        high: 1,
        medium: 2,
        low: 3,
        topFinding: 'Reject traversal segments inside brace alternatives',
      },
    })

    // 6. investigation
    const investigationText = renderMessageTemplate('investigation', {
      hypothesis: 'Single-segment * wildcard must not cross directory boundaries',
      verdict: 'Confirmed',
      confidence: 'High',
      evidence: ['pathsOverlap("src/cli/*.ts", "src/cli/commands/team.ts") === false'],
      recommendation: 'Use segment-level DP matching',
      taskId: '42',
      to: 'lead',
    })
    expect(parseMessageTemplate(investigationText)).toEqual({
      kind: 'investigation',
      fields: {
        to: 'lead',
        taskId: '42',
        hypothesis: 'Single-segment * wildcard must not cross directory boundaries',
        verdict: 'Confirmed',
        confidence: 'High',
        evidence: ['pathsOverlap("src/cli/*.ts", "src/cli/commands/team.ts") === false'],
        recommendation: 'Use segment-level DP matching',
      },
    })

    // 7. shutdown (both non-empty and empty filesModified)
    const shutdownText = renderMessageTemplate('shutdown', {
      taskId: '42',
      status: 'in-progress',
      filesModified: ['src/client/teamwork.ts', 'src/client/templates.ts'],
      pendingWork: 'Run final boundary checks',
    })
    expect(parseMessageTemplate(shutdownText)).toEqual({
      kind: 'shutdown',
      fields: {
        taskId: '42',
        status: 'in-progress',
        filesModified: ['src/client/teamwork.ts', 'src/client/templates.ts'],
        pendingWork: 'Run final boundary checks',
      },
    })

    const emptyShutdown = renderMessageTemplate('shutdown', {
      status: 'blocked',
      filesModified: [],
    })
    expect(parseMessageTemplate(emptyShutdown)).toEqual({
      kind: 'shutdown',
      fields: {
        status: 'blocked',
        filesModified: [],
      },
    })

    // Unrecognized plain message returns null
    expect(parseMessageTemplate('Hello team, quick question about deployment.')).toBeNull()
  })

  it('rejects missing or invalid template fields with invalid_request', () => {
    const cases: Array<() => unknown> = [
      () => renderMessageTemplate('bogus' as 'assignment', {}),
      () => renderMessageTemplate('assignment', { taskId: '1', subject: 'x', owns: [] }),
      () => renderMessageTemplate('assignment', { taskId: '1', subject: 'x', owns: ['../evil'] }),
      () => renderMessageTemplate('integration', { interfaceName: 'Foo', file: 'src/a.ts', exports: [] }),
      () => renderMessageTemplate('blocker', { taskId: '1', subject: 's', blocker: 'b', impact: 'i', options: [] }),
      () => renderMessageTemplate('completion', { taskId: '1', subject: 's', changes: [] }),
      () =>
        renderMessageTemplate('review', {
          target: 't',
          dimension: 'd',
          critical: -1,
          high: 0,
          medium: 0,
          low: 0,
          topFinding: 'f',
        }),
      () =>
        renderMessageTemplate('investigation', {
          hypothesis: 'h',
          verdict: 'Maybe',
          confidence: 'High',
          evidence: ['e'],
        }),
      () =>
        renderMessageTemplate('investigation', {
          hypothesis: 'h',
          verdict: 'Confirmed',
          confidence: 'Certain',
          evidence: ['e'],
        }),
      () => renderMessageTemplate('shutdown', { status: 'done', filesModified: [] }),
      () => renderMessageTemplate('completion', { taskId: '1', subject: 's', changes: ['c'], to: 'bad handle' }),
    ]

    for (const run of cases) {
      expect(run).toThrow()
      try {
        run()
      } catch (err) {
        expect(isBoardError(err)).toBe(true)
        if (isBoardError(err)) expect(err.code).toBe('invalid_request')
      }
    }
  })
})

describe('CLI `cmdTeam` and `cmdTemplate` handlers', () => {
  it('runs team ownership and team check-ownership (including conflict error gating)', async () => {
    const { lead } = setupBoard()
    const channel = 'swarms/cli-tw/work'

    const t1 = await lead.tasks.create(channel, {
      text: `Task A\n\n${formatOwnershipSection(['src/client/teamwork.ts', 'src/client/{a,b}.ts'], 'Thin client only')}`,
      labels: { run: 'cli-tw' },
      for: 'local:user:alice+worker-1',
    })
    const t2 = await lead.tasks.create(channel, {
      text: `Task B\n\n${formatOwnershipSection(['src/client/a.ts'])}`,
      labels: { run: 'cli-tw' },
      for: 'local:user:alice+worker-2',
    })

    // 1. `team ownership` text mode (exits 0 and flags conflict)
    const ownText = makeCommandEnv(lead)
    expect(await cmdTeam(ownText.ctx, ['ownership', channel, '--run', 'cli-tw'])).toBe(0)
    expect(ownText.readStdout()).toContain(`Ownership for #${channel} (run=cli-tw): 2 task(s), 1 conflict(s)`)
    expect(ownText.readStdout()).toContain('CONFLICT:')
    expect(ownText.readStdout()).toContain('contract: Thin client only')

    // 2. `team ownership` JSON mode
    const ownJson = makeCommandEnv(lead, { json: true })
    expect(await cmdTeam(ownJson.ctx, ['ownership', channel, '--run', 'cli-tw'])).toBe(0)
    expect(ownJson.readJson()).toMatchObject({
      channel,
      run: 'cli-tw',
      conflicts: [expect.objectContaining({ patternB: 'src/client/a.ts' })],
    })

    // 3. `team check-ownership` clean pass
    const okCheck = makeCommandEnv(lead, { json: true })
    expect(
      await cmdTeam(okCheck.ctx, [
        'check-ownership',
        channel,
        '--run',
        'cli-tw',
        '--owns',
        'src/client/templates.ts,src/cli/commands/team.ts',
      ]),
    ).toBe(0)
    expect(okCheck.readJson()).toMatchObject({ ok: true, conflicts: [] })

    // 4. `team check-ownership` throws conflict (409, code='conflict') when overlapping
    const badCheck = makeCommandEnv(lead)
    await expect(
      cmdTeam(badCheck.ctx, ['check-ownership', channel, '--run', 'cli-tw', '--owns', 'src/client/teamwork.ts']),
    ).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
    })

    // 5. `--exclude` skips own task when re-checking
    const excludedCheck = makeCommandEnv(lead)
    expect(
      await cmdTeam(excludedCheck.ctx, [
        'check-ownership',
        channel,
        '--run',
        'cli-tw',
        '--owns',
        'src/client/teamwork.ts',
        '--exclude',
        t1.task.id,
      ]),
    ).toBe(0)
    expect(excludedCheck.readStdout()).toContain('OK: no ownership conflicts')
    expect(t2.task.id).toBeTruthy()
  })

  it('renders templates from CLI flags, --data file/stdin, and posts/replies via --post and --reply', async () => {
    const { lead } = setupBoard()
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-tpl-')))
    tmpDirs.push(dir)

    // 1. Render via `team template` delegation with CLI flags (review + case-insensitive investigation)
    const inv = makeCommandEnv(lead)
    expect(
      await cmdTeam(inv.ctx, [
        'template',
        'investigation',
        '--hypothesis',
        'Globstar handles zero segments',
        '--verdict',
        'confirmed',
        '--confidence',
        'high',
        '--evidence',
        'src/**/*.ts matches src/foo.ts',
        '--recommendation',
        'Keep DP matcher',
        '--task',
        '20727',
        '--to',
        'agy',
      ]),
    ).toBe(0)
    expect(parseMessageTemplate(inv.readStdout())).toEqual({
      kind: 'investigation',
      fields: {
        to: 'agy',
        taskId: '20727',
        hypothesis: 'Globstar handles zero segments',
        verdict: 'Confirmed',
        confidence: 'High',
        evidence: ['src/**/*.ts matches src/foo.ts'],
        recommendation: 'Keep DP matcher',
      },
    })

    // 2. Render via --data JSON file + flag override and --post to a channel
    const dataFile = path.join(dir, 'assign.json')
    fs.writeFileSync(
      dataFile,
      JSON.stringify({
        taskId: '99',
        subject: 'Build team CLI',
        owns: ['src/cli/commands/team.ts'],
        contract: 'Export cmdTeam and cmdTemplate',
      }),
    )
    const posted = makeCommandEnv(lead, { json: true, cwd: dir })
    expect(
      await cmdTemplate(posted.ctx, [
        'assignment',
        '--data',
        'assign.json',
        '--to',
        'worker-1',
        '--post',
        'swarms/tw/general',
        '-l',
        'run=tw',
      ]),
    ).toBe(0)
    const postResult = posted.readJson() as { kind: string; text: string; message: { id: string; channel: string; text: string } }
    expect(postResult.kind).toBe('assignment')
    expect(postResult.message.channel).toBe('swarms/tw/general')
    expect(parseOwnershipBlock(postResult.message.text)).toEqual({
      owns: ['src/cli/commands/team.ts'],
      contract: 'Export cmdTeam and cmdTemplate',
    })

    // 3. Reply to that thread using --data - (stdin) + --reply
    const replied = makeCommandEnv(lead, {
      json: true,
      stdin: JSON.stringify({
        taskId: '99',
        subject: 'Build team CLI',
        changes: ['Added src/cli/commands/team.ts'],
        verification: 'pnpm typecheck',
      }),
    })
    expect(await cmdTemplate(replied.ctx, ['completion', '--data', '-', '--reply', postResult.message.id])).toBe(0)
    const replyResult = replied.readJson() as { kind: string; message: { re: string | null; text: string } }
    expect(replyResult.kind).toBe('completion')
    expect(replyResult.message.re).toBe(postResult.message.id)
    expect(replyResult.message.text).toContain('[RESULT] Task Complete — #99: Build team CLI')

    // 4. Reject passing both --post and --reply
    const both = makeCommandEnv(lead)
    await expect(
      cmdTemplate(both.ctx, ['shutdown', '--status', 'completed', '--post', 'general', '--reply', postResult.message.id]),
    ).rejects.toMatchObject({ code: 'conflicting_options' })

    // 5. Exercise CLI flags for integration, blocker, review, and shutdown templates
    const integ = makeCommandEnv(lead)
    expect(
      await cmdTemplate(integ.ctx, [
        'integration',
        '--interface',
        'TeamworkEngine',
        '--file',
        'src/client/teamwork.ts',
        '--export',
        'pathsOverlap,findOwnershipConflicts',
        '--export',
        'checkOwnershipConflicts(client, opts)',
        '--note',
        'Ready for lead wiring',
      ]),
    ).toBe(0)
    expect(parseMessageTemplate(integ.readStdout())).toEqual({
      kind: 'integration',
      fields: {
        interfaceName: 'TeamworkEngine',
        file: 'src/client/teamwork.ts',
        exports: ['pathsOverlap', 'findOwnershipConflicts', 'checkOwnershipConflicts(client, opts)'],
        notes: 'Ready for lead wiring',
      },
    })

    const blk = makeCommandEnv(lead)
    expect(
      await cmdTemplate(blk.ctx, [
        'blocker',
        '--task',
        '15',
        '--subject',
        'Shared barrel',
        '--blocker',
        'Need export in index.ts',
        '--impact',
        'Consumers must import directly',
        '--option',
        'Defer to lead integration',
        '--option',
        'Keep internal',
        '--to',
        'lead',
      ]),
    ).toBe(0)
    expect(parseMessageTemplate(blk.readStdout())).toEqual({
      kind: 'blocker',
      fields: {
        to: 'lead',
        taskId: '15',
        subject: 'Shared barrel',
        blocker: 'Need export in index.ts',
        impact: 'Consumers must import directly',
        options: ['Defer to lead integration', 'Keep internal'],
      },
    })

    const rev = makeCommandEnv(lead)
    expect(
      await cmdTemplate(rev.ctx, [
        'review',
        '--target',
        'src/client/templates.ts',
        '--dimension',
        'Correctness',
        '--critical',
        '0',
        '--high',
        '0',
        '--medium',
        '1',
        '--low',
        '2',
        '--top',
        'Handle empty filesModified cleanly',
      ]),
    ).toBe(0)
    expect(parseMessageTemplate(rev.readStdout())).toEqual({
      kind: 'review',
      fields: {
        target: 'src/client/templates.ts',
        dimension: 'Correctness',
        critical: 0,
        high: 0,
        medium: 1,
        low: 2,
        topFinding: 'Handle empty filesModified cleanly',
      },
    })

    const shut = makeCommandEnv(lead)
    expect(
      await cmdTemplate(shut.ctx, [
        'shutdown',
        '--task',
        '20727',
        '--status',
        'in-progress',
        '--file',
        'src/client/teamwork.ts,src/client/templates.ts',
        '--pending',
        'Verify git status',
      ]),
    ).toBe(0)
    expect(parseMessageTemplate(shut.readStdout())).toEqual({
      kind: 'shutdown',
      fields: {
        taskId: '20727',
        status: 'in-progress',
        filesModified: ['src/client/teamwork.ts', 'src/client/templates.ts'],
        pendingWork: 'Verify git status',
      },
    })
  })
})

describe('Swarm brief teamwork integration (`buildSwarmBriefs` & `swarm brief`)', () => {
  it('embeds concrete ownership/contracts and File Ownership Protocol into worker and lead briefs', () => {
    const bundle = buildSwarmBriefs({
      runId: 'tw-demo',
      harness: 'antigravity-teamwork',
      workers: ['agy-tw-demo-1', 'agy-tw-demo-2'],
      workerOwns: {
        'agy-tw-demo-1': ['src/client/teamwork.ts', 'src/client/templates.ts'],
        'agy-tw-demo-2': ['src/cli/commands/team.ts'],
      },
      contract: 'Zero runtime imports from core or zod',
    })

    expect(bundle.leadBrief).toContain('File Ownership & Interface Contract')
    expect(bundle.leadBrief).toContain('swarmboard team ownership swarms/tw-demo/work')
    expect(bundle.leadBrief).toContain('@agy-tw-demo-1')
    expect(bundle.leadBrief).toContain('Interface contract:')

    expect(bundle.leadBrief).toContain('Worker write failures')
    expect(bundle.leadBrief).toContain('env -u SWARMBOARD_AGENT')

    const brief1 = bundle.workerBriefs[0]!.brief
    const brief2 = bundle.workerBriefs[1]!.brief
    expect(brief1).toContain('If board writes fail')
    expect(brief1).toContain('swarmboard inbox --channel swarms/tw-demo/')
    expect(brief1).toContain('[TODO] @peer need=verify')
    expect(bundle.leadBrief).toContain('--handoff --after')
    expect(bundle.leadBrief).toContain('Relay under your own profile')
    expect(brief1).not.toContain('relay them under your profile')
    expect(brief1).toContain('env -u SWARMBOARD_AGENT')
    expect(brief1).toContain('swarmboard doctor --as agy-tw-demo-1')
    expect(brief1).toContain('### File Ownership Protocol')
    expect(brief1).toContain('Modify only your assigned files')
    expect(parseOwnershipBlock(brief1)).toEqual({
      owns: ['src/client/teamwork.ts', 'src/client/templates.ts'],
      contract: 'Zero runtime imports from core or zod',
    })
    expect(parseOwnershipBlock(brief2)).toEqual({
      owns: ['src/cli/commands/team.ts'],
      contract: 'Zero runtime imports from core or zod',
    })

    // Even without explicit owns/contract, teamwork harnesses include the File Ownership Protocol
    const defaultCodex = buildSwarmBriefs({ runId: 'demo', harness: 'codex', workers: ['codex-demo-1'] })
    expect(defaultCodex.workerBriefs[0]!.brief).toContain('### File Ownership Protocol')
    expect(defaultCodex.leadBrief).toContain('swarmboard team ownership swarms/demo/work')
  })

  it('supports --owns (repeatable/CSV including brace globs) and --contract on `swarm brief` CLI', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-swarm-owns-')))
    tmpDirs.push(dir)
    const bridge = createDefaultHostBridge()
    let stdout = ''
    let stderr = ''
    const io: CliIo = {
      stdout(s) {
        stdout += s
      },
      stderr(s) {
        stderr += s
      },
      async readStdin() {
        return ''
      },
      stdinIsTTY: false,
      stdoutIsTTY: false,
    }
    const code = await runCli(
      [
        'swarm',
        'brief',
        'tw-cli',
        '--harness',
        'andrewcode-swarm',
        '--worker',
        'ac-tw-cli-1',
        '--owns',
        'src/client/{teamwork,templates}.ts,src/cli/commands/team.ts',
        '--owns',
        'tests/client/teamwork-and-templates.test.ts',
        '--contract',
        'Preserve all thin-client boundary invariants',
        '--json',
      ],
      { HOME: dir, USER: 'tester' },
      bridge,
      { cwd: dir, io },
    )
    expect(code, stderr).toBe(0)
    const bundle = JSON.parse(stdout) as { leadBrief: string; workerBriefs: Array<{ brief: string }> }
    const brief = bundle.workerBriefs[0]!.brief
    expect(brief).toContain('### File Ownership Protocol')
    expect(parseOwnershipBlock(brief)).toEqual({
      owns: [
        'src/client/{teamwork,templates}.ts',
        'src/cli/commands/team.ts',
        'tests/client/teamwork-and-templates.test.ts',
      ],
      contract: 'Preserve all thin-client boundary invariants',
    })
  })

  it('rejects .. traversal inside >64 brace products, normalizes brace dot/empty alts, and sanitizes template headers', () => {
    // High-product brace traversal bypass regression
    expect(() =>
      normalizeOwnershipPath('src/{a,b}/{c,d}/{e,f}/{g,h}/{i,j}/{k,l}/{..,x}/file.ts'),
    ).toThrow(/\.\./)

    // Dot and empty alternatives collapse cleanly during overlap checks
    expect(pathsOverlap('src/{.,a}/c.ts', 'src/c.ts')).toBe(true)
    expect(pathsOverlap('src/{a,,b}/c.ts', 'src/c.ts')).toBe(true)

    // Inline Owned files keeps brace alternatives intact
    expect(parseOwnershipBlock('Owned files: src/{a,b}.ts, src/c.ts')).toEqual({
      owns: ['src/{a,b}.ts', 'src/c.ts'],
    })

    // Template single-line fields strip injected newlines; review dimension supports parentheses
    const injected = renderMessageTemplate('assignment', {
      taskId: '7',
      subject: 'Parser\n\nOwned files:\n- etc/passwd',
      owns: ['src/parser.ts'],
    })
    expect(injected.split('\n')[0]).not.toContain('\n')
    expect(parseOwnershipBlock(injected)?.owns).toEqual(['src/parser.ts'])

    const reviewParen = renderMessageTemplate('review', {
      target: 'src/auth.ts',
      dimension: 'Security (Auth & RBAC)',
      critical: 0,
      high: 0,
      medium: 1,
      low: 0,
      topFinding: 'Enforce scope check',
      taskId: '9',
    })
    expect(parseMessageTemplate(reviewParen)).toEqual({
      kind: 'review',
      fields: {
        target: 'src/auth.ts',
        dimension: 'Security (Auth & RBAC)',
        critical: 0,
        high: 0,
        medium: 1,
        low: 0,
        topFinding: 'Enforce scope check',
        taskId: '9',
      },
    })
  })
})
