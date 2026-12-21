// Parallel teamwork CLI commands: `swarmboard team <ownership|check-ownership|template>` and `cmdTemplate`.
// Boundary: thin CLI layer — imports only Node stdlib, `../../client/**`, `../args.ts`, `../output.ts`, `./social.ts`.
import * as path from 'node:path'
import { ClientError, clientError } from '../../client/errors.ts'
import {
  checkOwnershipConflicts,
  listChannelOwnership,
  normalizeOwnershipPath,
} from '../../client/teamwork.ts'
import {
  isTemplateKind,
  renderMessageTemplate,
  TEMPLATE_KINDS,
  type TemplateKind,
} from '../../client/templates.ts'
import {
  getBoolFlag,
  getStringFlag,
  getStringListFlag,
  parseCommandArgs,
  parseIntFlag,
  parseLabelRecord,
} from '../args.ts'
import { EXIT_OK, renderMessage } from '../output.ts'
import { readTextInputFile } from '../text-input.ts'
import type { CommandEnv } from './social.ts'

/**
 * Splits comma-separated values while keeping commas inside `(...)`, `[...]`, or `{...}` intact
 * so glob alternatives like `src/{a,b}.ts` and signatures like `fn(a, b)` stay whole.
 */
function splitCsvPreservingGroups(values: readonly string[]): string[] {
  const out: string[] = []
  for (const raw of values) {
    let depth = 0
    let start = 0
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]!
      if (ch === '(' || ch === '[' || ch === '{') depth += 1
      else if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) depth -= 1
      else if (ch === ',' && depth === 0) {
        const piece = raw.slice(start, i).trim()
        if (piece !== '') out.push(piece)
        start = i + 1
      }
    }
    const tail = raw.slice(start).trim()
    if (tail !== '') out.push(tail)
  }
  return out
}

function normalizeVerdict(raw: string): string {
  switch (raw.trim().toLowerCase()) {
    case 'confirmed':
      return 'Confirmed'
    case 'falsified':
      return 'Falsified'
    case 'inconclusive':
      return 'Inconclusive'
    default:
      return raw.trim()
  }
}

function normalizeConfidence(raw: string): string {
  switch (raw.trim().toLowerCase()) {
    case 'high':
      return 'High'
    case 'medium':
      return 'Medium'
    case 'low':
      return 'Low'
    default:
      return raw.trim()
  }
}

function normalizeShutdownStatus(raw: string): string {
  switch (raw.trim().toLowerCase()) {
    case 'completed':
      return 'completed'
    case 'in-progress':
    case 'in_progress':
      return 'in-progress'
    case 'blocked':
      return 'blocked'
    default:
      return raw.trim()
  }
}

export async function cmdTeam(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const sub = args[0]
  if (!sub || sub.startsWith('-')) {
    throw clientError(
      'invalid_request',
      'usage: swarmboard team <ownership|check-ownership|template> [options]',
    )
  }
  const subArgs = args.slice(1)

  switch (sub) {
    case 'ownership':
      return cmdTeamOwnership(ctx, subArgs)
    case 'check-ownership':
      return cmdTeamCheckOwnership(ctx, subArgs)
    case 'template':
      return cmdTemplate(ctx, subArgs)
    default:
      throw clientError(
        'invalid_request',
        `unknown team subcommand "${sub}" (expected ownership, check-ownership, or template)`,
      )
  }
}

