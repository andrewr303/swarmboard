import { badRequest } from './errors.ts'

export type SearchStatusFilter = 'unanswered' | 'answered' | 'open' | 'task'

export interface ParsedSearchLabelFilter {
  readonly key: string
  readonly values: readonly string[] | null
}

export interface ParsedSearchFilters {
  readonly channel?: string
  readonly from?: string
  readonly status?: SearchStatusFilter
  readonly after?: string
  readonly before?: string
  readonly labels: readonly ParsedSearchLabelFilter[]
}

export interface ParsedSearchQuery {
  readonly ftsQuery: string | null
  readonly fallbackOrQuery: string | null
  readonly filters: ParsedSearchFilters
  readonly terms: readonly string[]
  readonly hasExplicitOperators: boolean
}

const VALID_FTS_COLUMNS = new Set(['body', 'title', 'result', 'citations'])
const FTS_KEYWORDS = new Set(['AND', 'OR', 'NOT', 'NEAR'])
const VALID_STATUS_VALUES = new Set<SearchStatusFilter>(['unanswered', 'answered', 'open', 'task'])

const SAFE_BAREWORD_RE = /^[\p{L}\p{N}_]+$/u
const SAFE_PREFIX_RE = /^[\p{L}\p{N}_]+\*$/u
const HAS_WORD_CHAR_RE = /[\p{L}\p{N}]/u
const CHANNEL_FILTER_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/
const LABEL_KEY_RE = /^[A-Za-z0-9._/-]+$/
const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_DATE_OR_TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2}))?$/

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for', 'of',
  'with', 'by', 'from', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'it', 'its', 'this', 'that', 'these', 'those', 'how', 'what', 'when',
  'where', 'why', 'who', 'which', 'do', 'does', 'did', 'can', 'could',
  'should', 'would', 'will', 'shall', 'may', 'might', 'not', 'no', 'if',
  'then', 'else', 'as', 'so', 'than', 'too', 'very', 'just', 'about', 'into',
  'over', 'after', 'before', 'between', 'out', 'up', 'down', 'off', 'all',
  'any', 'both', 'each', 'more', 'most', 'other', 'some', 'such', 'only',
  'own', 'same', 'my', 'our', 'your', 'their', 'i', 'we', 'you', 'he', 'she',
  'they', 'me', 'us', 'him', 'her', 'them', 'have', 'has', 'had', 'get',
  'got', 'use', 'using',
])

function quoteFtsLiteral(value: string): string {
  return `"${value.replaceAll('"', '""')}"`
}

function isValidIsoDateOrTimestamp(value: string): boolean {
  const m = ISO_DATE_OR_TS_RE.exec(value)
  if (!m) return false
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  const check = new Date(Date.UTC(year, month - 1, day))
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return false
  }
  if (m[4] !== undefined) {
    const hour = Number(m[4])
    const minute = Number(m[5])
    const second = m[6] !== undefined ? Number(m[6]) : 0
    if (hour > 23 || minute > 59 || second > 59) return false
    if (!Number.isFinite(Date.parse(value))) return false
  }
  return true
}

/**
 * Converts a validated ISO date (`YYYY-MM-DD`) or ISO-8601 timestamp into epoch milliseconds.
 * Date-only values expand to start-of-day (`00:00:00.000Z`) for `after` or end-of-day
 * (`23:59:59.999Z`) for `before`.
 */
export function dateBoundMs(iso: string, edge: 'start' | 'end'): number {
  const dateOnly = ISO_DATE_ONLY_RE.exec(iso)
  if (dateOnly) {
    const year = Number(dateOnly[1])
    const month = Number(dateOnly[2])
    const day = Number(dateOnly[3])
    return edge === 'start'
      ? Date.UTC(year, month - 1, day, 0, 0, 0, 0)
      : Date.UTC(year, month - 1, day, 23, 59, 59, 999)
  }
  return Date.parse(iso)
}

function parseQuotedPhrase(
  input: string,
  start: number,
): { raw: string; inner: string; nextIndex: number; prefixStar: boolean } {
  let j = start + 1
  let hasContent = false
  let inner = ''
  let closed = false
  while (j < input.length) {
    const ch = input[j]!
    if (ch === '"') {
      if (input[j + 1] === '"') {
        hasContent = true
        inner += '"'
        j += 2
        continue
      }
      closed = true
      j += 1
      break
    }
    if (!/\s/.test(ch)) hasContent = true
    inner += ch
    j += 1
  }
  if (!closed) {
    throw badRequest('unterminated quoted phrase in search query', 'invalid_fts_query')
  }
  if (!hasContent) {
    throw badRequest('search query must not be empty', 'invalid_fts_query')
  }
  let prefixStar = false
  if (input[j] === '*' && (j + 1 === input.length || /[\s),]/.test(input[j + 1]!))) {
    prefixStar = true
    j += 1
  }
  return { raw: input.slice(start, j), inner, nextIndex: j, prefixStar }
}

