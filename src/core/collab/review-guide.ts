// Guided review format (contract section 7). Pure: no imports from other project files, no node: modules,
// no clock. Parses git unified diffs, validates a `swarmboard-review` document by hand and renders both as
// text with `old|new` line-number gutters so an agent sees the same numbers that `lines` anchors use.

export const REVIEW_KIND = 'swarmboard-review'
export const REVIEW_MEDIA_TYPE = 'application/vnd.swarmboard.review+json'
export const REVIEW_PATCH_MAX_BYTES = 2 * 1024 * 1024

const REVIEW_MAX_SECTIONS = 12
const TITLE_MAX = 300
const INTENT_MAX = 4000
const REF_MAX = 200
const SECTION_TITLE_MAX = 200
const SECTION_SUMMARY_MAX = 4000
const FILE_SUMMARY_MAX = 600
const NOTE_TEXT_MAX = 1000
const NOTES_PER_FILE_MAX = 200
const PROBLEMS_MAX = 50
const LISTED_PATHS_MAX = 15
const RENDER_LINE_TEXT_MAX = 500

export interface PatchLine {
  kind: 'ctx' | 'add' | 'del'
  old: number | null
  new: number | null
  text: string
}

export interface PatchHunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: PatchLine[]
}

export interface PatchFile {
  path: string
  oldPath: string | null
  status: 'added' | 'deleted' | 'renamed' | 'modified'
  additions: number
  deletions: number
  binary: boolean
  hunks: PatchHunk[]
}

export interface ReviewNote {
  start: number
  end?: number
  side?: 'new' | 'old'
  text: string
}

export interface ReviewFile {
  path: string
  summary?: string
  notes?: ReviewNote[]
}

export interface ReviewSection {
  title: string
  summary: string
  files: ReviewFile[]
}

export interface ReviewGuide {
  kind: 'swarmboard-review'
  version: 1
  title: string
  intent?: string
  base?: string
  head?: string
  sections: ReviewSection[]
  patch: string
}

export interface ReviewStats {
  sections: number
  files: number
  additions: number
  deletions: number
  unplaced: string[]
}

export type ReviewValidation =
  | { ok: true; guide: ReviewGuide; stats: ReviewStats }
  | { ok: false; problems: string[] }

// ---------------------------------------------------------------------------------------------
// small text helpers (local copies: this module imports nothing)

const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g
const INVISIBLE_RE = /[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u2060\uFEFF]/g

function flat(text: string, max?: number): string {
  const s = text.replace(INVISIBLE_RE, '').replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim()
  return max === undefined ? s : clip(s, max)
}

function clip(text: string, max: number): string {
  if (max <= 0) return ''
  if (text.length <= max) return text
  if (max === 1) return '…'
  let cut = text.slice(0, max - 1)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return `${cut}…`
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v)
}

function utf8Length(text: string): number {
  // UTF-16 length never exceeds the UTF-8 byte length, and 3x it never undershoots it.
  if (text.length > REVIEW_PATCH_MAX_BYTES) return text.length
  if (text.length * 3 <= REVIEW_PATCH_MAX_BYTES) return text.length * 3
  return new TextEncoder().encode(text).length
}

// ---------------------------------------------------------------------------------------------
// unified diff parsing

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

function unquoteC(token: string): string {
  // token includes the surrounding quotes; git writes C-style escapes with octal bytes for non-ASCII.
  const body = token.slice(1, token.endsWith('"') && token.length >= 2 ? -1 : undefined)
  const bytes: number[] = []
  const enc = new TextEncoder()
  for (let i = 0; i < body.length; i++) {
    const ch = body[i] as string
    if (ch !== '\\') {
      for (const b of enc.encode(ch)) bytes.push(b)
      continue
    }
    const next = body[i + 1]
    if (next === undefined) {
      bytes.push(0x5c)
      break
    }
    if (next >= '0' && next <= '7') {
      let j = i + 1
      let digits = ''
      while (j < body.length && digits.length < 3 && (body[j] as string) >= '0' && (body[j] as string) <= '7') {
        digits += body[j]
        j++
      }
      bytes.push(Number.parseInt(digits, 8) & 0xff)
      i = j - 1
      continue
    }
    i++
    switch (next) {
      case 'a': bytes.push(7); break
      case 'b': bytes.push(8); break
      case 'f': bytes.push(12); break
      case 'n': bytes.push(10); break
      case 'r': bytes.push(13); break
      case 't': bytes.push(9); break
      case 'v': bytes.push(11); break
      default:
        for (const b of enc.encode(next)) bytes.push(b)
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}

/** Index of the closing quote of a quoted token starting at `start` (a `"`), or -1. */
function closingQuote(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '"') return i
  }
  return -1
}