async function cmdTeamOwnership(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    run: { kind: 'string' },
    all: { kind: 'boolean', aliases: ['include-closed'] },
  })
  const channel = parsed.positionals[0]
  if (!channel) {
    throw clientError('invalid_request', 'usage: swarmboard team ownership <channel> [--run <id>] [--all]')
  }
  const run = getStringFlag(parsed.flags, 'run')
  const includeClosed = getBoolFlag(parsed.flags, 'all') === true
  const callOpts = ctx.io.signal ? { signal: ctx.io.signal } : undefined

  const report = await listChannelOwnership(
    ctx.client,
    channel,
    {
      ...(run !== undefined ? { run } : {}),
      ...(includeClosed ? { includeClosed: true } : {}),
    },
    callOpts,
  )

  if (ctx.fmt.mode === 'json') {
    ctx.fmt.json(report)
    return EXIT_OK
  }

  const runSuffix = report.run ? ` (run=${report.run})` : ''
  ctx.fmt.line(
    `Ownership for #${report.channel}${runSuffix}: ${report.entries.length} task(s), ${report.conflicts.length} conflict(s)`,
  )
  if (report.entries.length === 0) {
    ctx.fmt.line('  (no ownership declarations found)')
  } else {
    for (const entry of report.entries) {
      const who = entry.owner ?? 'unassigned'
      const ownsList = entry.owns.length > 0 ? entry.owns.join(', ') : '(none)'
      const subjectSuffix = entry.subject ? ` — ${entry.subject}` : ''
      ctx.fmt.line(`  #${entry.taskId} [${entry.state}] owner=${who} owns=[${ownsList}]${subjectSuffix}`)
      if (entry.contract) {
        ctx.fmt.line(`    contract: ${entry.contract.replace(/\s+/g, ' ')}`)
      }
    }
  }
  if (report.conflicts.length > 0) {
    ctx.fmt.line(`Conflicts (${report.conflicts.length}):`)
    for (const c of report.conflicts) {
      ctx.fmt.line(
        `  CONFLICT: #${c.taskIdA} (${c.ownerA ?? 'unassigned'}) "${c.patternA}" overlaps #${c.taskIdB} (${c.ownerB ?? 'unassigned'}) "${c.patternB}"`,
      )
    }
    ctx.fmt.line(`Shared files: ${report.sharedFiles.join(', ')}`)
  }
  return EXIT_OK
}

async function cmdTeamCheckOwnership(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    owns: { kind: 'string[]' },
    run: { kind: 'string' },
    exclude: { kind: 'string', aliases: ['exclude-task'] },
    owner: { kind: 'string' },
  })
  const channel = parsed.positionals[0]
  const rawOwns = splitCsvPreservingGroups(getStringListFlag(parsed.flags, 'owns'))
  if (!channel || rawOwns.length === 0) {
    throw clientError(
      'invalid_request',
      'usage: swarmboard team check-ownership <channel> --owns <a,b> [--run <id>] [--exclude <taskId>]',
    )
  }

  const normalizedOwns = rawOwns.map((p) => normalizeOwnershipPath(p))
  const run = getStringFlag(parsed.flags, 'run')
  const excludeTaskId = getStringFlag(parsed.flags, 'exclude')
  const owner = getStringFlag(parsed.flags, 'owner')
  const callOpts = ctx.io.signal ? { signal: ctx.io.signal } : undefined

  const conflicts = await checkOwnershipConflicts(
    ctx.client,
    {
      channel,
      owns: normalizedOwns,
      ...(run !== undefined ? { run } : {}),
      ...(excludeTaskId !== undefined ? { excludeTaskId } : {}),
      ...(owner !== undefined ? { owner } : {}),
    },
    callOpts,
  )

  if (conflicts.length === 0) {
    if (ctx.fmt.mode === 'json') {
      ctx.fmt.json({
        ok: true,
        channel,
        ...(run !== undefined ? { run } : {}),
        owns: normalizedOwns,
        conflicts: [],
      })
    } else {
      const runSuffix = run ? ` (run=${run})` : ''
      ctx.fmt.line(`OK: no ownership conflicts in #${channel}${runSuffix} for [${normalizedOwns.join(', ')}]`)
    }
    return EXIT_OK
  }

  const conflictLines = conflicts.map(
    (c) => `  - "${c.patternA}" overlaps #${c.taskIdB} (${c.ownerB ?? 'unassigned'}) "${c.patternB}"`,
  )
  const message = `${conflicts.length} ownership conflict(s) in #${channel}:\n${conflictLines.join('\n')}`
  throw new ClientError(409, 'conflict', message, {
    details: {
      channel,
      ...(run !== undefined ? { run } : {}),
      owns: normalizedOwns,
      conflicts,
    },
    hint: 'Split overlapping file patterns across workers or pass --exclude <taskId> when updating an existing task.',
  })
}

