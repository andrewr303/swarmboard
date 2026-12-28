import { execFileSync } from 'node:child_process'
import { basename } from 'node:path'
import { artifactReference, publishArtifactFile, readArtifactFile, reviewArtifact } from '../../client/collab-files.ts'
import { headTailPreview } from '../../client/context-budget.ts'
import { clientError } from '../../client/errors.ts'
import type { OpInput } from '../../client/ops.ts'
import type { AnnotationInput, AnswerInput, ArtifactKind, AskKind, AskView, QuestionInput, Verdict } from '../../core/public.ts'
import { getBoolFlag, getStringFlag, getStringListFlag, parseCommandArgs, parseDurationSeconds, parseIntFlag, parseKeyValuePair, splitCsvValues } from '../args.ts'
import { EXIT_OK, renderArtifactRead, renderAskList, renderMessage, type Formatter } from '../output.ts'
import type { CommandEnv } from './social.ts'

const string = { kind: 'string' } as const
const repeat = { kind: 'string[]' } as const
const bool = { kind: 'boolean' } as const
const publishFlags = { channel: string, artifact: string, title: string, kind: string, note: string, rendition: string, expect: string }

function usage(message: string): never {
  throw clientError('invalid_request', message)
}

function readJson(ctx: CommandEnv, path: string): unknown {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(readArtifactFile(path, ctx.cwd ?? process.cwd()).data)
  try {
    return JSON.parse(text) as unknown
  } catch {
    return usage('Expected valid JSON in ' + basename(path))
  }
}

function readList<T>(ctx: CommandEnv, path: string | undefined): T[] {
  if (!path) return []
  const value = readJson(ctx, path)
  if (!Array.isArray(value)) return usage('Expected a JSON array in ' + basename(path))
  return value as T[]
}

function publishInput(flags: ReturnType<typeof parseCommandArgs>['flags']): Omit<OpInput<'publishArtifact'>, 'attachment' | 'rendition'> {
  const channel = getStringFlag(flags, 'channel')
  const artifact = getStringFlag(flags, 'artifact')
  if (!channel && !artifact) return usage('Pass --channel for a new artifact or --artifact to revise one')
  return {
    channel, artifact, title: getStringFlag(flags, 'title'),
    kind: getStringFlag(flags, 'kind') as ArtifactKind | undefined,
    note: getStringFlag(flags, 'note'),
    expectedVersion: parseIntFlag(getStringFlag(flags, 'expect'), 'expect', { min: 1 }),
  }
}

function renderPublished(fmt: Formatter, result: Awaited<ReturnType<typeof publishArtifactFile>>): void {
  if (fmt.mode === 'json') fmt.json(result)
  else fmt.line(result.artifact.id + ' v' + result.version.version + ' ' + result.artifact.name + ' #' + result.artifact.channel)
}

