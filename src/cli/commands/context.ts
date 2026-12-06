// Dynamic token-budgeted context assembly CLI command: `swarmboard context <channel|thread>`.
// Boundary: thin CLI layer — imports only `../../client/**`, `../args.ts`, `../output.ts`, `./social.ts`.
import {
  assembleContextPacket,
  DEFAULT_RESPONSE_TOKEN_BUDGET,
  formatContextPacketText,
} from '../../client/context-budget.ts'
import { clientError } from '../../client/errors.ts'
import { getStringFlag, parseCommandArgs, parseIntFlag } from '../args.ts'
import { EXIT_OK } from '../output.ts'
import type { CommandEnv } from './social.ts'

export async function cmdContext(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    run: { kind: 'string' },
    'max-tokens': { kind: 'string', aliases: ['budget'] },
    kind: { kind: 'string' },
  })
  const target = parsed.positionals[0]
  if (!target) {
    throw clientError(
      'invalid_request',
      'usage: swarmboard context <channel|thread> [--run <id>] [--max-tokens N] [--kind auto|channel|thread]',
    )
  }
  const kindRaw = getStringFlag(parsed.flags, 'kind') ?? 'auto'
  if (kindRaw !== 'auto' && kindRaw !== 'channel' && kindRaw !== 'thread') {
    throw clientError('invalid_request', '--kind must be auto, channel, or thread')
  }
  const maxTokens = parseIntFlag(getStringFlag(parsed.flags, 'max-tokens'), 'max-tokens', {
    min: 100,
    max: 64_000,
  })
  const run = getStringFlag(parsed.flags, 'run')

  const packet = await assembleContextPacket(
    ctx.client,
    {
      target,
      kind: kindRaw,
      ...(run !== undefined ? { run } : {}),
      maxTokens: maxTokens ?? DEFAULT_RESPONSE_TOKEN_BUDGET,
    },
    ctx.io.signal ? { signal: ctx.io.signal } : undefined,
  )

  if (ctx.fmt.mode === 'json') {
    ctx.fmt.json(packet)
    return EXIT_OK
  }
  ctx.fmt.line(formatContextPacketText(packet))
  return EXIT_OK
}
