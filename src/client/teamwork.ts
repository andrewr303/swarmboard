// Parallel teamwork file-ownership rules, glob/path overlap engine, and interface contract parsing.
// Boundary: thin client module — zero runtime imports from core, host, or zod.
import type { BoardClient } from './client.ts'
import { clientError } from './errors.ts'
import type { CallOptions } from './types.ts'

export interface OwnershipEntry {
  readonly taskId: string
  readonly owner: string | null
  readonly state: string
  readonly owns: readonly string[]
  readonly contract?: string
  readonly run?: string
  readonly subject?: string
}

export interface OwnershipConflict {
  readonly patternA: string
  readonly patternB: string
  readonly taskIdA: string
  readonly taskIdB: string
  readonly ownerA: string | null
  readonly ownerB: string | null
}

export interface ChannelOwnershipReport {
  readonly channel: string
  readonly run?: string
  readonly entries: readonly OwnershipEntry[]
  readonly conflicts: readonly OwnershipConflict[]
  readonly sharedFiles: readonly string[]
}

export interface ParsedOwnershipBlock {
  readonly owns: readonly string[]
  readonly contract?: string
}

export interface ListChannelOwnershipOptions {
  readonly run?: string
  readonly includeClosed?: boolean
}

export interface CheckOwnershipConflictsOptions {
  readonly channel: string
  readonly run?: string
  readonly owns: readonly string[]
  readonly owner?: string | null
  readonly excludeTaskId?: string
}

const MAX_BRACE_EXPANSIONS = 64
const CONTROL_CHAR_RE = /[\r\n\0]/

/**
 * Splits comma-separated path/glob lists while preserving commas inside `{...}`, `[...]`, or `(...)`
 * so brace alternatives like `src/{a,b}.ts` stay intact.
 */
export function splitOwnershipList(values: readonly string[]): string[] {
  const out: string[] = []
  for (const raw of values) {
    let depth = 0
    let start = 0
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]!
      if (ch === '{' || ch === '[' || ch === '(') depth += 1
      else if ((ch === '}' || ch === ']' || ch === ')') && depth > 0) depth -= 1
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

/**
 * Checks whether any `{...}` brace group in a slash-delimited segment can produce a `..` segment,
 * even when the total Cartesian product of brace groups exceeds `MAX_BRACE_EXPANSIONS`.
 */
function hasBraceTraversal(pattern: string): boolean {
  for (const rawSeg of pattern.split('/')) {
    if (!rawSeg.includes('{')) continue
    // Inspect every brace group in the segment individually without Cartesian blowup.
    const groups = [...rawSeg.matchAll(/\{([^{}]*)\}/g)]
    for (const g of groups) {
      const prefix = rawSeg.slice(0, g.index!)
      const suffix = rawSeg.slice(g.index! + g[0].length)
      for (const alt of g[1]!.split(',')) {
        const candidate = `${prefix}${alt}${suffix}`
        if (candidate === '..' || candidate.split('/').some((part) => part === '..')) {
          return true
        }
      }
    }
    // Also reject nested braces containing `..` tokens inside the segment.
    if (/(?:^|[,{/])\.\.(?:$|[,}/])/.test(rawSeg)) {
      return true
    }
  }
  return false
}

/**
 * Expands simple `{a,b}` alternatives within a path into bounded concrete patterns.
 * Only expands non-nested braces containing at least one comma; caps at 64 results.
 */
function expandBraces(pattern: string): string[] {
  const results: string[] = [pattern]
  for (let i = 0; i < results.length; i++) {
    const current = results[i]!
    const match = /\{([^{}]*,[^{}]*)\}/.exec(current)
    if (!match || match.index === undefined) continue
    const prefix = current.slice(0, match.index)
    const suffix = current.slice(match.index + match[0].length)
    const parts = match[1]!.split(',')
    if (results.length - 1 + parts.length > MAX_BRACE_EXPANSIONS) {
      return [pattern]
    }
    results.splice(i, 1, ...parts.map((part) => `${prefix}${part}${suffix}`))
    i -= 1
  }
  return results
}

function normalizeExpandedSegments(variant: string): string[] {
  const segs: string[] = []
  for (const seg of variant.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '**' && segs[segs.length - 1] === '**') continue
    segs.push(seg)
  }
  return segs
}