function formatFtsTokens(tokens: readonly string[]): string {
  let out = ''
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i]!
    const prev = i > 0 ? tokens[i - 1]! : null
    if (prev !== null) {
      const noSpace =
        prev === '(' ||
        cur === ')' ||
        cur === ',' ||
        (prev === 'NEAR' && cur === '(')
      if (!noSpace) out += ' '
    }
    out += cur
  }
  return out
}

/**
 * Parses a user/agent search query into a sanitized FTS5 query, optional partial-match
 * OR fallback query, and extracted inline filters (`in:`, `from:`, `is:`, `after:`,
 * `before:`, `label:`).
 *
 * Bare tokens containing punctuation that breaks FTS5 syntax (such as hyphenated package
 * names `agent-toolkit-for-aws`, file paths `src/core/sqlite-store.ts`, scoped packages
 * `@types/node`, dotted identifiers `v2.1.0`, and unknown `key:val` tokens) are wrapped
 * in double quotes so FTS5 evaluates them as literal phrases instead of throwing
 * `invalid_fts_query`.
 */
export function parseSearchQuery(raw: string): ParsedSearchQuery {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw badRequest('search query must not be empty', 'invalid_fts_query')
  }

  const ftsTokens: string[] = []
  const terms: string[] = []
  const labels: ParsedSearchLabelFilter[] = []
  let channel: string | undefined
  let from: string | undefined
  let status: SearchStatusFilter | undefined
  let after: string | undefined
  let before: string | undefined
  let hasExplicitOperators = false
  let extractedFilter = false

  // Track parentheses so commas inside NEAR(a b, 5) remain FTS5 separators.
  const parenKinds: Array<'group' | 'near'> = []
  let expectNearParen = false

  let i = 0
  while (i < trimmed.length) {
    const ch = trimmed[i]!
    if (/\s/.test(ch)) {
      i += 1
      continue
    }

    if (ch === '(') {
      hasExplicitOperators = true
      parenKinds.push(expectNearParen ? 'near' : 'group')
      expectNearParen = false
      ftsTokens.push('(')
      i += 1
      continue
    }

    if (ch === ')') {
      hasExplicitOperators = true
      expectNearParen = false
      parenKinds.pop()
      ftsTokens.push(')')
      i += 1
      continue
    }

    const insideNear = parenKinds.length > 0 && parenKinds[parenKinds.length - 1] === 'near'
    if (ch === ',' && insideNear) {
      ftsTokens.push(',')
      i += 1
      continue
    }

    if (ch === '"') {
      hasExplicitOperators = true
      expectNearParen = false
      const phrase = parseQuotedPhrase(trimmed, i)
      ftsTokens.push(phrase.raw)
      terms.push(phrase.inner)
      i = phrase.nextIndex
      continue
    }

    // Scan a bare token up to whitespace, parens, quotes, or (inside NEAR) comma.
    let j = i
    while (j < trimmed.length) {
      const c = trimmed[j]!
      if (/\s/.test(c) || c === '(' || c === ')' || c === '"') break
      if (insideNear && c === ',') break
      j += 1
    }
    const word = trimmed.slice(i, j)
    i = j

    // Handle valid column specifier immediately followed by a quoted phrase: `body:"hello world"`
    if (trimmed[i] === '"' && word.endsWith(':')) {
      const col = word.slice(0, -1)
      if (VALID_FTS_COLUMNS.has(col)) {
        hasExplicitOperators = true
        expectNearParen = false
        const phrase = parseQuotedPhrase(trimmed, i)
        ftsTokens.push(`${col}:${phrase.raw}`)
        terms.push(phrase.inner)
        i = phrase.nextIndex
        continue
      }
    }

    if (FTS_KEYWORDS.has(word)) {
      hasExplicitOperators = true
      expectNearParen = word === 'NEAR'
      ftsTokens.push(word)
      continue
    }
    expectNearParen = false

    // Check column specifier `col:value` or inline filters `key:value`
    const colonIdx = word.indexOf(':')
    if (colonIdx > 0) {
      const rawKey = word.slice(0, colonIdx)
      const val = word.slice(colonIdx + 1)

      if (VALID_FTS_COLUMNS.has(rawKey)) {
        if (val.length > 0) {
          hasExplicitOperators = true
          if (SAFE_BAREWORD_RE.test(val)) {
            ftsTokens.push(`${rawKey}:${val}`)
            terms.push(val)
          } else if (SAFE_PREFIX_RE.test(val)) {
            ftsTokens.push(`${rawKey}:${val}`)
            terms.push(val.slice(0, -1))
          } else if (val.endsWith('*') && val.length > 1 && HAS_WORD_CHAR_RE.test(val.slice(0, -1))) {
            const base = val.slice(0, -1)
            ftsTokens.push(`${rawKey}:${quoteFtsLiteral(base)}*`)
            terms.push(base)
          } else {
            ftsTokens.push(`${rawKey}:${quoteFtsLiteral(val)}`)
            terms.push(val)
          }
          continue
        }
        // Empty column target (`body:`) falls through and is quoted as a literal token.
      }

      const lowerKey = rawKey.toLowerCase()
      if (lowerKey === 'in') {
        const chName = val.startsWith('#') ? val.slice(1) : val
        if (chName.length > 0 && CHANNEL_FILTER_RE.test(chName)) {
          channel = chName
          extractedFilter = true
          continue
        }
      } else if (lowerKey === 'from') {
        const actor = val.startsWith('@') ? val.slice(1) : val
        if (actor.length > 0) {
          from = actor
          extractedFilter = true
          continue
        }
      } else if (lowerKey === 'is') {
        const normalized = val.toLowerCase() as SearchStatusFilter
        if (VALID_STATUS_VALUES.has(normalized)) {
          status = normalized
          extractedFilter = true
          continue
        }
      } else if (lowerKey === 'after') {
        if (isValidIsoDateOrTimestamp(val)) {
          after = val
          extractedFilter = true
          continue
        }
      } else if (lowerKey === 'before') {
        if (isValidIsoDateOrTimestamp(val)) {
          before = val
          extractedFilter = true
          continue
        }
      } else if (lowerKey === 'label') {
        if (val.length > 0) {
          const eqIdx = val.indexOf('=')
          if (eqIdx > 0) {
            const lKey = val.slice(0, eqIdx)
            const lValRaw = val.slice(eqIdx + 1)
            const parts = lValRaw.split('|')
            if (
              LABEL_KEY_RE.test(lKey) &&
              lValRaw.length > 0 &&
              parts.every((p) => p.length > 0)
            ) {
              labels.push({ key: lKey, values: parts })
              extractedFilter = true
              continue
            }
          } else if (eqIdx === -1 && LABEL_KEY_RE.test(val)) {
            labels.push({ key: val, values: null })
            extractedFilter = true
            continue
          }
        }
      }
    }

    // Bare search token
    if (SAFE_BAREWORD_RE.test(word)) {
      ftsTokens.push(word)
      terms.push(word)
    } else if (SAFE_PREFIX_RE.test(word)) {
      hasExplicitOperators = true
      ftsTokens.push(word)
      terms.push(word.slice(0, -1))
    } else if (word.endsWith('*') && word.length > 1 && HAS_WORD_CHAR_RE.test(word.slice(0, -1))) {
      hasExplicitOperators = true
      const base = word.slice(0, -1)
      ftsTokens.push(`${quoteFtsLiteral(base)}*`)
      terms.push(base)
    } else {
      ftsTokens.push(quoteFtsLiteral(word))
      terms.push(word)
    }
  }

  // When inline filter tokens were extracted alongside boolean connectors or grouping parens
  // (e.g. `from:alice AND hello`, `(in:dev)`), prune dangling AND/OR connectors and empty parens
  // while leaving NOT intact so `NOT in:general` never silently inverts intent.
  let cleanedTokens = ftsTokens
  if (extractedFilter && cleanedTokens.length > 0) {
    let changed = true
    while (changed) {
      changed = false
      const next: string[] = []
      for (let k = 0; k < cleanedTokens.length; k++) {
        const tok = cleanedTokens[k]!
        if (tok === '(' && cleanedTokens[k + 1] === ')') {
          k += 1
          changed = true
          continue
        }
        if (tok === 'AND' || tok === 'OR') {
          const prev = next[next.length - 1]
          const upcoming = cleanedTokens[k + 1]
          if (
            prev === undefined ||
            prev === '(' ||
            prev === 'AND' ||
            prev === 'OR' ||
            prev === 'NOT' ||
            upcoming === undefined ||
            upcoming === ')'
          ) {
            changed = true
            continue
          }
        }
        next.push(tok)
      }
      cleanedTokens = next
    }
  }

  const ftsQuery = cleanedTokens.length > 0 ? formatFtsTokens(cleanedTokens) : null

  // Build partial-match OR fallback when >= 2 meaningful non-stopword terms and no explicit FTS operators
  let fallbackOrQuery: string | null = null
  if (!hasExplicitOperators && ftsQuery !== null) {
    const meaningful: string[] = []
    const seen = new Set<string>()
    for (const term of terms) {
      if (!HAS_WORD_CHAR_RE.test(term)) continue
      const normalized = term.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').toLowerCase()
      if (!normalized || STOPWORDS.has(normalized)) continue
      if (seen.has(normalized)) continue
      seen.add(normalized)
      meaningful.push(term)
    }
    if (meaningful.length >= 2) {
      fallbackOrQuery = meaningful.map(quoteFtsLiteral).join(' OR ')
    }
  }

  const filters: ParsedSearchFilters = {
    ...(channel !== undefined ? { channel } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(before !== undefined ? { before } : {}),
    labels,
  }

  return {
    ftsQuery,
    fallbackOrQuery,
    filters,
    terms,
    hasExplicitOperators,
  }
}