function maybeUnquote(raw: string): string {
  const s = raw.trim()
  return s.startsWith('"') ? unquoteC(s) : s
}

function stripPrefix(path: string): string {
  return path.startsWith('a/') || path.startsWith('b/') ? path.slice(2) : path
}

function parseDiffGitHeader(rest: string): { a: string; b: string } | null {
  if (rest.startsWith('"')) {
    const end = closingQuote(rest, 0)
    if (end < 0) return null
    const a = unquoteC(rest.slice(0, end + 1))
    const tail = rest.slice(end + 1).trimStart()
    if (!tail) return null
    return { a, b: maybeUnquote(tail) }
  }
  const q = rest.indexOf(' "')
  if (q > 0 && rest.endsWith('"')) return { a: rest.slice(0, q), b: unquoteC(rest.slice(q + 1)) }
  // Same path on both sides ("a/<p> b/<p>"), which is every non-rename and handles spaces in names.
  const len = rest.length
  if ((len - 5) % 2 === 0 && len >= 5) {
    const p = (len - 5) / 2
    if (rest.startsWith('a/') && rest.slice(2 + p, 5 + p) === ' b/' && rest.slice(2, 2 + p) === rest.slice(5 + p)) {
      return { a: rest.slice(0, 2 + p), b: rest.slice(3 + p) }
    }
  }
  const idx = rest.indexOf(' b/')
  if (idx > 0) return { a: rest.slice(0, idx), b: rest.slice(idx + 1) }
  // --no-prefix: "<p> <p>".
  if (len % 2 === 1) {
    const half = (len - 1) / 2
    if (rest[half] === ' ' && rest.slice(0, half) === rest.slice(half + 1)) {
      return { a: rest.slice(0, half), b: rest.slice(half + 1) }
    }
  }
  const sp = rest.indexOf(' ')
  return sp > 0 ? { a: rest.slice(0, sp), b: rest.slice(sp + 1) } : null
}

function markerPath(raw: string): { devNull: boolean; path: string } {
  let s = raw.trim()
  if (!s.startsWith('"')) {
    const tab = s.indexOf('\t')
    if (tab >= 0) s = s.slice(0, tab)
  }
  s = maybeUnquote(s)
  if (s === '/dev/null') return { devNull: true, path: '' }
  return { devNull: false, path: stripPrefix(s) }
}

interface Draft {
  headerOld: string | null
  headerNew: string | null
  minus: { devNull: boolean; path: string } | null
  plus: { devNull: boolean; path: string } | null
  renameFrom: string | null
  renameTo: string | null
  added: boolean
  deleted: boolean
  binary: boolean
  hunks: PatchHunk[]
  sawMarkers: boolean
}

function newDraft(): Draft {
  return {
    headerOld: null,
    headerNew: null,
    minus: null,
    plus: null,
    renameFrom: null,
    renameTo: null,
    added: false,
    deleted: false,
    binary: false,
    hunks: [],
    sawMarkers: false,
  }
}

function finishDraft(d: Draft): PatchFile {
  const renamed = d.renameFrom !== null && d.renameTo !== null
  const added = d.added || (d.minus?.devNull === true && !renamed)
  const deleted = d.deleted || (d.plus?.devNull === true && !renamed)
  let path: string
  let oldPath: string | null = null
  if (renamed) {
    path = d.renameTo as string
    oldPath = d.renameFrom
  } else if (deleted) {
    path = d.minus && !d.minus.devNull ? d.minus.path : (d.headerOld ?? d.headerNew ?? '')
  } else {
    path = d.plus && !d.plus.devNull ? d.plus.path : (d.headerNew ?? (d.minus && !d.minus.devNull ? d.minus.path : ''))
  }
  let additions = 0
  let deletions = 0
  for (const h of d.hunks) {
    for (const l of h.lines) {
      if (l.kind === 'add') additions++
      else if (l.kind === 'del') deletions++
    }
  }
  return {
    path,
    oldPath,
    status: renamed ? 'renamed' : added ? 'added' : deleted ? 'deleted' : 'modified',
    additions,
    deletions,
    binary: d.binary,
    hunks: d.hunks,
  }
}