/**
 * Normalizes a file ownership path or glob pattern for canonical comparison.
 * Trims whitespace, converts backslashes to forward slashes, strips leading `./` and `/`,
 * collapses repeated slashes, converts directory intent (`dir/`) to `dir/**`, and rejects
 * empty paths or `..` traversal segments.
 */
export function normalizeOwnershipPath(pattern: string): string {
  if (typeof pattern !== 'string') {
    throw clientError('invalid_request', 'ownership path must be a string')
  }
  const trimmed = pattern.trim()
  if (trimmed.length === 0) {
    throw clientError('invalid_request', 'ownership path cannot be empty')
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw clientError('invalid_request', `ownership path "${trimmed}" cannot contain control characters`)
  }

  let normalized = trimmed.replaceAll('\\', '/').replace(/\/{2,}/g, '/')
  while (normalized.startsWith('./') || normalized.startsWith('/')) {
    normalized = normalized.startsWith('./') ? normalized.slice(2) : normalized.slice(1)
  }
  normalized = normalized.replace(/\/{2,}/g, '/')

  if (normalized === '' || normalized === '.') {
    throw clientError('invalid_request', `ownership path "${pattern}" cannot be empty`)
  }

  const isDir = normalized.endsWith('/')
  if (isDir) {
    normalized = normalized.slice(0, -1)
  }

  const rawSegments = normalized.split('/')
  const segments: string[] = []
  for (const seg of rawSegments) {
    if (seg === '..') {
      throw clientError('invalid_request', `ownership path "${pattern}" cannot contain ".." traversal segments`)
    }
    if (seg === '' || seg === '.') continue
    if (seg === '**' && segments[segments.length - 1] === '**') continue
    segments.push(seg)
  }

  if (segments.length === 0) {
    throw clientError('invalid_request', `ownership path "${pattern}" cannot be empty`)
  }

  if (isDir && segments[segments.length - 1] !== '**') {
    segments.push('**')
  }

  const result = segments.join('/')

  // Also reject any `..` traversal hidden inside brace alternatives (e.g. `src/{..,a}/b.ts`),
  // even when many brace groups exceed MAX_BRACE_EXPANSIONS.
  if (result.includes('{')) {
    if (hasBraceTraversal(result)) {
      throw clientError('invalid_request', `ownership path "${pattern}" cannot contain ".." traversal segments`)
    }
    for (const expanded of expandBraces(result)) {
      if (expanded.split('/').some((seg) => seg === '..')) {
        throw clientError('invalid_request', `ownership path "${pattern}" cannot contain ".." traversal segments`)
      }
    }
  }

  return result
}

/**
 * Exact O(n * m) DP intersection test for two non-empty single-segment glob patterns
 * supporting `*` (0+ non-slash chars) and `?` (1 non-slash char).
 */
function segmentsOverlap(segA: string, segB: string): boolean {
  if (segA === segB) return true
  const n = segA.length
  const m = segB.length
  const dp: boolean[][] = Array.from({ length: n + 1 }, () => Array<boolean>(m + 1).fill(false))
  dp[n]![m] = true

  for (let i = n - 1; i >= 0; i--) {
    dp[i]![m] = segA[i] === '*' && dp[i + 1]![m]!
  }
  for (let j = m - 1; j >= 0; j--) {
    dp[n]![j] = segB[j] === '*' && dp[n]![j + 1]!
  }

  for (let i = n - 1; i >= 0; i--) {
    const ca = segA[i]!
    for (let j = m - 1; j >= 0; j--) {
      const cb = segB[j]!
      if (ca === '*' && cb === '*') {
        dp[i]![j] = dp[i + 1]![j]! || dp[i]![j + 1]!
      } else if (ca === '*') {
        dp[i]![j] = dp[i + 1]![j]! || dp[i]![j + 1]!
      } else if (cb === '*') {
        dp[i]![j] = dp[i]![j + 1]! || dp[i + 1]![j]!
      } else if (ca === '?' || cb === '?' || ca === cb) {
        dp[i]![j] = dp[i + 1]![j + 1]!
      }
    }
  }

  return dp[0]![0]!
}

