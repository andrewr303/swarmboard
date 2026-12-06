// Structured messaging pattern templates (7 teamwork coordination patterns).
// Boundary: thin client module — zero runtime imports from core, host, or zod.
import { clientError } from './errors.ts'
import { formatOwnershipSection, normalizeOwnershipPath } from './teamwork.ts'

export const TEMPLATE_KINDS = [
  'assignment',
  'integration',
  'blocker',
  'completion',
  'review',
  'investigation',
  'shutdown',
] as const

export type TemplateKind = (typeof TEMPLATE_KINDS)[number]

export function isTemplateKind(value: string | undefined): value is TemplateKind {
  return value !== undefined && (TEMPLATE_KINDS as readonly string[]).includes(value)
}

export interface AssignmentTemplateInput {
  readonly taskId: string
  readonly subject: string
  readonly owns: readonly string[]
  readonly requirements?: readonly string[]
  readonly imports?: readonly string[]
  readonly exports?: readonly string[]
  readonly contract?: string
  readonly to?: string
}

export interface IntegrationTemplateInput {
  readonly interfaceName: string
  readonly file: string
  readonly exports: readonly string[]
  readonly notes?: string
  readonly to?: string
}

export interface BlockerTemplateInput {
  readonly taskId: string
  readonly subject: string
  readonly blocker: string
  readonly impact: string
  readonly options: readonly string[]
  readonly to?: string
}

export interface CompletionTemplateInput {
  readonly taskId: string
  readonly subject: string
  readonly changes: readonly string[]
  readonly integrationNotes?: readonly string[]
  readonly verification?: string
  readonly to?: string
}

export interface ReviewTemplateInput {
  readonly target: string
  readonly dimension: string
  readonly critical: number
  readonly high: number
  readonly medium: number
  readonly low: number
  readonly topFinding: string
  readonly taskId?: string
  readonly to?: string
}

export type InvestigationVerdict = 'Confirmed' | 'Falsified' | 'Inconclusive'
export type InvestigationConfidence = 'High' | 'Medium' | 'Low'

export interface InvestigationTemplateInput {
  readonly hypothesis: string
  readonly verdict: InvestigationVerdict
  readonly confidence: InvestigationConfidence
  readonly evidence: readonly string[]
  readonly recommendation?: string
  readonly taskId?: string
  readonly to?: string
}

export type ShutdownStatus = 'completed' | 'in-progress' | 'blocked'

export interface ShutdownTemplateInput {
  readonly taskId?: string
  readonly status: ShutdownStatus
  readonly filesModified: readonly string[]
  readonly pendingWork?: string
}

export interface TemplateInputMap {
  readonly assignment: AssignmentTemplateInput
  readonly integration: IntegrationTemplateInput
  readonly blocker: BlockerTemplateInput
  readonly completion: CompletionTemplateInput
  readonly review: ReviewTemplateInput
  readonly investigation: InvestigationTemplateInput
  readonly shutdown: ShutdownTemplateInput
}

export interface ParsedMessageTemplate {
  readonly kind: TemplateKind
  readonly fields: Readonly<Record<string, unknown>>
}

const VERDICTS: readonly InvestigationVerdict[] = ['Confirmed', 'Falsified', 'Inconclusive']
const CONFIDENCES: readonly InvestigationConfidence[] = ['High', 'Medium', 'Low']
const SHUTDOWN_STATUSES: readonly ShutdownStatus[] = ['completed', 'in-progress', 'blocked']

function requireRecord(data: unknown): Record<string, unknown> {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw clientError('invalid_request', 'template data must be a plain object')
  }
  return data as Record<string, unknown>
}

function requireString(kind: TemplateKind, rec: Record<string, unknown>, field: string): string {
  const val = rec[field]
  if (typeof val !== 'string' || val.trim() === '') {
    throw clientError('invalid_request', `${kind} template requires a non-empty string "${field}"`)
  }
  return val.trim()
}

