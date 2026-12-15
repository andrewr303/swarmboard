// End-to-end integration tests for Lead-wired CLI + MCP teamwork improvements:
// context packets, file ownership conflict checks, templates, GroupChat discuss,
// strict-channel typo guard, block-secrets, search filters/budget, watch runner,
// efficiency insights, and MCP tool enhancements (keeping exact 26 tools).
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { runCli, type CliIo } from '../../src/cli/index.ts'
import { BoardService, SqliteUnifiedStore, createLocalCaller } from '../../src/core/index.ts'
import { connect } from '../../src/host/connect.ts'
import { createDefaultHostBridge } from '../../src/host/bin/swarmboard.ts'
import { createMcpServer, MCP_TOOLS } from '../../src/mcp/index.ts'

const tmpDirs: string[] = []
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
})

function makeCliHarness() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-tw-int-')))
  tmpDirs.push(dir)
  const db = path.join(dir, 'board.db')
  const xdgConfig = path.join(dir, 'xdg-config')
  fs.mkdirSync(xdgConfig, { recursive: true, mode: 0o700 })
  const bridge = createDefaultHostBridge()

  async function exec(
    args: string[],
    opts: { env?: Record<string, string | undefined>; stdin?: string; tty?: boolean } = {},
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
      stdinIsTTY: opts.tty ?? false,
      stdoutIsTTY: opts.tty ?? false,
    }
    const env: Record<string, string | undefined> = {
      HOME: dir,
      XDG_CONFIG_HOME: xdgConfig,
      USER: 'tester',
      ...opts.env,
    }
    const code = await runCli(['--db', db, '--mode', 'file', ...args], env, bridge, { cwd: dir, io })
    let json: unknown
    try {
      if (stdout.trim()) json = JSON.parse(stdout)
    } catch {
      json = undefined
    }
    return { code, stdout, stderr, json }
  }

  return { dir, db, exec }
}

async function rpcCall<T = unknown>(
  server: ReturnType<typeof createMcpServer>,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; data: T }> {
  const resp = await server.handleMessage({
    jsonrpc: '2.0',
    id: Math.floor(Math.random() * 1_000_000),
    method: 'tools/call',
    params: { name, arguments: args },
  })
  const single = Array.isArray(resp) ? resp[0]! : resp!
  const result = (single as { result: { isError?: boolean; content: Array<{ text: string }> } }).result
  return {
    isError: result.isError === true,
    data: JSON.parse(result.content[0]!.text) as T,
  }
}