/**
 * Exact segment-level DP intersection test over two normalized segment lists.
 * `**` matches 0 or more arbitrary segments; single-segment wildcards never cross `/`.
 */
function segmentListsOverlap(segsA: readonly string[], segsB: readonly string[]): boolean {
  const n = segsA.length
  const m = segsB.length
  const dp: boolean[][] = Array.from({ length: n + 1 }, () => Array<boolean>(m + 1).fill(false))
  dp[n]![m] = true

  for (let i = n - 1; i >= 0; i--) {
    dp[i]![m] = segsA[i] === '**' && dp[i + 1]![m]!
  }
  for (let j = m - 1; j >= 0; j--) {
    dp[n]![j] = segsB[j] === '**' && dp[n]![j + 1]!
  }

  for (let i = n - 1; i >= 0; i--) {
    const sa = segsA[i]!
    for (let j = m - 1; j >= 0; j--) {
      const sb = segsB[j]!
      if (sa === '**' && sb === '**') {
        dp[i]![j] = dp[i + 1]![j]! || dp[i]![j + 1]!
      } else if (sa === '**') {
        dp[i]![j] = dp[i + 1]![j]! || dp[i]![j + 1]!
      } else if (sb === '**') {
        dp[i]![j] = dp[i]![j + 1]! || dp[i + 1]![j]!
      } else if (segmentsOverlap(sa, sb)) {
        dp[i]![j] = dp[i + 1]![j + 1]!
      }
    }
  }

  return dp[0]![0]!
}

/**
 * Segment-aware overlap checker for exact paths, directory prefixes (`dir/`),
 * single-segment wildcards (`*`, `?`), recursive globstars (`**`), and `{a,b}` alternatives.
 */
export function pathsOverlap(a: string, b: string): boolean {
  const normA = normalizeOwnershipPath(a)
  const normB = normalizeOwnershipPath(b)
  const variantsA = normA.includes('{') ? expandBraces(normA) : [normA]
  const variantsB = normB.includes('{') ? expandBraces(normB) : [normB]

  for (const va of variantsA) {
    const segsA = normalizeExpandedSegments(va)
    if (segsA.length === 0) continue
    for (const vb of variantsB) {
      const segsB = normalizeExpandedSegments(vb)
      if (segsB.length === 0) continue
      if (segmentListsOverlap(segsA, segsB)) {
        return true
      }
    }
  }
  return false
}

/**
 * Finds all pairwise overlapping ownership patterns across distinct tasks (`taskId` differs).
 */
export function findOwnershipConflicts(entries: readonly OwnershipEntry[]): OwnershipConflict[] {
  const conflicts: OwnershipConflict[] = []
  for (let i = 0; i < entries.length; i++) {
    const a = entries[i]!
    for (let j = i + 1; j < entries.length; j++) {
      const b = entries[j]!
      if (a.taskId === b.taskId) continue
      for (const patternA of a.owns) {
        for (const patternB of b.owns) {
          if (pathsOverlap(patternA, patternB)) {
            conflicts.push({
              patternA,
              patternB,
              taskIdA: a.taskId,
              taskIdB: b.taskId,
              ownerA: a.owner,
              ownerB: b.owner,
            })
          }
        }
      }
    }
  }
  return conflicts
}