export async function cmdArtifact(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const [action, ...rest] = args
  const cwd = ctx.cwd ?? process.cwd()
  const signal = ctx.io.signal
  if (action === 'publish') {
    const { positionals, flags } = parseCommandArgs(rest, publishFlags)
    if (positionals.length !== 1) return usage('Pass one file to artifact publish')
    const input = publishInput(flags)
    const image = getStringFlag(flags, 'rendition')
    const result = await publishArtifactFile(ctx.client, readArtifactFile(positionals[0]!, cwd), input,
      image ? readArtifactFile(image, cwd) : undefined, { signal })
    renderPublished(ctx.fmt, result)
  } else if (action === 'list') {
    const { positionals, flags } = parseCommandArgs(rest, { channel: string, thread: string, by: string, kind: string, limit: string })
    if (positionals.length) return usage('Use --channel or --thread to filter artifacts')
    const result = await ctx.client.collab.artifacts({
      channel: getStringFlag(flags, 'channel'), thread: getStringFlag(flags, 'thread'), by: getStringFlag(flags, 'by'),
      kind: getStringFlag(flags, 'kind') as ArtifactKind | undefined,
      limit: parseIntFlag(getStringFlag(flags, 'limit'), 'limit', { min: 1, max: 200 }),
    }, { signal })
    if (ctx.fmt.mode === 'json') ctx.fmt.json(result)
    else for (const artifact of result.artifacts) {
      ctx.fmt.line(artifact.id + ' v' + artifact.headVersion + ' ' + artifact.kind + ' ' + artifact.name + ' #' + artifact.channel)
    }
  } else if (action === 'read' || action === 'open') {
    const { positionals, flags } = parseCommandArgs(rest, { version: string, lines: string, annotations: bool, port: string, 'head-tail': bool })
    if (positionals.length !== 1) return usage('Pass one artifact ID')
    const ref = artifactReference(positionals[0]!)
    const version = parseIntFlag(getStringFlag(flags, 'version'), 'version', { min: 1 }) ?? ref.version
    if (action === 'open') {
      const artifact = await ctx.client.collab.artifact(ref.artifact, { version, annotations: false }, { signal })
      const target = ctx.client.resolution?.target
      const port = parseIntFlag(getStringFlag(flags, 'port'), 'port', { min: 1, max: 65_535 })
      let host = port ? 'http://127.0.0.1:' + port : ctx.client.selection.uiOrigin ?? 'http://127.0.0.1:4180'
      if (target?.kind === 'url') host = new URL(target.url).origin
      const url = host + '/#/a/' + artifact.artifact.id + '/v/' + artifact.version.version
      if (ctx.fmt.mode === 'json') ctx.fmt.json({ url })
      else ctx.fmt.line(url)
    } else {
      const [from, to] = lineRange(getStringFlag(flags, 'lines'))
      const useHeadTail = getBoolFlag(flags, 'head-tail') === true && from === undefined && to === undefined
      const detail = await ctx.client.collab.artifact(ref.artifact, {
        version, content: true, annotations: getBoolFlag(flags, 'annotations'),
      }, { signal })
      if (useHeadTail && detail.content) {
        const preview = headTailPreview(detail.content.text)
        const trimmed = preview.truncated
          ? { ...detail, content: { ...detail.content, text: preview.text, truncated: true } }
          : detail
        renderArtifactRead(ctx.fmt, trimmed, from, to)
      } else {
        renderArtifactRead(ctx.fmt, detail, from, to)
      }
    }
  } else {
    return usage('Use artifact publish, read, list, or open')
  }
  return EXIT_OK
}

function lineRange(value?: string): [number?, number?] {
  if (!value) return []
  const match = /^([1-9]\d{0,7})(?:-([1-9]\d{0,7}))?$/.exec(value)
  if (!match) return usage('Expected a positive line or range such as 12-16')
  const first = Number(match[1])
  const last = Number(match[2] ?? match[1])
  if (last < first) return usage('Range end must be at or after its start')
  return [first, last]
}

function gitPatch(cwd: string, reference: string): string {
  const limit = 2 * 1024 * 1024
  const git = (args: string[], diff = false): string => {
    try {
      return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: limit + 1, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      const failure = err as { code?: string; status?: number; stdout?: string }
      if (failure.code === 'ENOBUFS') throw clientError('invalid_request', 'A guided review patch may be up to 2 MiB')
      if (diff && failure.status === 1 && typeof failure.stdout === 'string') return failure.stdout
      return usage('Could not read a Git diff for the requested review base')
    }
  }
  const base = git(['rev-parse', '--verify', '--end-of-options', reference + '^{commit}']).trim()
  const mergeBase = git(['merge-base', base, 'HEAD']).trim()
  const options = ['--no-color', '--no-ext-diff', '--no-textconv']
  let patch = git(['diff', ...options, mergeBase, '--'])
  for (const untracked of git(['ls-files', '-z', '--others', '--exclude-standard']).split('\0').filter(Boolean)) {
    patch += git(['diff', ...options, '--no-index', '--', '/dev/null', untracked], true)
    if (Buffer.byteLength(patch) > limit) throw clientError('invalid_request', 'A guided review patch may be up to 2 MiB')
  }
  return patch
}

export async function cmdReview(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const [action, ...rest] = args
  const { positionals, flags } = parseCommandArgs(rest, { ...publishFlags, guide: string, base: string, patch: string })
  const guide = getStringFlag(flags, 'guide')
  const base = getStringFlag(flags, 'base')
  const patchFile = getStringFlag(flags, 'patch')
  if (action !== 'publish' || positionals.length || !guide || Boolean(base) === Boolean(patchFile)) {
    return usage('Use review publish --guide GUIDE.json with exactly one of --base REF or --patch FILE')
  }
  const cwd = ctx.cwd ?? process.cwd()
  const input = publishInput(flags)
  const patch = base ? gitPatch(cwd, base) : new TextDecoder().decode(readArtifactFile(patchFile!, cwd).data)
  const file = reviewArtifact(basename(guide).replace(/(?:\.review)?\.json$/i, '') + '.review.json', readJson(ctx, guide), patch)
  renderPublished(ctx.fmt, await publishArtifactFile(ctx.client, file, { ...input, kind: 'review' }, undefined, { signal: ctx.io.signal }))
  return EXIT_OK
}

