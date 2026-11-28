// Output formatting, ANSI styling, secret redaction, and error formatting (Swarmboard v2 launch design §3.2).
// Thin boundary: uses only `../client/errors.ts` and `../client/format.ts` (NEVER core normalizers!).
import { errorPayload, isBoardError } from '../client/errors.ts'
import {
  artifactReadText,
  compactAnnotation,
  compactAgentInbox,
  compactChannel,
  compactChannelTree,
  compactEvent,
  compactGroup,
  compactMessage,
  compactNotificationsPage,
  compactPin,
  compactPresence,
  compactTasksPage,
  compactThread,
  compactThreadsPage,
  excerptLine,
  formatChannelTreeLines,
  formatInboxDigest,
  formatInboxPeers,
  formatMessageLine,
  formatNotificationLine,
  formatPresenceLine,
  formatTaskLine,
  formatThreadLine,
  type CompactLatestReply,
} from '../client/format.ts'
import type { OpOutput } from '../client/ops.ts'
import {
  buildThreadHandoffMarkdownPayload,
  formatThreadHandoffMarkdown,
  type ThreadHandoff,
} from '../client/handoff.ts'
import { collectEnvSecrets, redactSecrets } from '../client/redact.ts'
import type { Env } from '../client/resolve.ts'
import type {
  AgentInboxView,
  AskListItem,
  BoardEventView,
  ChannelTreePage,
  ChannelView,
  FtsSearchHit,
  GroupView,
  MessageView,
  NotificationsPage,
  PinView,
  PresenceView,
  TasksPage,
  ThreadsPage,
  ThreadView,
} from '../core/public.ts'
import type { CliGlobalFlags, CliIo, DoctorReport, TokenRecordView } from './bridge.ts'

export type OutputMode = 'json' | 'compact' | 'tty'

export interface Formatter {
  readonly mode: OutputMode
  readonly color: boolean
  readonly secrets: readonly string[]
  json(value: unknown): void
  line(text: string): void
  warn(text: string): void
  style: {
    bold(s: string): string
    dim(s: string): string
    cyan(s: string): string
    green(s: string): string
    yellow(s: string): string
    red(s: string): string
    magenta(s: string): string
  }
}

export { collectEnvSecrets, redactSecrets }

export function resolveOutputMode(globals: CliGlobalFlags, stdoutIsTTY: boolean): OutputMode {
  if (globals.json) return 'json'
  if (globals.compact) return 'compact'
  return stdoutIsTTY ? 'tty' : 'compact'
}

export function createFormatter(globals: CliGlobalFlags, env: Env, io: CliIo): Formatter {
  const mode = resolveOutputMode(globals, io.stdoutIsTTY)
  const color = mode === 'tty' && !globals.noColor && !env['NO_COLOR']
  const secrets = collectEnvSecrets(env)
  const wrap = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s)

  return {
    mode,
    color,
    secrets,
    json(value: unknown): void {
      io.stdout(`${JSON.stringify(value, null, 2)}\n`)
    },
    line(text: string): void {
      io.stdout(`${text}\n`)
    },
    warn(text: string): void {
      io.stderr(`${redactSecrets(text, secrets)}\n`)
    },
    style: {
      bold: wrap('1'),
      dim: wrap('2'),
      cyan: wrap('36'),
      green: wrap('32'),
      yellow: wrap('33'),
      red: wrap('31'),
      magenta: wrap('35'),
    },
  }
}

export const EXIT_OK = 0
export const EXIT_ERROR = 1
export const EXIT_HOOK_WAKE = 2
export const EXIT_PORT_TAKEN = 78

export interface FormattedError {
  readonly exitCode: number
  readonly code: string
  readonly stderr: string
}

/** Checks whether an error represents a port-already-in-use failure (`EADDRINUSE` / `port_in_use`). */
export function isPortInUseError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const rec = err as { code?: unknown; cause?: unknown; details?: unknown }
  if (rec.code === 'EADDRINUSE' || rec.code === 'port_in_use') return true
  if (rec.details && typeof rec.details === 'object' && (rec.details as { errno?: unknown }).errno === 'EADDRINUSE') {
    return true
  }
  if (rec.cause !== undefined && rec.cause !== err) return isPortInUseError(rec.cause)
  return false
}

/**
 * Formats any thrown value into CLI stderr + exit code using ONLY thin `src/client/errors.ts` helpers.
 * Secrets are unconditionally redacted.
 */