function dedupeNormalizedPaths(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of paths) {
    const norm = normalizeOwnershipPath(raw)
    if (!seen.has(norm)) {
      seen.add(norm)
      out.push(norm)
    }
  }
  return out
}

function safeNormalizePath(raw: string): string | null {
  try {
    return normalizeOwnershipPath(raw)
  } catch {
    return null
  }
}

/**
 * Formats a clean Markdown ownership and optional interface contract block suitable for
 * task descriptions and worker briefs.
 */
export function formatOwnershipSection(owns: readonly string[], contract?: string): string {
  const normalizedOwns = dedupeNormalizedPaths(owns)
  const trimmedContract = contract?.trim()
  if (normalizedOwns.length === 0 && !trimmedContract) {
    throw clientError('invalid_request', 'at least one owned file pattern or interface contract is required')
  }

  const sections: string[] = []
  if (normalizedOwns.length > 0) {
    sections.push(['Owned files:', ...normalizedOwns.map((p) => `- ${p}`)].join('\n'))
  }
  if (trimmedContract) {
    const contractLines = trimmedContract
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^[-*]\s+/, ''))
      .filter((line) => line.length > 0)
    if (contractLines.length > 0) {
      sections.push(['Interface contract:', ...contractLines.map((line) => `- ${line}`)].join('\n'))
    }
  }
  return sections.join('\n\n')
}

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})\s*([^\s]*)\s*$/
const OWNED_HEADER_RE = /^(?:#{1,6}\s+)?(?:[-*]\s+)?(?:\*\*)?owned\s+files(?:\*\*)?\s*(?::\s*(?:\*\*)?(.*)|$)$/i
const CONTRACT_HEADER_RE = /^(?:#{1,6}\s+)?(?:[-*]\s+)?(?:\*\*)?interface\s+contract(?:\*\*)?\s*(?::\s*(?:\*\*)?(.*)|$)$/i
const OTHER_SECTION_RE = /^(?:#{1,6}\s+\S|(?:\*\*)?[A-Za-z][A-Za-z0-9 _-]{1,40}(?:\*\*)?:\s*(?:\*\*)?)/
const BULLET_LINE_RE = /^\s*[-*•]\s+(.+?)\s*$/

function extractPathFromBullet(rawBullet: string): string | null {
  const trimmed = rawBullet.trim()
  if (!trimmed) return null
  const withoutAction = trimmed.replace(/^(?:NEW|MODIFY|CREATE|EDIT|UPDATE):\s*/i, '')
  // Prefer backticked path token when present (e.g. `- NEW: `src/foo.ts` — notes`).
  const codeMatch = /^`([^`]+)`/.exec(withoutAction)
  if (codeMatch) {
    return safeNormalizePath(codeMatch[1]!)
  }
  const pathPart = withoutAction.split(/\s+(?:—|--|-)\s+/)[0]!.trim()
  return safeNormalizePath(pathPart)
}

function extractInlinePaths(inlineRest: string): string[] {
  const out: string[] = []
  for (const part of splitOwnershipList([inlineRest])) {
    const cleaned = part.trim().replace(/^`|`$/g, '').trim()
    const norm = safeNormalizePath(cleaned)
    if (norm) out.push(norm)
  }
  return out
}

/**
 * Parses `Owned files:` / `Interface contract:` Markdown sections and/or fenced
 * `json#board-ownership@1` blocks from task or message text.
 */
export function parseOwnershipBlock(text: string): ParsedOwnershipBlock | null {
  if (typeof text !== 'string' || text.trim() === '') return null

  const ownsSet = new Set<string>()
  const contractParts: string[] = []

  const lines = text.split(/\r?\n/)
  let activeFenceChar: '`' | '~' | null = null
  let activeFenceLen = 0
  let inOwnershipJson = false
  let ownershipJsonLines: string[] = []
  let activeSection: 'owns' | 'contract' | null = null
  let seenSectionContent = false

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()

    const fenceMatch = FENCE_OPEN_RE.exec(rawLine)
    if (fenceMatch) {
      const marker = fenceMatch[1]!
      const info = fenceMatch[2] ?? ''
      const ch = marker[0] as '`' | '~'
      if (activeFenceChar === null) {
        activeFenceChar = ch
        activeFenceLen = marker.length
        activeSection = null
        seenSectionContent = false
        inOwnershipJson = info.toLowerCase() === 'json#board-ownership@1'
        ownershipJsonLines = []
        continue
      }
      if (activeFenceChar === ch && marker.length >= activeFenceLen && trimmed === marker) {
        if (inOwnershipJson) {
          try {
            const parsed = JSON.parse(ownershipJsonLines.join('\n')) as unknown
            if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const rec = parsed as Record<string, unknown>
              if (Array.isArray(rec['owns'])) {
                for (const item of rec['owns']) {
                  if (typeof item === 'string') {
                    const norm = safeNormalizePath(item)
                    if (norm) ownsSet.add(norm)
                  }
                }
              }
              if (typeof rec['contract'] === 'string' && rec['contract'].trim()) {
                contractParts.push(rec['contract'].trim())
              }
            }
          } catch {
            // Ignore malformed JSON blocks in freeform message bodies.
          }
        }
        activeFenceChar = null
        activeFenceLen = 0
        inOwnershipJson = false
        ownershipJsonLines = []
        continue
      }
    }

    if (activeFenceChar !== null) {
      if (inOwnershipJson) ownershipJsonLines.push(rawLine)
      continue
    }

    if (trimmed === '') {
      if (seenSectionContent) {
        activeSection = null
        seenSectionContent = false
      }
      continue
    }

    const ownedHeader = OWNED_HEADER_RE.exec(trimmed)
    if (ownedHeader) {
      const rest = (ownedHeader[1] ?? '').trim()
      if (rest.length > 0) {
        for (const p of extractInlinePaths(rest)) ownsSet.add(p)
        activeSection = null
        seenSectionContent = false
      } else {
        activeSection = 'owns'
        seenSectionContent = false
      }
      continue
    }

    const contractHeader = CONTRACT_HEADER_RE.exec(trimmed)
    if (contractHeader) {
      const rest = (contractHeader[1] ?? '').trim()
      if (rest.length > 0) {
        contractParts.push(rest)
        activeSection = null
        seenSectionContent = false
      } else {
        activeSection = 'contract'
        seenSectionContent = false
      }
      continue
    }

    if (activeSection === 'owns') {
      const bullet = BULLET_LINE_RE.exec(rawLine)
      if (bullet) {
        const norm = extractPathFromBullet(bullet[1]!)
        if (norm) ownsSet.add(norm)
        seenSectionContent = true
        continue
      }
      activeSection = null
      seenSectionContent = false
    } else if (activeSection === 'contract') {
      const bullet = BULLET_LINE_RE.exec(rawLine)
      if (bullet) {
        const lineText = bullet[1]!.trim()
        if (lineText) contractParts.push(lineText)
        seenSectionContent = true
        continue
      }
      if (!OTHER_SECTION_RE.test(trimmed)) {
        contractParts.push(trimmed)
        seenSectionContent = true
        continue
      }
      activeSection = null
      seenSectionContent = false
    }
  }

  const owns = [...ownsSet]
  const contract = contractParts.length > 0 ? contractParts.join('\n') : undefined
  if (owns.length === 0 && contract === undefined) return null
  return {
    owns,
    ...(contract !== undefined ? { contract } : {}),
  }
}