function questionFlags(args: readonly string[]): { rest: string[]; questions: QuestionInput[] } {
  const rest: string[] = []
  const cards: { prompt: string; options: { label: string; detail?: string }[]; recommend?: string; why?: string }[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--') {
      rest.push(...args.slice(i))
      break
    }
    const flag = /^(--question|--option|--recommend|--why)(?:=(.*))?$/s.exec(arg)
    if (!flag) {
      rest.push(arg)
      continue
    }
    const value = flag[2] ?? args[++i]
    if (!value || value === '--') return usage(flag[1] + ' requires a value')
    if (flag[1] === '--question') {
      cards.push({ prompt: value, options: [] })
      continue
    }
    const card = cards.at(-1)
    if (!card) return usage(flag[1] + ' must follow --question')
    if (flag[1] === '--option') {
      const separator = value.indexOf('::')
      card.options.push(separator < 0 ? { label: value } : { label: value.slice(0, separator), detail: value.slice(separator + 2) })
    } else if (flag[1] === '--recommend') {
      card.recommend = value
    } else {
      card.why = value
    }
  }
  const questions = cards.map((card) => {
    if (card.recommend && !card.options.some((option) => option.label === card.recommend)) {
      return usage('--recommend must match an option on its question')
    }
    return {
      prompt: card.prompt,
      ...(card.options.length ? { options: card.options.map((option) => option.label === card.recommend
        ? { ...option, recommended: true, why: card.why } : option) } : {}),
    }
  })
  return { rest, questions }
}

function responseHint(ask: AskView): string {
  if (ask.kind === 'fyi') return 'no reply requested'
  if (ask.state !== 'open') return ask.state
  if (ask.stale) return 'stale'
  if (ask.kind === 'review' || ask.kind === 'approval') return 'respond with --verdict'
  return ask.questions.length ? 'answer a question card' : `respond ${ask.id} <text>`
}

export async function cmdAsk(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const { rest, questions } = questionFlags(args)
  const { positionals, flags } = parseCommandArgs(rest, {
    re: string, to: repeat, kind: string, artifact: repeat, 'questions-file': string, stopped: string,
    holds: repeat, decision: bool, quorum: string, 'fallback-after': string, 'fallback-option': string,
    'fallback-note': string, supersedes: repeat, 'id': string,
  })
  const re = getStringFlag(flags, 're')
  const channel = re ? undefined : positionals[0]
  let text = positionals.slice(re ? 0 : 1).join(' ')
  if (text === '-') text = await ctx.io.readStdin()
  if (!text.trim() || (!re && !channel)) return usage('Pass a channel or --re and the ask text')
  const cards = [...questions, ...readList<QuestionInput>(ctx, getStringFlag(flags, 'questions-file'))]
  const after = parseDurationSeconds(getStringFlag(flags, 'fallback-after'), 'fallback-after')
  const holds = splitCsvValues(getStringListFlag(flags, 'holds'))
  const supersedes = splitCsvValues(getStringListFlag(flags, 'supersedes'))
  const result = await ctx.client.collab.ask({
    channel, re, text, to: splitCsvValues(getStringListFlag(flags, 'to')),
    kind: getStringFlag(flags, 'kind') as AskKind | undefined,
    questions: cards,
    artifacts: getStringListFlag(flags, 'artifact').map(artifactReference),
    stopped: getStringFlag(flags, 'stopped'), holds, supersedes,
    decision: getBoolFlag(flags, 'decision'),
    quorum: parseIntFlag(getStringFlag(flags, 'quorum'), 'quorum', { min: 1, max: 16 }),
    ...(after === undefined ? {} : { fallback: { after, option: getStringFlag(flags, 'fallback-option'), note: getStringFlag(flags, 'fallback-note') } }),
  }, { signal: ctx.io.signal, idempotencyKey: getStringFlag(flags, 'id') })
  if (ctx.fmt.mode === 'json') ctx.fmt.json(result)
  else {
    renderMessage(ctx.fmt, result.message)
    const ask = result.message.ask
    if (ask) ctx.fmt.line(`Ask #${ask.id} · ${ask.kind} · ${responseHint(ask)}`)
    if (ask?.state === 'open' && ask.kind !== 'fyi') {
      ctx.fmt.line(`If blocked, wait once for replies: swarmboard wait --inbox --re ${ask.id} --timeout 20s`)
    }
    for (const peer of result.recipients) ctx.fmt.line('@' + peer.handle.replace(/^@/, '') + ' ' + peer.status)
  }
  return EXIT_OK
}