export function parsePatchFiles(patch: string): PatchFile[] {
  if (typeof patch !== 'string' || patch === '') return []
  const lines = patch.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const files: PatchFile[] = []
  let cur: Draft | null = null
  let inBinaryPatch = false
  const flush = () => {
    if (cur) files.push(finishDraft(cur))
    cur = null
  }
  let i = 0
  while (i < lines.length) {
    const line = lines[i] as string
    if (line.startsWith('diff --git ')) {
      flush()
      cur = newDraft()
      inBinaryPatch = false
      const h = parseDiffGitHeader(line.slice('diff --git '.length))
      if (h) {
        cur.headerOld = stripPrefix(h.a)
        cur.headerNew = stripPrefix(h.b)
      }
      i++
      continue
    }
    if (inBinaryPatch) {
      i++
      continue
    }
    const hunk = HUNK_RE.exec(line)
    if (hunk) {
      if (!cur) cur = newDraft()
      const oldStart = Number(hunk[1])
      const oldLines = hunk[2] === undefined ? 1 : Number(hunk[2])
      const newStart = Number(hunk[3])
      const newLines = hunk[4] === undefined ? 1 : Number(hunk[4])
      const h: PatchHunk = { header: line, oldStart, oldLines, newStart, newLines, lines: [] }
      let oldNo = oldStart
      let newNo = newStart
      let oldRem = oldLines
      let newRem = newLines
      i++
      while (i < lines.length && (oldRem > 0 || newRem > 0)) {
        const l = lines[i] as string
        const c = l.charAt(0)
        if (c === '\\') {
          i++
          continue
        }
        if (c === '+' && newRem > 0) {
          h.lines.push({ kind: 'add', old: null, new: newNo++, text: l.slice(1) })
          newRem--
        } else if (c === '-' && oldRem > 0) {
          h.lines.push({ kind: 'del', old: oldNo++, new: null, text: l.slice(1) })
          oldRem--
        } else if ((c === ' ' || l === '') && oldRem > 0 && newRem > 0) {
          h.lines.push({ kind: 'ctx', old: oldNo++, new: newNo++, text: l.slice(1) })
          oldRem--
          newRem--
        } else {
          break
        }
        i++
      }
      while (i < lines.length && (lines[i] as string).startsWith('\\')) i++
      cur.hunks.push(h)
      continue
    }
    if (line.startsWith('--- ') && (cur === null || cur.hunks.length > 0 || cur.minus !== null)) {
      // Plain unified diff (no "diff --git" line): a "---" outside a hunk starts the next file.
      const next = lines[i + 1]
      if (next !== undefined && next.startsWith('+++ ')) {
        flush()
        cur = newDraft()
      }
    }
    if (cur) {
      if (line.startsWith('new file mode')) cur.added = true
      else if (line.startsWith('deleted file mode')) cur.deleted = true
      else if (line.startsWith('rename from ')) cur.renameFrom = maybeUnquote(line.slice('rename from '.length))
      else if (line.startsWith('rename to ')) cur.renameTo = maybeUnquote(line.slice('rename to '.length))
      else if (line.startsWith('copy to ')) cur.added = true
      else if (line.startsWith('Binary files ') && line.endsWith(' differ')) {
        cur.binary = true
        if (line.startsWith('Binary files /dev/null and ')) cur.added = true
        else if (line.endsWith(' and /dev/null differ')) cur.deleted = true
      } else if (line.startsWith('GIT binary patch')) {
        cur.binary = true
        inBinaryPatch = true
      } else if (line.startsWith('--- ') && cur.hunks.length === 0 && cur.minus === null) {
        cur.minus = markerPath(line.slice(4))
        cur.sawMarkers = true
      } else if (line.startsWith('+++ ') && cur.hunks.length === 0 && cur.plus === null) {
        cur.plus = markerPath(line.slice(4))
        cur.sawMarkers = true
      }
    }
    i++
  }
  flush()
  return files
}

// ---------------------------------------------------------------------------------------------
// validation

function describePaths(files: PatchFile[]): string {
  if (files.length === 0) return '(none)'
  const shown = files.slice(0, LISTED_PATHS_MAX).map((f) => f.path)
  const more = files.length - shown.length
  return more > 0 ? `${shown.join(', ')} ... and ${more} more` : shown.join(', ')
}

function sideRange(h: PatchHunk, side: 'new' | 'old'): { min: number; max: number } | null {
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  for (const l of h.lines) {
    const n = side === 'new' ? l.new : l.old
    if (n === null) continue
    if (n < min) min = n
    if (n > max) max = n
  }
  return max < min ? null : { min, max }
}