function extractTaskSubject(text: string): string | undefined {
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (/^@[A-Za-z0-9_./-]+$/.test(trimmed)) continue
    return trimmed.length <= 160 ? trimmed : `${trimmed.slice(0, 159)}…`
  }
  return undefined
}

/**
 * Lists all tasks in `channel` declaring file ownership or interface contracts,
 * computes pairwise conflicts, and aggregates unique conflicting patterns.
 */
export async function listChannelOwnership(
  client: BoardClient,
  channel: string,
  opts: ListChannelOwnershipOptions = {},
  callOpts?: CallOptions,
): Promise<ChannelOwnershipReport> {
  const cleanChannel = channel.trim()
  if (!cleanChannel) {
    throw clientError('invalid_request', 'channel is required')
  }

  const page = await client.tasks.list(
    {
      channel: cleanChannel,
      state: opts.includeClosed ? 'all' : 'open',
      ...(opts.run ? { label: { run: opts.run } } : {}),
      limit: 500,
    },
    callOpts,
  )

  const entries: OwnershipEntry[] = []
  for (const item of page.tasks) {
    if (item.message.deleted) continue
    const parsed = parseOwnershipBlock(item.message.text)
    const ownsSet = new Set<string>(parsed?.owns ?? [])

    const labelOwns = item.message.labels['owns']
    if (typeof labelOwns === 'string' && labelOwns.trim() !== '') {
      for (const part of labelOwns.split(',')) {
        const norm = safeNormalizePath(part)
        if (norm) ownsSet.add(norm)
      }
    }

    const contract =
      parsed?.contract ??
      (typeof item.message.labels['contract'] === 'string' && item.message.labels['contract'].trim() !== ''
        ? item.message.labels['contract'].trim()
        : undefined)

    const owns = [...ownsSet]
    if (owns.length === 0 && contract === undefined) continue

    const taskView = item.message.task
    const owner = taskView?.claim?.actor ?? taskView?.for ?? null
    const state = taskView?.state ?? 'ready'
    const run = item.message.labels['run']
    const subject = extractTaskSubject(item.message.text)

    entries.push({
      taskId: item.message.id,
      owner,
      state,
      owns,
      ...(contract !== undefined ? { contract } : {}),
      ...(run !== undefined ? { run } : {}),
      ...(subject !== undefined ? { subject } : {}),
    })
  }

  const conflicts = findOwnershipConflicts(entries)
  const sharedSet = new Set<string>()
  for (const c of conflicts) {
    sharedSet.add(c.patternA)
    sharedSet.add(c.patternB)
  }

  return {
    channel: cleanChannel,
    ...(opts.run !== undefined ? { run: opts.run } : {}),
    entries,
    conflicts,
    sharedFiles: [...sharedSet],
  }
}