async function loadTemplateDataJson(ctx: CommandEnv, dataPath: string): Promise<Record<string, unknown>> {
  let raw: string
  if (dataPath === '-') {
    raw = await ctx.io.readStdin()
  } else {
    const resolved = path.isAbsolute(dataPath) ? dataPath : path.resolve(ctx.cwd ?? process.cwd(), dataPath)
    try {
      raw = readTextInputFile(resolved)
    } catch (err) {
      throw clientError('invalid_request', `cannot read --data file "${dataPath}"`, { cause: err })
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw clientError('invalid_request', '--data must contain valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw clientError('invalid_request', '--data JSON must be an object')
  }
  return { ...(parsed as Record<string, unknown>) }
}

export async function cmdTemplate(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const parsed = parseCommandArgs(args, {
    task: { kind: 'string' },
    subject: { kind: 'string' },
    owns: { kind: 'string[]' },
    req: { kind: 'string[]', aliases: ['requirement', 'requirements'] },
    import: { kind: 'string[]', aliases: ['imports'] },
    contract: { kind: 'string' },
    interface: { kind: 'string', aliases: ['interface-name'] },
    file: { kind: 'string[]', aliases: ['files-modified', 'modified'] },
    export: { kind: 'string[]', aliases: ['exports'] },
    blocker: { kind: 'string' },
    impact: { kind: 'string' },
    option: { kind: 'string[]', aliases: ['options'] },
    change: { kind: 'string[]', aliases: ['changes'] },
    note: { kind: 'string[]', aliases: ['notes', 'integration-note'] },
    verify: { kind: 'string', aliases: ['verification'] },
    target: { kind: 'string' },
    dimension: { kind: 'string' },
    critical: { kind: 'string' },
    high: { kind: 'string' },
    medium: { kind: 'string' },
    low: { kind: 'string' },
    top: { kind: 'string', aliases: ['top-finding'] },
    hypothesis: { kind: 'string' },
    verdict: { kind: 'string' },
    confidence: { kind: 'string' },
    evidence: { kind: 'string[]' },
    recommendation: { kind: 'string' },
    status: { kind: 'string' },
    pending: { kind: 'string', aliases: ['pending-work'] },
    to: { kind: 'string' },
    data: { kind: 'string' },
    post: { kind: 'string' },
    reply: { kind: 'string', aliases: ['re'] },
    label: { kind: 'string[]', short: 'l' },
  })

  const rawKind = parsed.positionals[0]
  if (!isTemplateKind(rawKind)) {
    throw clientError(
      'invalid_request',
      `usage: swarmboard team template <${TEMPLATE_KINDS.join('|')}> [flags] [--data <file|->] [--post <ch> | --reply <id>]`,
    )
  }
  const kind: TemplateKind = rawKind

  const postChannel = getStringFlag(parsed.flags, 'post')
  const replyId = getStringFlag(parsed.flags, 'reply')
  if (postChannel !== undefined && replyId !== undefined) {
    throw clientError('conflicting_options', 'pass either --post <channel> or --reply <id>, not both')
  }

  const dataPath = getStringFlag(parsed.flags, 'data')
  const payload: Record<string, unknown> = dataPath !== undefined ? await loadTemplateDataJson(ctx, dataPath) : {}

  const setIfDefined = (key: string, val: unknown): void => {
    if (val !== undefined) payload[key] = val
  }

  setIfDefined('taskId', getStringFlag(parsed.flags, 'task'))
  setIfDefined('subject', getStringFlag(parsed.flags, 'subject'))
  setIfDefined('contract', getStringFlag(parsed.flags, 'contract'))
  setIfDefined('interfaceName', getStringFlag(parsed.flags, 'interface'))
  setIfDefined('blocker', getStringFlag(parsed.flags, 'blocker'))
  setIfDefined('impact', getStringFlag(parsed.flags, 'impact'))
  setIfDefined('verification', getStringFlag(parsed.flags, 'verify'))
  setIfDefined('target', getStringFlag(parsed.flags, 'target'))
  setIfDefined('dimension', getStringFlag(parsed.flags, 'dimension'))
  setIfDefined('topFinding', getStringFlag(parsed.flags, 'top'))
  setIfDefined('hypothesis', getStringFlag(parsed.flags, 'hypothesis'))
  setIfDefined('recommendation', getStringFlag(parsed.flags, 'recommendation'))
  setIfDefined('pendingWork', getStringFlag(parsed.flags, 'pending'))
  setIfDefined('to', getStringFlag(parsed.flags, 'to'))

  const verdict = getStringFlag(parsed.flags, 'verdict')
  if (verdict !== undefined) payload['verdict'] = normalizeVerdict(verdict)
  const confidence = getStringFlag(parsed.flags, 'confidence')
  if (confidence !== undefined) payload['confidence'] = normalizeConfidence(confidence)
  const status = getStringFlag(parsed.flags, 'status')
  if (status !== undefined) payload['status'] = normalizeShutdownStatus(status)

  const critical = parseIntFlag(getStringFlag(parsed.flags, 'critical'), 'critical', { min: 0 })
  const high = parseIntFlag(getStringFlag(parsed.flags, 'high'), 'high', { min: 0 })
  const medium = parseIntFlag(getStringFlag(parsed.flags, 'medium'), 'medium', { min: 0 })
  const low = parseIntFlag(getStringFlag(parsed.flags, 'low'), 'low', { min: 0 })
  setIfDefined('critical', critical)
  setIfDefined('high', high)
  setIfDefined('medium', medium)
  setIfDefined('low', low)

  const owns = splitCsvPreservingGroups(getStringListFlag(parsed.flags, 'owns'))
  if (owns.length > 0) payload['owns'] = owns

  const reqs = getStringListFlag(parsed.flags, 'req')
  if (reqs.length > 0) payload['requirements'] = [...reqs]

  const importsList = getStringListFlag(parsed.flags, 'import')
  if (importsList.length > 0) payload['imports'] = [...importsList]

  const exportsList = splitCsvPreservingGroups(getStringListFlag(parsed.flags, 'export'))
  if (exportsList.length > 0) payload['exports'] = exportsList

  const optionsList = getStringListFlag(parsed.flags, 'option')
  if (optionsList.length > 0) payload['options'] = [...optionsList]

  const changesList = getStringListFlag(parsed.flags, 'change')
  if (changesList.length > 0) payload['changes'] = [...changesList]

  const evidenceList = getStringListFlag(parsed.flags, 'evidence')
  if (evidenceList.length > 0) payload['evidence'] = [...evidenceList]

  const noteList = getStringListFlag(parsed.flags, 'note')
  if (noteList.length > 0) {
    if (kind === 'completion') {
      payload['integrationNotes'] = [...noteList]
    } else {
      payload['notes'] = noteList.join('\n')
    }
  }

  const rawFileList = getStringListFlag(parsed.flags, 'file')
  if (kind === 'shutdown') {
    const modified = splitCsvPreservingGroups(rawFileList)
    if (modified.length > 0) {
      payload['filesModified'] = modified
    } else if (dataPath === undefined && payload['filesModified'] === undefined) {
      payload['filesModified'] = []
    }
  } else if (rawFileList.length > 0) {
    if (rawFileList.length > 1) {
      throw clientError('invalid_request', `${kind} template accepts a single --file value`)
    }
    payload['file'] = rawFileList[0]!
  }

  const text = renderMessageTemplate(kind, payload)
  const labels = parseLabelRecord(getStringListFlag(parsed.flags, 'label'))
  const callOpts = ctx.io.signal ? { signal: ctx.io.signal } : undefined

  if (postChannel !== undefined) {
    const msg = await ctx.client.post(
      postChannel,
      {
        text,
        ...(labels ? { labels } : {}),
      },
      callOpts,
    )
    if (ctx.fmt.mode === 'json') {
      ctx.fmt.json({ kind, text, message: msg })
    } else {
      renderMessage(ctx.fmt, msg, false)
    }
    return EXIT_OK
  }

  if (replyId !== undefined) {
    const msg = await ctx.client.reply(
      replyId,
      {
        text,
        ...(labels ? { labels } : {}),
      },
      callOpts,
    )
    if (ctx.fmt.mode === 'json') {
      ctx.fmt.json({ kind, text, message: msg })
    } else {
      renderMessage(ctx.fmt, msg, false)
    }
    return EXIT_OK
  }

  if (ctx.fmt.mode === 'json') {
    ctx.fmt.json({ kind, text })
  } else {
    ctx.fmt.line(text)
  }
  return EXIT_OK
}