export async function cmdAsks(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const { positionals, flags } = parseCommandArgs(args, { box: string, state: string, channel: string, limit: string })
  if (positionals.length) return usage('Use --box, --state, or --channel to filter asks')
  const result = await ctx.client.collab.asks({
    box: getStringFlag(flags, 'box') as OpInput<'asks'>['box'],
    state: getStringFlag(flags, 'state') as OpInput<'asks'>['state'],
    channel: getStringFlag(flags, 'channel'),
    limit: parseIntFlag(getStringFlag(flags, 'limit'), 'limit', { min: 1, max: 200 }),
  }, { signal: ctx.io.signal })
  if (ctx.fmt.mode === 'json') ctx.fmt.json(result)
  else renderAskList(ctx.fmt, result.asks)
  return EXIT_OK
}

export async function cmdRespond(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const { positionals, flags } = parseCommandArgs(args, {
    answer: repeat, other: repeat, note: repeat, skip: repeat, text: repeat,
    annotate: repeat, 'annotations-file': string, artifact: repeat, verdict: string,
    resolve: repeat, draft: bool, decline: bool, withdraw: bool, id: string,
  })
  const [ask, ...words] = positionals
  if (!ask) return usage('Pass the ID of the ask or message you are responding to')
  const answers = new Map<string, AnswerInput>()
  for (const name of ['answer', 'other', 'note', 'text'] as const) {
    for (const raw of getStringListFlag(flags, name)) {
      const [question, value] = parseKeyValuePair(raw, name)
      const change = name === 'answer' ? { selected: splitCsvValues([value]) } : { [name]: value }
      answers.set(question, { ...answers.get(question), question, ...change })
    }
  }
  for (const question of getStringListFlag(flags, 'skip')) answers.set(question, { question, skipped: true })
  const annotations = readList<AnnotationInput>(ctx, getStringFlag(flags, 'annotations-file'))
  for (const raw of getStringListFlag(flags, 'annotate')) {
    const [location, body] = parseKeyValuePair(raw, 'annotate')
    const [artifact, lines] = location.split(':')
    if (!artifact || !lines) return usage('Use --annotate ARTIFACT[@vN]:LINE[-END]=COMMENT')
    const [start, end] = lineRange(lines)
    annotations.push({ ...artifactReference(artifact), anchor: { type: 'lines', start: start!, end }, body })
  }
  const text = words.length === 1 && words[0] === '-' ? await ctx.io.readStdin() : words.join(' ') || undefined
  const result = await ctx.client.collab.respond(ask, {
    text, answers: [...answers.values()], annotations, artifacts: getStringListFlag(flags, 'artifact').map(artifactReference),
    verdict: getStringFlag(flags, 'verdict') as Verdict | undefined,
    resolve: [...getStringListFlag(flags, 'resolve')], draft: getBoolFlag(flags, 'draft'),
    decline: getBoolFlag(flags, 'decline'), withdraw: getBoolFlag(flags, 'withdraw'),
  }, { signal: ctx.io.signal, idempotencyKey: getStringFlag(flags, 'id') })
  if (ctx.fmt.mode === 'json') ctx.fmt.json(result)
  else {
    if (result.message) renderMessage(ctx.fmt, result.message)
    else if (result.ask) ctx.fmt.line('#' + result.ask.id + ' ' + result.ask.state)
    else if (result.resolved !== undefined) ctx.fmt.line('Resolved ' + result.resolved + ' annotations')
    else ctx.fmt.line(result.draft ? 'Draft saved privately' : 'Draft cleared')
    if (result.counted && result.ask) {
      ctx.fmt.line(`Ask #${result.ask.id} · ${result.ask.state} · ${result.ask.responders}/${result.ask.quorum} responses`)
    }
    if (result.warning) ctx.fmt.warn(result.warning)
  }
  return EXIT_OK
}

export async function cmdDrafts(ctx: CommandEnv, args: readonly string[]): Promise<number> {
  const { positionals, flags } = parseCommandArgs(args, { thread: string })
  if (positionals.length) return usage('Use --thread to filter drafts')
  const result = await ctx.client.collab.drafts({ thread: getStringFlag(flags, 'thread') }, { signal: ctx.io.signal })
  if (ctx.fmt.mode === 'json') ctx.fmt.json(result)
  else for (const draft of result.drafts) {
    ctx.fmt.line('#' + draft.re + ' #' + draft.channel + ' ' + draft.counts.picks + ' picks, ' + draft.counts.annotations + ' annotations')
  }
  return EXIT_OK
}