/**
 * True Damerau-Levenshtein edit distance where an adjacent transposition counts as 1 edit.
 */
export function damerauLevenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  if (a === b) return 0

  const maxDist = m + n
  const d: number[][] = Array.from({ length: m + 2 }, () => new Array<number>(n + 2).fill(0))
  d[0]![0] = maxDist
  for (let i = 0; i <= m; i++) {
    d[i + 1]![0] = maxDist
    d[i + 1]![1] = i
  }
  for (let j = 0; j <= n; j++) {
    d[0]![j + 1] = maxDist
    d[1]![j + 1] = j
  }

  const da = new Map<string, number>()
  for (let i = 1; i <= m; i++) {
    let db = 0
    for (let j = 1; j <= n; j++) {
      const i1 = da.get(b[j - 1]!) ?? 0
      const j1 = db
      let cost = 1
      if (a[i - 1] === b[j - 1]) {
        cost = 0
        db = j
      }
      d[i + 1]![j + 1] = Math.min(
        d[i]![j]! + cost,
        d[i + 1]![j]! + 1,
        d[i]![j + 1]! + 1,
        d[i1]![j1]! + (i - i1 - 1) + 1 + (j - j1 - 1),
      )
    }
    da.set(a[i - 1]!, i)
  }

  return d[m + 1]![n + 1]!
}