function optionalString(kind: TemplateKind, rec: Record<string, unknown>, field: string): string | undefined {
  const val = rec[field]
  if (val === undefined || val === null) return undefined
  if (typeof val !== 'string') {
    throw clientError('invalid_request', `${kind} template field "${field}" must be a string`)
  }
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function requireStringList(
  kind: TemplateKind,
  rec: Record<string, unknown>,
  field: string,
  opts: { allowEmpty?: boolean } = {},
): string[] {
  const val = rec[field]
  if (!Array.isArray(val)) {
    throw clientError('invalid_request', `${kind} template requires "${field}" to be an array of strings`)
  }
  const out: string[] = []
  for (const item of val) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw clientError('invalid_request', `${kind} template field "${field}" must contain only non-empty strings`)
    }
    out.push(item.trim())
  }
  if (!opts.allowEmpty && out.length === 0) {
    throw clientError('invalid_request', `${kind} template requires a non-empty "${field}" array`)
  }
  return out
}

function optionalStringList(kind: TemplateKind, rec: Record<string, unknown>, field: string): string[] | undefined {
  const val = rec[field]
  if (val === undefined || val === null) return undefined
  if (!Array.isArray(val)) {
    throw clientError('invalid_request', `${kind} template field "${field}" must be an array of strings`)
  }
  const out: string[] = []
  for (const item of val) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw clientError('invalid_request', `${kind} template field "${field}" must contain only non-empty strings`)
    }
    out.push(item.trim())
  }
  return out.length > 0 ? out : undefined
}

function requireNonNegInt(kind: TemplateKind, rec: Record<string, unknown>, field: string): number {
  const val = rec[field]
  if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
    throw clientError('invalid_request', `${kind} template requires "${field}" to be a non-negative integer`)
  }
  return val
}

function requireEnum<T extends string>(
  kind: TemplateKind,
  rec: Record<string, unknown>,
  field: string,
  allowed: readonly T[],
): T {
  const val = rec[field]
  if (typeof val !== 'string' || !(allowed as readonly string[]).includes(val)) {
    throw clientError('invalid_request', `${kind} template requires "${field}" to be one of ${allowed.join(', ')}`)
  }
  return val as T
}

function optionalRecipient(kind: TemplateKind, rec: Record<string, unknown>): string | undefined {
  const raw = optionalString(kind, rec, 'to')
  if (raw === undefined) return undefined
  const clean = raw.replace(/^@/, '')
  if (!clean || /\s/.test(clean)) {
    throw clientError('invalid_request', `${kind} template field "to" must be a valid handle without whitespace`)
  }
  return clean
}

function cleanTaskId(raw: string): string {
  const clean = raw.trim().replace(/^#/, '')
  if (!clean || /\s/.test(clean)) {
    throw clientError('invalid_request', `invalid taskId "${raw}"`)
  }
  return clean
}

function singleLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim()
}

function requireSingleLine(kind: TemplateKind, rec: Record<string, unknown>, field: string): string {
  const cleaned = singleLine(requireString(kind, rec, field))
  if (cleaned === '') {
    throw clientError('invalid_request', `${kind} template requires a non-empty string "${field}"`)
  }
  return cleaned
}

function optionalSingleLine(kind: TemplateKind, rec: Record<string, unknown>, field: string): string | undefined {
  const raw = optionalString(kind, rec, field)
  if (raw === undefined) return undefined
  const cleaned = singleLine(raw)
  return cleaned.length > 0 ? cleaned : undefined
}

function formatBulletSection(title: string, items: readonly string[]): string {
  return [`${title}:`, ...items.map((item) => `- ${singleLine(item)}`)].join('\n')
}

function formatNumberedSection(title: string, items: readonly string[]): string {
  return [`${title}:`, ...items.map((item, idx) => `${idx + 1}. ${singleLine(item)}`)].join('\n')
}

function formatMultilineSection(title: string, text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/^[-*]\s+/, ''))
    .filter((line) => line.length > 0)
  return [`${title}:`, ...lines.map((line) => `- ${line}`)].join('\n')
}

function prefixRecipient(to: string | undefined, body: string): string {
  return to ? `@${to}\n${body}` : body
}

/**
 * Renders one of the 7 teamwork messaging pattern templates into clean Markdown.
 * Validates all required fields and rejects invalid input with `clientError('invalid_request', ...)`.
 */