function noteFitsOneHunk(file: PatchFile, side: 'new' | 'old', start: number, end: number): boolean {
  for (const h of file.hunks) {
    const r = sideRange(h, side)
    if (r && start >= r.min && end <= r.max) return true
  }
  return false
}

export function validateReviewGuide(input: unknown): ReviewValidation {
  try {
    return validateInner(input)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, problems: [`review could not be validated: ${flat(msg, 200)}`] }
  }
}

function validateInner(input: unknown): ReviewValidation {
  const problems: string[] = []
  const add = (p: string) => {
    if (problems.length < PROBLEMS_MAX) problems.push(p)
    else if (problems.length === PROBLEMS_MAX) problems.push('more problems omitted')
  }
  if (!isRecord(input)) return { ok: false, problems: ['review must be a JSON object'] }

  if (input.kind !== REVIEW_KIND) add(`kind must be "${REVIEW_KIND}"`)
  if (input.version !== 1) add('version must be 1')

  const title = input.title
  if (typeof title !== 'string' || title.trim() === '' || title.length > TITLE_MAX) {
    add(`title must be a non-empty string of at most ${TITLE_MAX} characters`)
  }
  const optionalText = (key: 'intent' | 'base' | 'head', max: number): string | undefined => {
    const v = input[key]
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'string' || v.length > max) {
      add(`${key} must be a string of at most ${max} characters`)
      return undefined
    }
    return v
  }
  const intent = optionalText('intent', INTENT_MAX)
  const base = optionalText('base', REF_MAX)
  const head = optionalText('head', REF_MAX)

  // Patch first: cheap size check before any parsing.
  let patchFiles: PatchFile[] | null = null
  const patch = input.patch
  if (typeof patch !== 'string') {
    add('patch must be a string holding a unified diff')
  } else if (utf8Length(patch) > REVIEW_PATCH_MAX_BYTES) {
    add(`patch is larger than the limit of ${REVIEW_PATCH_MAX_BYTES} bytes (2 MiB)`)
  } else {
    patchFiles = parsePatchFiles(patch)
  }
  const byPath = new Map<string, PatchFile>()
  for (const f of patchFiles ?? []) if (!byPath.has(f.path)) byPath.set(f.path, f)

  const sections: ReviewSection[] = []
  const rawSections = input.sections
  if (!Array.isArray(rawSections) || rawSections.length < 1 || rawSections.length > REVIEW_MAX_SECTIONS) {
    add(
      Array.isArray(rawSections) && rawSections.length > REVIEW_MAX_SECTIONS
        ? `sections has ${rawSections.length} entries; at most ${REVIEW_MAX_SECTIONS} are allowed`
        : `sections must be an array of 1 to ${REVIEW_MAX_SECTIONS} sections (at least one section is required)`,
    )
  }
  const placed = new Map<string, number>()
  const list = Array.isArray(rawSections) ? rawSections.slice(0, REVIEW_MAX_SECTIONS) : []
  list.forEach((rawSection, si) => {
    const sp = `sections[${si}]`
    if (!isRecord(rawSection)) {
      add(`${sp} must be an object`)
      return
    }
    const sTitle = rawSection.title
    if (typeof sTitle !== 'string' || sTitle.trim() === '' || sTitle.length > SECTION_TITLE_MAX) {
      add(`${sp}.title must be a non-empty string of at most ${SECTION_TITLE_MAX} characters`)
    }
    const sSummary = rawSection.summary
    if (typeof sSummary !== 'string' || sSummary.length > SECTION_SUMMARY_MAX) {
      add(`${sp}.summary must be a string of at most ${SECTION_SUMMARY_MAX} characters`)
    }
    const files: ReviewFile[] = []
    const rawFiles = rawSection.files
    if (!Array.isArray(rawFiles)) {
      add(`${sp}.files must be an array`)
    } else if (rawFiles.length === 0) {
      add(`${sp} has no files: every section needs at least one file`)
    } else {
      rawFiles.forEach((rawFile, fi) => {
        const fp = `${sp}.files[${fi}]`
        if (!isRecord(rawFile)) {
          add(`${fp} must be an object`)
          return
        }
        const path = rawFile.path
        if (typeof path !== 'string' || path === '') {
          add(`${fp}.path must be a non-empty string`)
          return
        }
        const file: ReviewFile = { path }
        const fSummary = rawFile.summary
        if (fSummary !== undefined && fSummary !== null) {
          if (typeof fSummary !== 'string' || fSummary.length > FILE_SUMMARY_MAX) {
            add(`${fp}.summary must be a string of at most ${FILE_SUMMARY_MAX} characters`)
          } else {
            file.summary = fSummary
          }
        }
        const prior = placed.get(path)
        if (prior !== undefined) add(`${path} is placed twice (sections[${prior}] and sections[${si}])`)
        else placed.set(path, si)
        const patchFile = byPath.get(path)
        if (patchFiles !== null && !patchFile) {
          add(`not in the patch: ${path}. Files in the patch: ${describePaths(patchFiles)}`)
        }
        const rawNotes = rawFile.notes
        if (rawNotes !== undefined && rawNotes !== null) {
          if (!Array.isArray(rawNotes)) {
            add(`${fp}.notes must be an array`)
          } else if (rawNotes.length > NOTES_PER_FILE_MAX) {
            add(`${fp}.notes has ${rawNotes.length} entries; at most ${NOTES_PER_FILE_MAX} are allowed`)
          } else {
            const notes: ReviewNote[] = []
            rawNotes.forEach((rawNote, ni) => {
              const np = `${fp}.notes[${ni}]`
              if (!isRecord(rawNote)) {
                add(`${np} must be an object`)
                return
              }
              let ok = true
              const start = rawNote.start
              if (!isInt(start) || start < 1) {
                add(`${np}.start must be an integer >= 1`)
                ok = false
              }
              const end = rawNote.end
              if (end !== undefined && end !== null && (!isInt(end) || (isInt(start) && end < start))) {
                add(`${np}.end must be an integer >= start`)
                ok = false
              }
              const side = rawNote.side
              if (side !== undefined && side !== null && side !== 'new' && side !== 'old') {
                add(`${np}.side must be "new" or "old"`)
                ok = false
              }
              const text = rawNote.text
              if (typeof text !== 'string' || text === '' || text.length > NOTE_TEXT_MAX) {
                add(`${np}.text must be a non-empty string of at most ${NOTE_TEXT_MAX} characters`)
                ok = false
              }
              if (!ok) return
              const note: ReviewNote = { start: start as number, text: text as string }
              if (isInt(end)) note.end = end
              if (side === 'new' || side === 'old') note.side = side
              notes.push(note)
              if (patchFile) {
                const effSide = note.side ?? (patchFile.status === 'deleted' ? 'old' : 'new')
                const effEnd = note.end ?? note.start
                if (!noteFitsOneHunk(patchFile, effSide, note.start, effEnd)) {
                  add(
                    `${np}: lines ${note.start}-${effEnd} (${effSide}) are not inside one hunk of ${path}` +
                      (patchFile.binary ? ' (binary file)' : ''),
                  )
                }
              }
            })
            if (notes.length > 0) file.notes = notes
          }
        }
        files.push(file)
      })
    }
    sections.push({
      title: typeof sTitle === 'string' ? sTitle : '',
      summary: typeof sSummary === 'string' ? sSummary : '',
      files,
    })
  })

  if (problems.length > 0 || typeof patch !== 'string' || patchFiles === null || typeof title !== 'string') {
    return { ok: false, problems }
  }
  let additions = 0
  let deletions = 0
  const unplaced: string[] = []
  for (const f of patchFiles) {
    additions += f.additions
    deletions += f.deletions
    if (!placed.has(f.path)) unplaced.push(f.path)
  }
  const guide: ReviewGuide = { kind: REVIEW_KIND, version: 1, title, sections, patch }
  if (intent !== undefined) guide.intent = intent
  if (base !== undefined) guide.base = base
  if (head !== undefined) guide.head = head
  return {
    ok: true,
    guide,
    stats: { sections: sections.length, files: patchFiles.length, additions, deletions, unplaced },
  }
}