function maxChannelEditDistance(a: string, b: string): number {
  const minLen = Math.min(a.length, b.length)
  if (minLen <= 2) return 0
  if (minLen <= 5) return 1
  return 2
}

/**
 * Finds the closest existing channel name to `target` for typo warnings.
 * Returns `null` if `target` already exists verbatim or no candidate is within edit thresholds.
 * For slash-hierarchical channels (`repos/app/dve`), compares siblings under the same parent
 * prefix (`repos/app/*`) on the last segment first before falling back to full-path comparison.
 */
export function findSimilarChannel(target: string, existing: readonly string[]): string | null {
  const normTarget = (target.startsWith('#') ? target.slice(1) : target).trim().toLowerCase()
  if (!normTarget) return null

  const normalized = existing.map((raw) => ({
    raw,
    norm: (raw.startsWith('#') ? raw.slice(1) : raw).trim().toLowerCase(),
  }))

  // Never flag an exact match as a typo.
  if (normalized.some((c) => c.norm === normTarget)) return null

  const pickBest = (
    candidates: ReadonlyArray<{ raw: string; key: string }>,
    ref: string,
  ): string | null => {
    let best: { raw: string; dist: number; lenDiff: number } | null = null
    for (const cand of candidates) {
      const limit = maxChannelEditDistance(ref, cand.key)
      if (limit === 0) continue
      const dist = damerauLevenshtein(ref, cand.key)
      if (dist === 0 || dist > limit) continue
      const lenDiff = Math.abs(ref.length - cand.key.length)
      if (
        best === null ||
        dist < best.dist ||
        (dist === best.dist && lenDiff < best.lenDiff) ||
        (dist === best.dist && lenDiff === best.lenDiff && cand.raw.localeCompare(best.raw) < 0)
      ) {
        best = { raw: cand.raw, dist, lenDiff }
      }
    }
    return best?.raw ?? null
  }

  const lastSlash = normTarget.lastIndexOf('/')
  if (lastSlash !== -1) {
    const parentPrefix = normTarget.slice(0, lastSlash + 1)
    const targetLeaf = normTarget.slice(lastSlash + 1)
    const siblings = normalized
      .filter((c) => {
        if (!c.norm.startsWith(parentPrefix)) return false
        const rest = c.norm.slice(parentPrefix.length)
        return rest.length > 0 && !rest.includes('/')
      })
      .map((c) => ({ raw: c.raw, key: c.norm.slice(parentPrefix.length) }))

    const siblingMatch = pickBest(siblings, targetLeaf)
    if (siblingMatch !== null) return siblingMatch
  }

  return pickBest(
    normalized.map((c) => ({ raw: c.raw, key: c.norm })),
    normTarget,
  )
}