export function renderMessageTemplate<K extends TemplateKind>(kind: K, data: TemplateInputMap[K]): string
export function renderMessageTemplate(kind: TemplateKind, data: Record<string, unknown>): string
export function renderMessageTemplate(kind: TemplateKind, data: unknown): string {
  if (!isTemplateKind(kind)) {
    throw clientError(
      'invalid_request',
      `unknown template kind "${String(kind)}" (expected ${TEMPLATE_KINDS.join(', ')})`,
    )
  }
  const rec = requireRecord(data)

  switch (kind) {
    case 'assignment': {
      const taskId = cleanTaskId(requireString(kind, rec, 'taskId'))
      const subject = requireSingleLine(kind, rec, 'subject')
      const rawOwns = requireStringList(kind, rec, 'owns')
      const owns = rawOwns.map((p) => normalizeOwnershipPath(p))
      const requirements = optionalStringList(kind, rec, 'requirements')
      const imports = optionalStringList(kind, rec, 'imports')
      const exportsList = optionalStringList(kind, rec, 'exports')
      const contract = optionalString(kind, rec, 'contract')
      const to = optionalRecipient(kind, rec)

      const blocks: string[] = [
        `Task Assignment — #${taskId}: ${subject}`,
        formatOwnershipSection(owns),
      ]
      if (requirements) blocks.push(formatBulletSection('Requirements', requirements))
      if (imports) blocks.push(formatBulletSection('Imports', imports))
      if (exportsList) blocks.push(formatBulletSection('Exports', exportsList))
      if (contract) blocks.push(formatMultilineSection('Interface contract', contract))
      return prefixRecipient(to, blocks.join('\n\n'))
    }

    case 'integration': {
      const interfaceName = requireSingleLine(kind, rec, 'interfaceName')
      const file = normalizeOwnershipPath(requireString(kind, rec, 'file'))
      const exportsList = requireStringList(kind, rec, 'exports')
      const notes = optionalString(kind, rec, 'notes')
      const to = optionalRecipient(kind, rec)

      const blocks: string[] = [
        `[STATUS] Integration Ready — ${interfaceName} (\`${file}\`)`,
        `Interface: ${interfaceName}\nFile: ${file}`,
        formatBulletSection('Exports', exportsList),
      ]
      if (notes) blocks.push(formatMultilineSection('Notes', notes))
      return prefixRecipient(to, blocks.join('\n\n'))
    }

    case 'blocker': {
      const taskId = cleanTaskId(requireString(kind, rec, 'taskId'))
      const subject = requireSingleLine(kind, rec, 'subject')
      const blocker = requireSingleLine(kind, rec, 'blocker')
      const impact = requireSingleLine(kind, rec, 'impact')
      const options = requireStringList(kind, rec, 'options')
      const to = optionalRecipient(kind, rec)

      const blocks: string[] = [
        `[STATUS] Blocker Escalation — #${taskId}: ${subject}`,
        `Blocker: ${blocker}\nImpact: ${impact}`,
        formatNumberedSection('Options', options),
      ]
      return prefixRecipient(to, blocks.join('\n\n'))
    }

    case 'completion': {
      const taskId = cleanTaskId(requireString(kind, rec, 'taskId'))
      const subject = requireSingleLine(kind, rec, 'subject')
      const changes = requireStringList(kind, rec, 'changes')
      const integrationNotes = optionalStringList(kind, rec, 'integrationNotes')
      const verification = optionalSingleLine(kind, rec, 'verification')
      const to = optionalRecipient(kind, rec)

      const blocks: string[] = [
        `[RESULT] Task Complete — #${taskId}: ${subject}`,
        formatBulletSection('Changes', changes),
      ]
      if (integrationNotes) blocks.push(formatBulletSection('Integration notes', integrationNotes))
      if (verification) blocks.push(`Verification: ${verification}`)
      return prefixRecipient(to, blocks.join('\n\n'))
    }

    case 'review': {
      const target = requireSingleLine(kind, rec, 'target')
      const dimension = requireSingleLine(kind, rec, 'dimension')
      const critical = requireNonNegInt(kind, rec, 'critical')
      const high = requireNonNegInt(kind, rec, 'high')
      const medium = requireNonNegInt(kind, rec, 'medium')
      const low = requireNonNegInt(kind, rec, 'low')
      const topFinding = requireSingleLine(kind, rec, 'topFinding')
      const rawTaskId = optionalString(kind, rec, 'taskId')
      const taskId = rawTaskId ? cleanTaskId(rawTaskId) : undefined
      const to = optionalRecipient(kind, rec)

      const taskTag = taskId ? ` [#${taskId}]` : ''
      const blocks: string[] = [
        `[RESULT] Review Findings — ${target} (${dimension})${taskTag}`,
        [
          `Target: ${target}`,
          `Dimension: ${dimension}`,
          `Severity: critical=${critical} high=${high} medium=${medium} low=${low}`,
          `Top finding: ${topFinding}`,
        ].join('\n'),
      ]
      return prefixRecipient(to, blocks.join('\n\n'))
    }

    case 'investigation': {
      const hypothesis = requireSingleLine(kind, rec, 'hypothesis')
      const verdict = requireEnum(kind, rec, 'verdict', VERDICTS)
      const confidence = requireEnum(kind, rec, 'confidence', CONFIDENCES)
      const evidence = requireStringList(kind, rec, 'evidence')
      const recommendation = optionalSingleLine(kind, rec, 'recommendation')
      const rawTaskId = optionalString(kind, rec, 'taskId')
      const taskId = rawTaskId ? cleanTaskId(rawTaskId) : undefined
      const to = optionalRecipient(kind, rec)

      const taskTag = taskId ? ` [#${taskId}]` : ''
      const blocks: string[] = [
        `[RESULT] Investigation Verdict — ${verdict} (Confidence: ${confidence})${taskTag}`,
        [`Hypothesis: ${hypothesis}`, `Verdict: ${verdict}`, `Confidence: ${confidence}`].join('\n'),
        formatBulletSection('Evidence', evidence),
      ]
      if (recommendation) blocks.push(`Recommendation: ${recommendation}`)
      return prefixRecipient(to, blocks.join('\n\n'))
    }

    case 'shutdown': {
      const rawTaskId = optionalString(kind, rec, 'taskId')
      const taskId = rawTaskId ? cleanTaskId(rawTaskId) : undefined
      const status = requireEnum(kind, rec, 'status', SHUTDOWN_STATUSES)
      const filesModified = requireStringList(kind, rec, 'filesModified', { allowEmpty: true }).map((p) =>
        normalizeOwnershipPath(p),
      )
      const pendingWork = optionalSingleLine(kind, rec, 'pendingWork')

      const taskTag = taskId ? ` [#${taskId}]` : ''
      const filesBlock =
        filesModified.length > 0
          ? formatBulletSection('Files modified', filesModified)
          : 'Files modified:\n- (none)'
      const blocks: string[] = [
        `[STATUS] Shutdown Report — ${status}${taskTag}`,
        `Status: ${status}`,
        filesBlock,
      ]
      if (pendingWork) blocks.push(`Pending work: ${pendingWork}`)
      return blocks.join('\n\n')
    }
  }
}