/**
 * Checks proposed ownership patterns against active open tasks in `channel`
 * (optionally scoped by `run` and excluding `excludeTaskId`).
 */
export async function checkOwnershipConflicts(
  client: BoardClient,
  opts: CheckOwnershipConflictsOptions,
  callOpts?: CallOptions,
): Promise<OwnershipConflict[]> {
  const normalizedProposed = dedupeNormalizedPaths(opts.owns)
  if (normalizedProposed.length === 0) return []

  const report = await listChannelOwnership(
    client,
    opts.channel,
    {
      ...(opts.run !== undefined ? { run: opts.run } : {}),
      includeClosed: false,
    },
    callOpts,
  )

  const excludedRaw = opts.excludeTaskId?.trim()
  const excludedCanon = excludedRaw?.replace(/^#/, '')
  const conflicts: OwnershipConflict[] = []

  for (const existing of report.entries) {
    if (excludedRaw !== undefined && (existing.taskId === excludedRaw || existing.taskId === excludedCanon)) {
      continue
    }
    for (const proposedPattern of normalizedProposed) {
      for (const existingPattern of existing.owns) {
        if (pathsOverlap(proposedPattern, existingPattern)) {
          conflicts.push({
            patternA: proposedPattern,
            patternB: existingPattern,
            taskIdA: 'proposed',
            taskIdB: existing.taskId,
            ownerA: opts.owner ?? null,
            ownerB: existing.owner,
          })
        }
      }
    }
  }

  return conflicts
}
