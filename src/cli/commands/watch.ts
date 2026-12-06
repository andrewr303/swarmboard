// Auto-wake background watcher CLI command: `swarmboard watch`.
// Boundary: thin CLI layer — imports only `../../client/**`, `../args.ts`, `../output.ts`, `./social.ts`.
import { clientError } from '../../client/errors.ts'
import { resolveHookStateDir } from '../../client/hooks.ts'
import {
  isWatchReason,
  runWatchCycle,
  WATCH_REASONS,
  type WatchConfig,
  type WatchReason,
} from '../../client/watch.ts'
import {
  getBoolFlag,
  getStringFlag,
  getStringListFlag,
  parseCommandArgs,
  parseDurationSeconds,
  parseIntFlag,
  splitCsvValues,
} from '../args.ts'
import { EXIT_OK } from '../output.ts'
import type { CommandEnv } from './social.ts'

export async function cmdWatch(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    on: { kind: 'string[]' },
    channel: { kind: 'string' },
    delay: { kind: 'string' },
    'max-per-hour': { kind: 'string' },
    run: { kind: 'string' },
    resume: { kind: 'string' },
    'state-dir': { kind: 'string' },
    once: { kind: 'boolean' },
    'dry-run': { kind: 'boolean' },
    wait: { kind: 'string' },
  })

  if (parsed.positionals.length > 0) {
    throw clientError(
      'invalid_request',
      `unexpected positional argument "${parsed.positionals[0]}" (usage: swarmboard watch [--on dm,mention,ask,answer,reply] [--channel <ch>] [--delay 20s] [--max-per-hour 6] [--run <cmd>] [--resume <cmd>] [--state-dir <dir>] [--once] [--dry-run] [--wait 25s])`,
    )
  }

  const rawOn = splitCsvValues(getStringListFlag(parsed.flags, 'on'))
  let on: WatchReason[] | undefined
  if (rawOn.length > 0) {
    on = []
    for (const token of rawOn) {
      if (!isWatchReason(token)) {
        throw clientError(
          'invalid_request',
          `--on reason "${token}" is unsupported (expected ${WATCH_REASONS.join(', ')})`,
        )
      }
      if (!on.includes(token)) on.push(token)
    }
  }

  const channel = getStringFlag(parsed.flags, 'channel')
  const delayS = parseDurationSeconds(getStringFlag(parsed.flags, 'delay'), 'delay')
  const maxPerHour = parseIntFlag(getStringFlag(parsed.flags, 'max-per-hour'), 'max-per-hour', {
    min: 0,
    max: 1000,
  })
  const runCommand = getStringFlag(parsed.flags, 'run')
  const resumeCommand = getStringFlag(parsed.flags, 'resume')
  const stateDir = resolveHookStateDir(ctx.env, getStringFlag(parsed.flags, 'state-dir'))
  const once = getBoolFlag(parsed.flags, 'once') === true
  const dryRun = getBoolFlag(parsed.flags, 'dry-run') === true
  const waitS = parseDurationSeconds(getStringFlag(parsed.flags, 'wait'), 'wait')

  const config: WatchConfig = {
    ...(on !== undefined ? { on } : {}),
    ...(channel !== undefined ? { channel } : {}),
    ...(delayS !== undefined ? { delayS } : {}),
    ...(maxPerHour !== undefined ? { maxPerHour } : {}),
    ...(runCommand !== undefined ? { runCommand } : {}),
    ...(resumeCommand !== undefined ? { resumeCommand } : {}),
    stateDir,
    once,
    dryRun,
    ...(waitS !== undefined ? { waitS } : {}),
  }

  const summary = await runWatchCycle(ctx.client, config, {
    ...(ctx.io.signal !== undefined ? { signal: ctx.io.signal } : {}),
    ...(ctx.fmt.mode !== 'json' ? { log: line => ctx.fmt.line(line) } : {}),
  })

  if (ctx.fmt.mode === 'json') {
    ctx.fmt.json(summary)
  } else if (summary.triggers.length === 0) {
    ctx.fmt.line(
      `[watch] quiet profile=@${summary.profile} cycles=${summary.cycles} cursor=${summary.cursor || '0'}`,
    )
  }
  return EXIT_OK
}