// ---- Structured template parser ----

interface ParsedSections {
  readonly kv: Map<string, string>
  readonly lists: Map<string, string[]>
}

const SECTION_KV_RE = /^([A-Za-z][A-Za-z0-9 ]{0,40}):(.*)$/
const LIST_ITEM_RE = /^\s*(?:[-*•]|\d+\.)\s+(.+?)\s*$/

function parseBodySections(lines: readonly string[]): ParsedSections {
  const kv = new Map<string, string>()
  const lists = new Map<string, string[]>()
  let activeListKey: string | null = null

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (trimmed === '') {
      activeListKey = null
      continue
    }

    const itemMatch = LIST_ITEM_RE.exec(rawLine)
    if (itemMatch && activeListKey !== null) {
      const existing = lists.get(activeListKey) ?? []
      existing.push(itemMatch[1]!.trim())
      lists.set(activeListKey, existing)
      continue
    }

    const kvMatch = SECTION_KV_RE.exec(trimmed)
    if (kvMatch) {
      const key = kvMatch[1]!.trim().toLowerCase()
      const value = kvMatch[2]!.trim()
      if (value.length > 0) {
        kv.set(key, value)
        activeListKey = null
      } else {
        activeListKey = key
        if (!lists.has(key)) lists.set(key, [])
      }
      continue
    }

    activeListKey = null
  }

  return { kv, lists }
}