// ---------------------------------------------------------------------------------------------
// rendering

function fileLabel(f: PatchFile): string {
  const kind = f.binary
    ? 'binary'
    : f.status === 'renamed'
      ? `renamed from ${flat(f.oldPath ?? '', 200)}`
      : f.status
  return `${flat(f.path, 300)} (${kind}, +${f.additions} -${f.deletions})`
}

function hunkLines(f: PatchFile, cap: number): string[] {
  const out: string[] = []
  if (f.binary) return ['  (binary file, no text diff)']
  if (f.hunks.length === 0) return ['  (no text changes)']
  let width = 1
  for (const h of f.hunks) {
    for (const l of h.lines) {
      const n = Math.max(l.old ?? 0, l.new ?? 0)
      width = Math.max(width, String(n).length)
    }
  }
  const pad = (n: number | null): string => (n === null ? ' '.repeat(width) : String(n).padStart(width, ' '))
  let total = 0
  for (const h of f.hunks) total += 1 + h.lines.length
  let used = 0
  for (const h of f.hunks) {
    if (used >= cap) break
    out.push(`  ${flat(h.header, 200)}`)
    used++
    for (const l of h.lines) {
      if (used >= cap) break
      const marker = l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '
      out.push(`${pad(l.old)}|${pad(l.new)} ${marker}${clip(l.text, RENDER_LINE_TEXT_MAX)}`)
      used++
    }
  }
  if (used < total) out.push(`  ... ${total - used} more diff lines in ${flat(f.path, 200)}`)
  return out
}