export function formatCliError(err: unknown, mode: OutputMode, secrets: readonly string[] = []): FormattedError {
  const exitCode = isPortInUseError(err) ? EXIT_PORT_TAKEN : EXIT_ERROR

  if (isBoardError(err)) {
    const { payload } = errorPayload(err)
    const cleanError = {
      code: payload.error.code,
      message: redactSecrets(payload.error.message, secrets),
      ...(payload.error.hint !== undefined ? { hint: redactSecrets(payload.error.hint, secrets) } : {}),
      ...(payload.error.details !== undefined ? { details: redactUnknown(payload.error.details, secrets) } : {}),
    }
    if (mode === 'json') {
      return {
        exitCode,
        code: cleanError.code,
        stderr: `${JSON.stringify({ error: cleanError })}\n`,
      }
    }
    const lines = [`error [${cleanError.code}]: ${cleanError.message}`]
    if (cleanError.hint) lines.push(`hint: ${cleanError.hint}`)
    return { exitCode, code: cleanError.code, stderr: `${lines.join('\n')}\n` }
  }

  const rawCode = isPortInUseError(err)
    ? 'port_in_use'
    : typeof (err as { code?: unknown } | null)?.code === 'string'
      ? String((err as { code: string }).code)
      : 'internal'
  const rawMessage = err instanceof Error ? err.message : String(err)
  const message = redactSecrets(rawMessage || 'unexpected error', secrets)

  if (mode === 'json') {
    return {
      exitCode,
      code: rawCode,
      stderr: `${JSON.stringify({ error: { code: rawCode, message } })}\n`,
    }
  }
  return { exitCode, code: rawCode, stderr: `error [${rawCode}]: ${message}\n` }
}

function redactUnknown(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 16 || value === null || value === undefined) return value
  if (typeof value === 'string') return redactSecrets(value, secrets)
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => redactUnknown(v, secrets, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactUnknown(v, secrets, depth + 1)
  }
  return out
}

// ---- Rich TTY & Compact Renderers ----

export function renderMessage(fmt: Formatter, msg: MessageView, fullText = true): void {
  if (fmt.mode === 'json') {
    fmt.json(msg)
    return
  }
  if (fmt.mode === 'compact') {
    fmt.line(formatMessageLine(msg, fullText ? Infinity : 160))
    return
  }
  const s = fmt.style
  const who = msg.author?.handle ? `@${msg.author.handle}` : msg.by.actor
  const labels = Object.entries(msg.labels)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ')
  const header = `${s.cyan(`#${msg.id}`)} ${s.dim(`[${msg.channel}]`)} ${s.bold(who)} ${s.dim(msg.createdAt)}`
  fmt.line(labels ? `${header} ${s.yellow(labels)}` : header)
  if (msg.quote) {
    const qWho = msg.quote.handle ? `@${msg.quote.handle}` : msg.quote.by
    fmt.line(s.dim(`  > #${msg.quote.id} ${qWho}: ${msg.quote.excerpt}`))
  }
  fmt.line(msg.deleted ? s.dim('  (deleted)') : `  ${msg.text}`)
  if (msg.task) {
    const assignee = msg.task.for ? ` for=${msg.task.for}` : ''
    fmt.line(s.magenta(`  task:${msg.task.state}${assignee}`))
  }
}