const RECIPIENT_LINE_RE = /^@([A-Za-z0-9_./-]+)$/
const ASSIGNMENT_HEAD_RE = /^Task Assignment\s+[—-]\s+#([^\s:]+):\s*(.+)$/
const INTEGRATION_HEAD_RE = /^(?:\[STATUS\]\s+)?Integration Ready\s+[—-]\s+(.+?)\s+\(`([^`]+)`\)$/
const BLOCKER_HEAD_RE = /^(?:\[STATUS\]\s+)?Blocker Escalation\s+[—-]\s+#([^\s:]+):\s*(.+)$/
const COMPLETION_HEAD_RE = /^(?:\[RESULT\]\s+)?Task Complete\s+[—-]\s+#([^\s:]+):\s*(.+)$/
const REVIEW_HEAD_RE = /^(?:\[RESULT\]\s+)?Review Findings\s+[—-]\s+(.+?)\s+\((.+)\)(?:\s+\[#([^\]]+)\])?$/
const INVESTIGATION_HEAD_RE =
  /^(?:\[RESULT\]\s+)?Investigation Verdict\s+[—-]\s+(Confirmed|Falsified|Inconclusive)\s+\(Confidence:\s*(High|Medium|Low)\)(?:\s+\[#([^\]]+)\])?$/
const SHUTDOWN_HEAD_RE =
  /^(?:\[STATUS\]\s+)?Shutdown Report\s+[—-]\s+(completed|in-progress|blocked)(?:\s+\[#([^\]]+)\])?$/
const SEVERITY_LINE_RE = /^critical=(\d+)\s+high=(\d+)\s+medium=(\d+)\s+low=(\d+)$/i

/**
 * Recognizes messages rendered by `renderMessageTemplate` and extracts structured fields.
 * Returns `null` when `text` does not match any known teamwork template format.
 */
export function parseMessageTemplate(text: string): ParsedMessageTemplate | null {
  if (typeof text !== 'string' || text.trim() === '') return null

  const rawLines = text.split(/\r?\n/)
  let idx = 0
  while (idx < rawLines.length && rawLines[idx]!.trim() === '') idx += 1
  if (idx >= rawLines.length) return null

  let to: string | undefined
  const recipientMatch = RECIPIENT_LINE_RE.exec(rawLines[idx]!.trim())
  if (recipientMatch) {
    to = recipientMatch[1]!
    idx += 1
    while (idx < rawLines.length && rawLines[idx]!.trim() === '') idx += 1
  }
  if (idx >= rawLines.length) return null

  const header = rawLines[idx]!.trim()
  const bodyLines = rawLines.slice(idx + 1)
  const { kv, lists } = parseBodySections(bodyLines)
  const withTo = to !== undefined ? { to } : {}

  const assignMatch = ASSIGNMENT_HEAD_RE.exec(header)
  if (assignMatch) {
    const owns = lists.get('owned files') ?? []
    const requirements = lists.get('requirements')
    const imports = lists.get('imports')
    const exportsList = lists.get('exports')
    const contractLines = lists.get('interface contract')
    const contract =
      contractLines && contractLines.length > 0 ? contractLines.join('\n') : kv.get('interface contract')
    return {
      kind: 'assignment',
      fields: {
        ...withTo,
        taskId: assignMatch[1]!,
        subject: assignMatch[2]!.trim(),
        owns,
        ...(requirements && requirements.length > 0 ? { requirements } : {}),
        ...(imports && imports.length > 0 ? { imports } : {}),
        ...(exportsList && exportsList.length > 0 ? { exports: exportsList } : {}),
        ...(contract !== undefined ? { contract } : {}),
      },
    }
  }

  const integMatch = INTEGRATION_HEAD_RE.exec(header)
  if (integMatch) {
    const exportsList = lists.get('exports') ?? []
    const notesLines = lists.get('notes')
    const notes = notesLines && notesLines.length > 0 ? notesLines.join('\n') : kv.get('notes')
    return {
      kind: 'integration',
      fields: {
        ...withTo,
        interfaceName: kv.get('interface') ?? integMatch[1]!.trim(),
        file: kv.get('file') ?? integMatch[2]!.trim(),
        exports: exportsList,
        ...(notes !== undefined ? { notes } : {}),
      },
    }
  }

  const blockerMatch = BLOCKER_HEAD_RE.exec(header)
  if (blockerMatch) {
    const blocker = kv.get('blocker')
    const impact = kv.get('impact')
    const options = lists.get('options') ?? []
    if (blocker === undefined || impact === undefined) return null
    return {
      kind: 'blocker',
      fields: {
        ...withTo,
        taskId: blockerMatch[1]!,
        subject: blockerMatch[2]!.trim(),
        blocker,
        impact,
        options,
      },
    }
  }

  const completeMatch = COMPLETION_HEAD_RE.exec(header)
  if (completeMatch) {
    const changes = lists.get('changes') ?? []
    const integrationNotes = lists.get('integration notes')
    const verification = kv.get('verification')
    return {
      kind: 'completion',
      fields: {
        ...withTo,
        taskId: completeMatch[1]!,
        subject: completeMatch[2]!.trim(),
        changes,
        ...(integrationNotes && integrationNotes.length > 0 ? { integrationNotes } : {}),
        ...(verification !== undefined ? { verification } : {}),
      },
    }
  }

  const reviewMatch = REVIEW_HEAD_RE.exec(header)
  if (reviewMatch) {
    const sevLine = kv.get('severity')
    const sevMatch = sevLine ? SEVERITY_LINE_RE.exec(sevLine) : null
    const topFinding = kv.get('top finding')
    if (!sevMatch || topFinding === undefined) return null
    const taskId = reviewMatch[3]
    return {
      kind: 'review',
      fields: {
        ...withTo,
        target: kv.get('target') ?? reviewMatch[1]!.trim(),
        dimension: kv.get('dimension') ?? reviewMatch[2]!.trim(),
        critical: Number(sevMatch[1]!),
        high: Number(sevMatch[2]!),
        medium: Number(sevMatch[3]!),
        low: Number(sevMatch[4]!),
        topFinding,
        ...(taskId !== undefined ? { taskId } : {}),
      },
    }
  }

  const investMatch = INVESTIGATION_HEAD_RE.exec(header)
  if (investMatch) {
    const hypothesis = kv.get('hypothesis')
    if (hypothesis === undefined) return null
    const evidence = lists.get('evidence') ?? []
    const recommendation = kv.get('recommendation')
    const taskId = investMatch[3]
    return {
      kind: 'investigation',
      fields: {
        ...withTo,
        hypothesis,
        verdict: (kv.get('verdict') ?? investMatch[1]!) as InvestigationVerdict,
        confidence: (kv.get('confidence') ?? investMatch[2]!) as InvestigationConfidence,
        evidence,
        ...(recommendation !== undefined ? { recommendation } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
      },
    }
  }

  const shutdownMatch = SHUTDOWN_HEAD_RE.exec(header)
  if (shutdownMatch) {
    const rawFiles = lists.get('files modified') ?? []
    const filesModified = rawFiles.length === 1 && rawFiles[0] === '(none)' ? [] : rawFiles
    const pendingWork = kv.get('pending work')
    const taskId = shutdownMatch[2]
    return {
      kind: 'shutdown',
      fields: {
        ...(taskId !== undefined ? { taskId } : {}),
        status: (kv.get('status') ?? shutdownMatch[1]!) as ShutdownStatus,
        filesModified,
        ...(pendingWork !== undefined ? { pendingWork } : {}),
      },
    }
  }

  return null
}