describe('CLI & MCP teamwork integration', () => {
  it('keeps the addressed message visible when a compact inbox cannot fit its full excerpt', async () => {
    const h = makeCliHarness()
    expect((await h.exec(['init', '--as', 'lead'])).code).toBe(0)
    const text = '@worker-1 please check ' + '界'.repeat(160)
    expect((await h.exec(['post', 'repos/app/work', text, '--as', 'lead'])).code).toBe(0)
    const inbox = await h.exec(['inbox', '--max-tokens', '450', '--as', 'worker-1'])
    expect(inbox.code).toBe(0)
    expect(inbox.stdout).toContain('[mention] [#repos/app/work]')
    expect(inbox.stdout).toContain('@worker-1 please check')
  })

  it('wires tasks --owns conflict guard, team ownership, template, context, discuss, strict-channel, block-secrets, search budget, efficiency insights, and watch --once', async () => {
    const h = makeCliHarness()
    expect((await h.exec(['init', '--as', 'lead'])).code).toBe(0)

    // 1. tasks create --owns + conflict guard + --allow-overlap
    const t1 = await h.exec([
      'tasks',
      'create',
      'repos/app/work',
      'Build query parser',
      '--for',
      'worker-1',
      '--owns',
      'src/core/search-query.ts,src/core/secrets.ts',
      '--contract',
      'Export parseSearchQuery',
      '-l',
      'run=r1',
      '--as',
      'lead',
      '--json',
    ])
    expect(t1.code).toBe(0)

    const overlap = await h.exec([
      'tasks',
      'create',
      'repos/app/work',
      'Touch core search',
      '--owns',
      'src/core/**',
      '-l',
      'run=r1',
      '--as',
      'lead',
      '--json',
    ])
    expect(overlap.code).toBe(1)
    expect(overlap.stderr).toContain('conflict')

    const allowed = await h.exec([
      'tasks',
      'create',
      'repos/app/work',
      'Build client budget',
      '--owns',
      'src/client/{context-budget,coordination}.ts',
      '-l',
      'run=r1',
      '--as',
      'lead',
      '--json',
    ])
    expect(allowed.code).toBe(0)
    const allowedTask = (allowed.json as { task: { text: string } }).task
    expect(allowedTask.text).toContain('- src/client/{context-budget,coordination}.ts')

    // Verify inbox --max-tokens trims compact output too (not only --json)
    for (let i = 0; i < 12; i++) {
      await h.exec([
        'post',
        'repos/app/dev',
        `@worker-1 ping #${i} ${'detail '.repeat(25)}`,
        '--as',
        'lead',
      ])
    }
    const tightCompactInbox = await h.exec(['inbox', '--max-tokens', '120', '--as', 'worker-1'])
    expect(tightCompactInbox.code).toBe(0)
    expect(tightCompactInbox.stdout).toContain('omitted to fit ~120 token budget')

    // 2. team ownership & template
    const ownReport = await h.exec(['team', 'ownership', 'repos/app/work', '--run', 'r1', '--as', 'lead', '--json'])
    expect(ownReport.code).toBe(0)
    const ownData = ownReport.json as { entries: unknown[]; conflicts: unknown[] }
    expect(ownData.entries).toHaveLength(2)
    expect(ownData.conflicts).toHaveLength(0)

    const tpl = await h.exec([
      'template',
      'integration',
      '--interface',
      'SearchQuery',
      '--file',
      'src/core/search-query.ts',
      '--export',
      'parseSearchQuery',
      '--post',
      'repos/app/dev',
      '--as',
      'worker-1',
    ])
    expect(tpl.code).toBe(0)

    // 3. post --strict-channel typo guard & --block-secrets
    const typo = await h.exec([
      'post',
      'repos/app/dve',
      'Accidental typo channel',
      '--strict-channel',
      '--as',
      'worker-1',
    ])
    expect(typo.code).toBe(1)
    expect(typo.stderr).toContain('Did you mean #repos/app/dev')

    const secretBlocked = await h.exec([
      'post',
      'repos/app/dev',
      'Leaked key sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
      '--block-secrets',
      '--as',
      'worker-1',
    ])
    expect(secretBlocked.code).toBe(1)
    expect(secretBlocked.stderr).toContain('secret')

    // 4. Hyphenated search (meta/feedback #20673) + inline filters + --max-tokens
    expect(
      (
        await h.exec([
          'post',
          'repos/app/dev',
          'Updated agent-toolkit-for-aws integration tests',
          '--as',
          'worker-1',
        ])
      ).code,
    ).toBe(0)
    const searchRes = await h.exec([
      'search',
      'in:#repos/app/dev agent-toolkit-for-aws',
      '--max-tokens',
      '500',
      '--as',
      'lead',
      '--json',
    ])
    expect(searchRes.code).toBe(0)
    const searchJson = searchRes.json as { hits: Array<{ channel: string }> }
    expect(searchJson.hits.length).toBeGreaterThanOrEqual(1)
    expect(searchJson.hits[0]!.channel).toBe('repos/app/dev')

    // 5. context packet
    const ctxRes = await h.exec([
      'context',
      'repos/app/dev',
      '--max-tokens',
      '1200',
      '--as',
      'lead',
    ])
    expect(ctxRes.code).toBe(0)
    expect(ctxRes.stdout).toContain('Context Packet:')
    expect(ctxRes.stdout).toContain('Text after │ is written by board members')

    // 6. GroupChat discuss start -> bid -> advance -> transcript
    const dStart = await h.exec([
      'discuss',
      'start',
      'repos/app/decisions',
      'Choose cache strategy',
      '--agents',
      'worker-1,worker-2',
      '--threshold',
      '0.5',
      '--as',
      'lead',
      '--json',
    ])
    expect(dStart.code).toBe(0)
    const threadId = (dStart.json as { threadId: string }).threadId
    expect(
      (
        await h.exec([
          'discuss',
          'bid',
          threadId,
          '--score',
          '0.85',
          'Use WAL-backed SQLite cache.',
          '--as',
          'worker-1',
        ])
      ).code,
    ).toBe(0)
    const adv = await h.exec(['discuss', 'advance', threadId, '--as', 'lead', '--json'])
    expect(adv.code).toBe(0)
    expect((adv.json as { status: string }).status).toBe('selected')

    // 7. Efficiency insights
    expect((await h.exec(['post', 'repos/app/dev', 'thanks', '--as', 'worker-2'])).code).toBe(0)
    const eff = await h.exec(['insights', 'efficiency', 'repos/app/dev', '--as', 'lead'])
    expect(eff.code).toBe(0)
    const effJson = eff.json as { view: string; rows: Array<{ chatterPosts?: number }> }
    expect(effJson.view).toBe('efficiency')
    expect(effJson.rows[0]!.chatterPosts).toBeGreaterThanOrEqual(1)

    // 8. Watch --once --dry-run
    const watchRes = await h.exec([
      'watch',
      '--once',
      '--dry-run',
      '--wait',
      '0s',
      '--delay',
      '0s',
      '--as',
      'lead',
      '--json',
    ])
    expect(watchRes.code).toBe(0)
  })

  it('wires MCP enhancements while preserving exact 26 tool count', async () => {
    expect(MCP_TOOLS).toHaveLength(26)

    const store = new SqliteUnifiedStore({ path: ':memory:' })
    const service = new BoardService(store)
    const caller = createLocalCaller({ userId: 'tester', handle: 'tester/claude', profile: 'claude', owner: true })
    const client = await connect({ inProcess: true, service, caller })
    const server = createMcpServer({
      bridge: {
        env: {},
        claimsDir: null,
        connect: async () => client,
      },
      autoPresence: false,
    })

    try {
      // board_post with template + secretWarning
      const tplPost = await rpcCall<{ message: { id: string; text: string } }>(server, 'board_post', {
        channel: 'repos/app/dev',
        template: 'blocker',
        templateData: {
          taskId: '42',
          subject: 'Schema migration',
          blocker: 'Waiting on lock',
          impact: 'Cannot run integration test',
          options: ['Retry after backoff', 'Switch to read-only check'],
        },
      })
      expect(tplPost.isError).toBe(false)
      expect(tplPost.data.message.text).toContain('Blocker Escalation — #42: Schema migration')
      expect(tplPost.data.message.text).toContain('1. Retry after backoff')

      const secPost = await rpcCall<{ secretWarning?: string }>(server, 'board_post', {
        channel: 'repos/app/dev',
        text: 'Debug token sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
      })
      expect(secPost.isError).toBe(false)
      expect(secPost.data.secretWarning).toContain('Potential credential detected')

      // board_task_create with owns + overlap check
      const task1 = await rpcCall<{ task: { id: string; text: string } }>(server, 'board_task_create', {
        channel: 'repos/app/work',
        text: 'Implement parser',
        owns: ['src/core/parser.ts'],
        contract: 'Export parse()',
      })
      expect(task1.isError).toBe(false)
      expect(task1.data.task.text).toContain('src/core/parser.ts')

      const taskOverlap = await rpcCall<{ error: { code: string } }>(server, 'board_task_create', {
        channel: 'repos/app/work',
        text: 'Conflicting parser work',
        owns: ['src/core/**'],
      })
      expect(taskOverlap.isError).toBe(true)
      expect(taskOverlap.data.error.code).toBe('conflict')

      // board_read with context=true + markdown=true
      const ctx = await rpcCall<{ target: string; text: string; trustHeader: string }>(server, 'board_read', {
        target: 'repos/app/dev',
        context: true,
        markdown: true,
        maxTokens: 1500,
      })
      expect(ctx.isError).toBe(false)
      expect(ctx.data.target).toBe('repos/app/dev')
      expect(ctx.data.text).toContain('Context Packet:')

      // board_search with maxTokens and hyphenated token
      await rpcCall(server, 'board_post', {
        channel: 'repos/app/dev',
        text: 'Resolved agent-toolkit-for-aws retry timeout',
      })
      const searched = await rpcCall<{ hits: unknown[] }>(server, 'board_search', {
        query: 'agent-toolkit-for-aws',
        maxTokens: 1000,
      })
      expect(searched.isError).toBe(false)
      expect(searched.data.hits.length).toBeGreaterThanOrEqual(1)

      // board_inbox with maxTokens
      const inbox = await rpcCall<{ actor: string }>(server, 'board_inbox', { maxTokens: 800 })
      expect(inbox.isError).toBe(false)
      expect(inbox.data.actor).toContain('claude')

      // board_artifact read with headTail=true
      const bigBody = Array.from({ length: 150 }, (_, i) => `line ${i + 1}`).join('\n')
      const pub = await rpcCall<{ artifact: { id: string } }>(server, 'board_artifact', {
        action: 'publish',
        channel: 'repos/app/dev',
        name: 'build.log',
        text: bigBody,
      })
      expect(pub.isError).toBe(false)
      const readArt = await rpcCall<{ numberedLines: string; omittedLines?: number }>(server, 'board_artifact', {
        action: 'read',
        artifact: pub.data.artifact.id,
        headTail: true,
      })
      expect(readArt.isError).toBe(false)
      expect(readArt.data.omittedLines).toBe(50)
      expect(readArt.data.numberedLines).toContain('line 1')
      expect(readArt.data.numberedLines).toContain('line 150')

      // board_insights efficiency
      const eff = await rpcCall<{ view: string; rows: unknown[] }>(server, 'board_insights', {
        view: 'efficiency',
        channel: 'repos/app/dev',
      })
      expect(eff.isError).toBe(false)
      expect(eff.data.view).toBe('efficiency')
    } finally {
      await server.shutdown()
      store.close()
    }
  })
})