export function renderThread(fmt: Formatter, thread: ThreadView): void {
  if (fmt.mode === 'json') {
    fmt.json(thread)
    return
  }
  if (fmt.mode === 'compact') {
    fmt.line(formatMessageLine(thread.message, Infinity))
    for (const r of thread.replies) {
      fmt.line(`  ${formatMessageLine(r, Infinity)}`)
    }
    fmt.line(`cursor=${thread.cursor}`)
    return
  }
  renderMessage(fmt, thread.message, true)
  for (const r of thread.replies) {
    const s = fmt.style
    const who = r.author?.handle ? `@${r.author.handle}` : r.by.actor
    fmt.line(`  ${s.cyan(`#${r.id}`)} ${s.bold(who)} ${s.dim(r.createdAt)}`)
    if (r.quote) {
      fmt.line(s.dim(`    > #${r.quote.id}: ${r.quote.excerpt}`))
    }
    fmt.line(`    ${r.deleted ? s.dim('(deleted)') : r.text}`)
  }
  fmt.line(fmt.style.dim(`cursor: ${thread.cursor}`))
}

export function renderThreadHandoff(fmt: Formatter, report: ThreadHandoff, markdown = false): void {
  if (fmt.mode === 'json') {
    fmt.json(markdown ? buildThreadHandoffMarkdownPayload(report, fmt.secrets) : report)
    return
  }
  if (markdown) {
    fmt.line(formatThreadHandoffMarkdown(report, fmt.secrets))
    return
  }
  const { rootId, channel, subject, task, items, latestReply, coverage } = report
  fmt.line(`#${rootId} [${channel}] ${subject || '(no text)'}`)
  if (task) {
    fmt.line(`Task: ${task.state} · owner ${task.owner}${task.for ? ` · assigned to ${task.for}` : ''}`)
    if (task.claim) fmt.line(`Claim: ${task.claim.actor} until ${task.claim.until}`)
    if (task.blocked) fmt.line(`Blocked: ${task.blocked.reason}`)
    if (task.reason) fmt.line(`Reason: ${task.reason}`)
    if (task.result) fmt.line(`Recorded result: ${task.result}`)
  }
  const source = (post: CompactLatestReply) =>
    `#${post.id} ${post.handle ? `@${post.handle}` : post.by} · ${post.excerpt || '(no text)'}`
  for (const item of items) fmt.line(`[${item.kind}] ${source(item)}`)
  if (!items.length) fmt.line('No handoff labels or markers in this window.')
  if (latestReply && !items.some(item => item.id === latestReply.id)) fmt.line(`Latest reply: ${source(latestReply)}`)
  const window = coverage.after ? `after ${coverage.after}` : 'latest'
  fmt.line(`Replies scanned: ${coverage.repliesScanned} (${window}${coverage.limitReached ? ', limit reached' : ''})`)
}

export function renderThreadsPage(fmt: Formatter, page: ThreadsPage): void {
  if (fmt.mode === 'json') {
    fmt.json(page)
    return
  }
  if (fmt.mode === 'compact') {
    if (page.threads.length === 0) {
      fmt.line(`(no threads) cursor=${page.cursor}`)
      return
    }
    for (const t of page.threads) fmt.line(formatThreadLine(t))
    fmt.line(`cursor=${page.cursor}${page.older ? ` older=${page.older}` : ''}`)
    return
  }
  const s = fmt.style
  if (page.threads.length === 0) {
    fmt.line(s.dim(`No threads found. (cursor: ${page.cursor})`))
    return
  }
  for (const t of page.threads) {
    const badge =
      t.pin?.scope === 'announcement'
        ? `${s.yellow('[ANN]')} `
        : t.pin?.scope === 'channel'
          ? `${s.magenta('[PIN]')} `
          : ''
    const who = t.message.author?.handle ? `@${t.message.author.handle}` : t.message.by.actor
    const rep = t.replies > 0 ? s.dim(` (${t.replies} replies)`) : ''
    fmt.line(`${badge}${s.cyan(`#${t.message.id}`)} ${s.dim(`[${t.message.channel}]`)} ${s.bold(who)}: ${excerptLine(t.message.text, 160)}${rep}`)
    if (t.last) {
      const lWho = t.last.author?.handle ? `@${t.last.author.handle}` : t.last.by.actor
      fmt.line(s.dim(`  └─ last #${t.last.id} ${lWho}: ${excerptLine(t.last.text, 100)}`))
    }
  }
  fmt.line(s.dim(`cursor: ${page.cursor}${page.older ? ` | older: ${page.older}` : ''}`))
}

export function renderTasksPage(fmt: Formatter, page: TasksPage): void {
  if (fmt.mode === 'json') {
    fmt.json(page)
    return
  }
  if (fmt.mode === 'compact') {
    if (page.tasks.length === 0) {
      fmt.line(`(no tasks) cursor=${page.cursor}`)
      return
    }
    for (const t of page.tasks) fmt.line(formatTaskLine(t))
    fmt.line(`cursor=${page.cursor}`)
    return
  }
  const s = fmt.style
  if (page.tasks.length === 0) {
    fmt.line(s.dim(`No tasks found. (cursor: ${page.cursor})`))
    return
  }
  for (const t of page.tasks) {
    const state = t.message.task?.state ?? 'ready'
    const colorState =
      state === 'completed'
        ? s.green(state)
        : state === 'failed' || state === 'blocked'
          ? s.red(state)
          : state === 'claimed'
            ? s.yellow(state)
            : s.cyan(state)
    const assignee = t.message.task?.for ? s.dim(` for=${t.message.task.for}`) : ''
    fmt.line(`[${colorState}] ${s.cyan(`#${t.message.id}`)} ${s.dim(`[${t.message.channel}]`)}${assignee}: ${excerptLine(t.message.text, 160)}`)
    if (t.replies > 0 && t.last) {
      const lWho = t.last.author?.handle ? `@${t.last.author.handle}` : t.last.by.actor
      fmt.line(s.dim(`  └─ ${t.replies}r; last ${lWho}: ${excerptLine(t.last.text, 100)}`))
    }
  }
  fmt.line(s.dim(`cursor: ${page.cursor}`))
}

export function renderInbox(fmt: Formatter, inbox: AgentInboxView): void {
  if (fmt.mode === 'json') {
    fmt.json(inbox)
    return
  }
  if (fmt.mode === 'compact') {
    fmt.line(formatInboxDigest(inbox))
    return
  }
  const s = fmt.style
  const who = inbox.profile ? `@${inbox.profile}` : inbox.actor
  fmt.line(
    `${s.bold(`Inbox ${who}`)}  ${s.yellow(`unread=${inbox.unreadNotifications}`)} ${inbox.urgentCount > 0 ? s.red(`urgent=${inbox.urgentCount}`) : s.dim('urgent=0')} ${s.green(`online=${inbox.onlinePeers}`)} ${s.dim(`cursor=${inbox.cursor}`)}`,
  )
  if (inbox.peers?.length) fmt.line(`Peers: ${formatInboxPeers(inbox.peers)}`)
  for (const ask of inbox.asks?.waiting ?? []) {
    fmt.line('Ask #' + ask.id + ' ' + ask.kind + (ask.stopped ? ' · stopped' : '') + ' in #' + ask.channel)
  }
  for (const nudge of inbox.nudges ?? []) fmt.line(nudge.text)
  if (inbox.notifications.length > 0) {
    fmt.line(s.bold('Notifications:'))
    for (const n of inbox.notifications) fmt.line(`  ${formatNotificationLine(n, 140)}`)
  }
  if (inbox.tasks.assigned.length > 0) {
    fmt.line(s.bold('Assigned tasks:'))
    for (const t of inbox.tasks.assigned) fmt.line(`  ${formatTaskLine(t, 140)}`)
  }
  if (inbox.tasks.ready.length > 0) {
    fmt.line(s.bold('Ready tasks:'))
    for (const t of inbox.tasks.ready) fmt.line(`  ${formatTaskLine(t, 140)}`)
  }
  if (inbox.unreadDms.length > 0) {
    fmt.line(s.bold('Unread DMs:'))
    for (const d of inbox.unreadDms) {
      fmt.line(`  ${s.cyan(d.channel)} (@${d.peer}, ${d.unread} unread): ${excerptLine(d.lastExcerpt, 100)}`)
    }
  }
  if (inbox.unreadChannels.length > 0) {
    fmt.line(s.bold('Unread channels:'))
    for (const c of inbox.unreadChannels) {
      fmt.line(`  #${c.channel} ${s.dim(`[${c.kind}]`)} (${c.unread} unread)`)
    }
  }
  if (
    inbox.notifications.length === 0 &&
    inbox.tasks.assigned.length === 0 &&
    inbox.tasks.ready.length === 0 &&
    !inbox.asks?.waiting.length &&
    inbox.unreadDms.length === 0 &&
    inbox.unreadChannels.length === 0
  ) {
    fmt.line(s.dim('All caught up.'))
  }
}

export function renderArtifactRead(fmt: Formatter, detail: OpOutput<'artifact'>, from?: number, to?: number): void {
  const text = artifactReadText(detail, from, to)
  if (fmt.mode === 'json') {
    fmt.json({ ...detail, ...(from === undefined ? {} : { numberedLines: text }) })
    return
  }
  const { artifact, version, annotations } = detail
  fmt.line(artifact.id + ' v' + version.version + ' ' + artifact.name + ' #' + artifact.channel)
  if (version.version !== artifact.headVersion) fmt.line('Latest version is v' + artifact.headVersion)
  if (text) fmt.line(text)
  if (detail.content?.truncated) fmt.line('Content was truncated at the read limit.')
  for (const annotation of annotations) fmt.line(JSON.stringify(compactAnnotation(annotation)))
}

export function renderAskList(fmt: Formatter, asks: readonly AskListItem[]): void {
  if (!asks.length) fmt.line('No asks in this view.')
  for (const ask of asks) {
    fmt.line('#' + ask.id + ' ' + ask.kind + ' ' + ask.state + ' #' + ask.channel + ' · ' + excerptLine(ask.text, 120))
    for (const question of ask.questions) {
      fmt.line('  ' + question.key + ': ' + question.prompt)
      for (const option of question.options ?? []) {
        fmt.line('    ' + option.label + (option.recommended ? ' (recommended)' : '') + (option.why ? ' · ' + option.why : ''))
      }
    }
  }
}

export function renderNotificationsPage(fmt: Formatter, page: NotificationsPage): void {
  if (fmt.mode === 'json') {
    fmt.json(page)
    return
  }
  if (page.notifications.length === 0) {
    fmt.line(`(no notifications) unread=${page.unread} urgent=${page.urgent} cursor=${page.cursor}`)
    return
  }
  for (const n of page.notifications) {
    fmt.line(formatNotificationLine(n, 160))
  }
  fmt.line(`unread=${page.unread} urgent=${page.urgent} cursor=${page.cursor}`)
}

export function renderChannelsList(fmt: Formatter, channels: readonly ChannelView[], next: string | null): void {
  if (fmt.mode === 'json') {
    fmt.json({ channels, next })
    return
  }
  if (channels.length === 0) {
    fmt.line('(no channels)')
    return
  }
  for (const ch of channels) {
    const kind = ch.kind ? ` [${ch.kind}]` : ''
    const priv = ch.private ? ' [private]' : ''
    const arch = ch.archived ? ' [archived]' : ''
    const msgs = ch.messages !== undefined ? ` msgs=${ch.messages}` : ''
    const unread = ch.unreadCount ? ` unread=${ch.unreadCount}` : ''
    const topic = ch.topic ? ` — ${excerptLine(ch.topic, 80)}` : ''
    fmt.line(`#${ch.path}${kind}${priv}${arch}${msgs}${unread}${topic}`)
  }
  if (next) fmt.line(`next=${next}`)
}

export function renderChannelTree(fmt: Formatter, page: ChannelTreePage): void {
  if (fmt.mode === 'json') {
    fmt.json(page)
    return
  }
  const lines = formatChannelTreeLines(page.tree)
  if (lines.length === 0) {
    fmt.line(`(no channels) cursor=${page.cursor}`)
    return
  }
  for (const line of lines) fmt.line(line)
  fmt.line(`cursor=${page.cursor}`)
}

export function renderPins(fmt: Formatter, pins: readonly PinView[]): void {
  if (fmt.mode === 'json') {
    fmt.json({ pins })
    return
  }
  if (pins.length === 0) {
    fmt.line('(no pins)')
    return
  }
  for (const p of pins) {
    const note = p.note ? ` note="${excerptLine(p.note, 80)}"` : ''
    const text = p.message ? ` — ${excerptLine(p.message.text, 100)}` : ''
    fmt.line(`[${p.scope}] #${p.messageId} [${p.channel}] by=${p.pinnedBy}${note}${text}`)
  }
}

export function renderGroup(fmt: Formatter, g: GroupView): void {
  if (fmt.mode === 'json') {
    fmt.json(g)
    return
  }
  const members = g.members.map((m) => (m.role === 'lead' ? `${m.memberId}(lead)` : m.memberId)).join(', ')
  const ch = g.channel ? ` channel=#${g.channel}` : ''
  const desc = g.description ? ` — ${excerptLine(g.description, 100)}` : ''
  fmt.line(`@${g.handle} [${g.kind}] "${g.name}"${ch} (${g.members.length} members: ${members || 'none'})${desc}`)
}

export function renderGroups(fmt: Formatter, groups: readonly GroupView[]): void {
  if (fmt.mode === 'json') {
    fmt.json({ groups })
    return
  }
  if (groups.length === 0) {
    fmt.line('(no groups)')
    return
  }
  for (const g of groups) renderGroup(fmt, g)
}

export function renderPresence(fmt: Formatter, rows: readonly PresenceView[]): void {
  if (fmt.mode === 'json') {
    fmt.json({ presence: rows })
    return
  }
  if (rows.length === 0) {
    fmt.line('(no agents online)')
    return
  }
  for (const p of rows) fmt.line(formatPresenceLine(p))
}

export function renderSearchHits(fmt: Formatter, hits: readonly FtsSearchHit[]): void {
  if (fmt.mode === 'json') {
    fmt.json({ hits })
    return
  }
  if (hits.length === 0) {
    fmt.line('(no matches)')
    return
  }
  for (const h of hits) {
    const ch = h.channel ? `[${h.channel}] ` : ''
    const title = h.title ? `${excerptLine(h.title, 60)} — ` : ''
    const snippet = excerptLine(h.snippet, 160)
    fmt.line(`#${h.id} ${ch}[${h.kind}] ${title}${snippet}`)
  }
}

export function renderEventLine(ev: BoardEventView): string {
  if (ev.message) {
    return `ev#${ev.cursor} [${ev.type}] ${formatMessageLine(ev.message, 140)}`
  }
  return `ev#${ev.cursor} [${ev.type}] ${ev.createdAt}`
}

export function renderTokenRecords(fmt: Formatter, records: readonly TokenRecordView[]): void {
  if (fmt.mode === 'json') {
    fmt.json({ tokens: records })
    return
  }
  if (records.length === 0) {
    fmt.line('(no tokens)')
    return
  }
  for (const r of records) {
    const status = r.revokedAt ? 'revoked' : r.expiresAt && Date.parse(r.expiresAt) <= Date.now() ? 'expired' : 'active'
    const profile = r.profile ? ` profile=${r.profile}` : ' (principal)'
    const exp = r.expiresAt ? ` exp=${r.expiresAt}` : ' exp=never'
    const note = r.note ? ` note="${excerptLine(r.note, 60)}"` : ''
    fmt.line(`${r.id} [${status}] ${r.principalId}${profile} scope=${r.listenerScope} cap=[${r.cap.join(',')}]${exp}${note}`)
  }
}

export function renderDoctor(fmt: Formatter, report: DoctorReport): void {
  if (fmt.mode === 'json') {
    fmt.json(report)
    return
  }
  const s = fmt.style
  const status = report.ok ? s.green('OK') : s.red('ISSUES FOUND')
  fmt.line(`swarmboard doctor: ${status} (v${report.version})`)
  const targetStr =
    report.target.kind === 'file'
      ? `file:${report.target.db}`
      : report.target.kind === 'url'
        ? `url:${report.target.url}`
        : 'memory::memory:'
  fmt.line(`target: ${targetStr} (${report.source})`)
  fmt.line(`mode: policy=${report.modePolicy} authEnforce=${report.authEnforce} fallbacks=${report.fallbacks}`)
  if (report.selection) fmt.line('Transport ' + report.selection.mode + ' · ' + report.selection.reason)
  fmt.line(
    `identity: profile=${report.identity.profile ?? '(none)'} token=${report.identity.token}${report.identity.tokenSource ? ` (${report.identity.tokenSource})` : ''}`,
  )
  fmt.line(
    `board: exists=${report.board.exists} schema=${report.board.schemaVersion ?? 'n/a'}/${report.board.expectedSchemaVersion} writable=${report.board.writable ?? 'n/a'} boardId=${report.board.boardId ?? 'n/a'}`,
  )
  if (report.layout) {
    fmt.line(
      `layout: fs=${report.layout.fsKind} manifest=${report.layout.manifest} wal=${report.layout.walExists} shm=${report.layout.shmExists} wakeup=${report.layout.wakeupExists} jsonl=${report.layout.jsonlExists} strays=${report.layout.strays.length}`,
    )
    for (const r of report.layout.refusals) {
      fmt.line(s.red(`  refusal: ${r.reason} (${r.path})`))
    }
    for (const w of report.layout.warnings) {
      fmt.line(s.yellow(`  warning: ${w}`))
    }
  }
  fmt.line(
    `daemon: running=${report.daemon.running}${report.daemon.pid ? ` pid=${report.daemon.pid}` : ''}${report.daemon.tcpUrl ? ` tcp=${report.daemon.tcpUrl}` : ''}${report.daemon.socketPath ? ` sock=${report.daemon.socketPath}` : ''}`,
  )
  for (const p of report.ports) {
    fmt.line(`port ${p.host}:${p.port}: ${p.inUse ? 'in-use' : 'available'}${p.note ? ` (${p.note})` : ''}`)
  }
  for (const w of report.warnings) {
    fmt.line(s.yellow(`warning: ${w}`))
  }
  fmt.line(`trust: ${report.trustDisclosure}`)
}

// Re-export compact JSON projections so callers/tests have single-point access.
export {
  compactAgentInbox,
  compactChannel,
  compactChannelTree,
  compactEvent,
  compactGroup,
  compactMessage,
  compactNotificationsPage,
  compactPin,
  compactPresence,
  compactTasksPage,
  compactThread,
  compactThreadsPage,
}