function fitLines(lines: string[], maxChars: number, noun: string): string {
  if (maxChars <= 0) return ''
  const full = lines.join('\n')
  if (full.length <= maxChars) return full
  const reserve = `\n... output truncated: ${lines.length} ${noun} not shown`.length
  const out: string[] = []
  let size = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string
    const add = line.length + (out.length > 0 ? 1 : 0)
    if (size + add + reserve > maxChars) {
      const note = `... output truncated: ${lines.length - i} ${noun} not shown`
      const text = out.length > 0 ? `${out.join('\n')}\n${note}` : note
      return clip(text, maxChars)
    }
    out.push(line)
    size += add
  }
  return clip(full, maxChars)
}

const RENDER_CAPS = [Number.POSITIVE_INFINITY, 400, 150, 60, 20, 0]

function renderWithCaps(build: (cap: number) => string[], maxChars: number): string {
  if (maxChars <= 0) return ''
  for (const cap of RENDER_CAPS) {
    const lines = build(cap)
    let size = Math.max(0, lines.length - 1)
    for (const l of lines) size += l.length
    if (size <= maxChars) return lines.join('\n')
  }
  return fitLines(build(0), maxChars, 'lines')
}

export function renderPatchText(files: PatchFile[], maxChars: number): string {
  return renderWithCaps((cap) => {
    const out: string[] = []
    for (const f of files) {
      if (out.length > 0) out.push('')
      out.push(`=== ${fileLabel(f)} ===`)
      out.push(...hunkLines(f, cap))
    }
    return out
  }, maxChars)
}

export function renderReviewText(guide: ReviewGuide, maxChars: number): string {
  const files = parsePatchFiles(guide.patch)
  const byPath = new Map<string, PatchFile>()
  for (const f of files) if (!byPath.has(f.path)) byPath.set(f.path, f)
  const placed = new Set<string>()
  for (const s of guide.sections) for (const f of s.files) placed.add(f.path)
  const unplaced = files.filter((f) => !placed.has(f.path))
  let additions = 0
  let deletions = 0
  for (const f of files) {
    additions += f.additions
    deletions += f.deletions
  }
  return renderWithCaps((cap) => {
    const out: string[] = []
    out.push(`# ${flat(guide.title, 300)}`)
    if (guide.intent) out.push('', `Intent: ${guide.intent}`)
    if (guide.base || guide.head) {
      out.push(`Range: ${flat(guide.base ?? '?', 200)} .. ${flat(guide.head ?? '?', 200)}`)
    }
    out.push(`${guide.sections.length} sections, ${files.length} files, +${additions} -${deletions}`)
    guide.sections.forEach((section, si) => {
      out.push('', `## ${si + 1}. ${flat(section.title, 300)}`)
      if (section.summary) out.push(section.summary)
      for (const rf of section.files) {
        const pf = byPath.get(rf.path)
        out.push('')
        out.push(`### ${pf ? fileLabel(pf) : `${flat(rf.path, 300)} (not in the patch)`}`)
        if (rf.summary) out.push(rf.summary)
        for (const note of rf.notes ?? []) {
          const side = note.side ?? (pf?.status === 'deleted' ? 'old' : 'new')
          const range = note.end !== undefined && note.end !== note.start ? `${note.start}-${note.end}` : `${note.start}`
          out.push(`note (${side} ${range}): ${note.text}`)
        }
        if (pf) out.push(...hunkLines(pf, cap))
      }
    })
    if (unplaced.length > 0) {
      out.push('', '## Everything else')
      for (const pf of unplaced) {
        out.push('', `### ${fileLabel(pf)}`)
        out.push(...hunkLines(pf, cap))
      }
    }
    return out
  }, maxChars)
}
