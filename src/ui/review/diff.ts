// Unified diff parser and renderer for code artifacts and guided reviews.
// Pure parsing (dfParse, dfStats) is separated from DOM building (dfRenderFile) so the parser is unit-tested without a DOM.
// Module-private helpers use the `df` prefix (every UI module shares one script scope).
import { el } from '../dom.ts'
import { mdInlineNodes } from './markdown.ts'

export interface DfLine {
  readonly kind: 'ctx' | 'add' | 'del'
  readonly old: number | null
  readonly new: number | null
  readonly text: string
  /** True when the patch marks this line as the last one of a file that has no trailing newline. */
  readonly noEol?: boolean
}

export interface DfHunk {
  readonly header: string
  readonly oldStart: number
  readonly newStart: number
  readonly lines: readonly DfLine[]
}

export interface DfFile {
  /** The path after the change (the old path for a deleted file). Review anchors use this path. */
  readonly path: string
  /** The previous path for a rename or copy, else null. */
  readonly oldPath: string | null
  readonly additions: number
  readonly deletions: number
  readonly binary: boolean
  readonly hunks: readonly DfHunk[]
  readonly status?: 'added' | 'deleted' | 'renamed' | 'copied' | 'modified'
  /** Similarity percentage of a rename or copy, when the patch states it. */
  readonly similarity?: number
}

export interface DfRenderOptions {
  /** Called when a line number is clicked; `shift` extends a range from the previous click. */
  readonly onLineClick?: (info: { readonly file: string; readonly side: 'old' | 'new'; readonly line: number; readonly shift: boolean }) => void
  /** Author notes shown inline under their lines. */
  readonly notes?: readonly { readonly start: number; readonly end?: number; readonly side?: 'old' | 'new'; readonly text: string }[]
  /** Lines that already carry comments: marked in the gutter. */
  readonly marks?: readonly { readonly side: 'old' | 'new'; readonly start: number; readonly end: number; readonly label: string }[]
}

// ---------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------

type DfMutLine = { -readonly [K in keyof DfLine]: DfLine[K] }

interface DfBuilder {
  git: boolean
  hdrA: string | null
  hdrB: string | null
  oldFile: string | null
  newFile: string | null
  sawOldMarker: boolean
  renameFrom: string | null
  renameTo: string | null
  copyFrom: string | null
  copyTo: string | null
  newMode: boolean
  deletedMode: boolean
  similarity: number | undefined
  binary: boolean
  hunks: { header: string; oldStart: number; newStart: number; lines: DfMutLine[] }[]
}

const dfHunkRe = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const dfEscapes: Readonly<Record<string, number>> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, '\\': 92 }

/** Decodes a git C-style quoted path (`"a/caf\303\251"`), or returns the text unchanged when it is not quoted. */
function dfUnquote(raw: string): string {
  if (raw.length < 2 || raw[0] !== '"' || raw[raw.length - 1] !== '"') return raw
  const bytes: number[] = []
  const body = raw.slice(1, -1)
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i]!
    if (c !== '\\') {
      for (const b of new TextEncoder().encode(c)) bytes.push(b)
      continue
    }
    const next = body[i + 1]
    if (next === undefined) break
    if (next >= '0' && next <= '7') {
      let j = i + 1
      let value = 0
      while (j < body.length && j < i + 4 && body[j]! >= '0' && body[j]! <= '7') {
        value = value * 8 + (body.charCodeAt(j) - 48)
        j += 1
      }
      bytes.push(value & 0xff)
      i = j - 1
    } else {
      const code = dfEscapes[next]
      if (code !== undefined) bytes.push(code)
      else for (const b of new TextEncoder().encode(next)) bytes.push(b)
      i += 1
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes))
}

function dfQuotedEnd(s: string, from: number): number {
  for (let i = from + 1; i < s.length; i += 1) {
    if (s[i] === '\\') i += 1
    else if (s[i] === '"') return i + 1
  }
  return s.length
}

/** Splits the remainder of a `diff --git` line into its two paths (still carrying the `a/` and `b/` prefixes). */
function dfSplitGitHeader(rest: string): [string, string] | null {
  if (rest.startsWith('"')) {
    const end = dfQuotedEnd(rest, 0)
    const a = dfUnquote(rest.slice(0, end))
    const tail = rest.slice(end).trimStart()
    return tail === '' ? null : [a, dfUnquote(tail)]
  }
  const quotedB = rest.indexOf(' "')
  if (quotedB > 0) return [rest.slice(0, quotedB), dfUnquote(rest.slice(quotedB + 1))]
  const half = (rest.length - 1) / 2
  if (Number.isInteger(half) && rest[half] === ' ') {
    const a = rest.slice(0, half)
    const b = rest.slice(half + 1)
    if (a === b || a.slice(2) === b.slice(2)) return [a, b]
  }
  const at = rest.lastIndexOf(' b/')
  if (at > 0) return [rest.slice(0, at), rest.slice(at + 1)]
  const sp = rest.indexOf(' ')
  return sp > 0 ? [rest.slice(0, sp), rest.slice(sp + 1)] : null
}

function dfStripPrefix(path: string, prefix: 'a/' | 'b/'): string {
  return path.startsWith(prefix) ? path.slice(2) : path
}

/** A `---` or `+++` file name: drops a trailing timestamp, decodes quotes. `/dev/null` is kept as is. */
function dfMarkerPath(raw: string): string {
  let value = raw.trim()
  if (!value.startsWith('"')) {
    const tab = value.indexOf('\t')
    if (tab >= 0) value = value.slice(0, tab)
  }
  return dfUnquote(value)
}

function dfNewBuilder(git: boolean): DfBuilder {
  return {
    git,
    hdrA: null,
    hdrB: null,
    oldFile: null,
    newFile: null,
    sawOldMarker: false,
    renameFrom: null,
    renameTo: null,
    copyFrom: null,
    copyTo: null,
    newMode: false,
    deletedMode: false,
    similarity: undefined,
    binary: false,
    hunks: [],
  }
}

function dfFinish(b: DfBuilder): DfFile | null {
  const devNull = '/dev/null'
  const oldFile = b.oldFile === null ? null : dfStripPrefix(b.oldFile, 'a/')
  const newFile = b.newFile === null ? null : dfStripPrefix(b.newFile, 'b/')
  const hdrA = b.hdrA === null ? null : dfStripPrefix(b.hdrA, 'a/')
  const hdrB = b.hdrB === null ? null : dfStripPrefix(b.hdrB, 'b/')
  const renamed = b.renameFrom !== null || b.renameTo !== null
  const copied = b.copyFrom !== null || b.copyTo !== null
  let status: DfFile['status'] = 'modified'
  if (renamed) status = 'renamed'
  else if (copied) status = 'copied'
  else if (b.newMode || b.oldFile === devNull) status = 'added'
  else if (b.deletedMode || b.newFile === devNull) status = 'deleted'
  const live = (p: string | null): string | null => (p !== null && p !== devNull && p !== '' ? p : null)
  const path =
    (status === 'deleted' ? (live(oldFile) ?? live(hdrA)) : null) ??
    live(b.renameTo) ??
    live(b.copyTo) ??
    live(newFile) ??
    live(hdrB) ??
    live(oldFile) ??
    live(hdrA) ??
    ''
  if (path === '') return null
  const oldPath =
    status === 'renamed' || status === 'copied'
      ? (live(b.renameFrom) ?? live(b.copyFrom) ?? live(oldFile) ?? live(hdrA))
      : null
  let additions = 0
  let deletions = 0
  for (const hunk of b.hunks) {
    for (const line of hunk.lines) {
      if (line.kind === 'add') additions += 1
      else if (line.kind === 'del') deletions += 1
    }
  }
  return {
    path,
    oldPath: oldPath === path ? null : oldPath,
    additions,
    deletions,
    binary: b.binary,
    hunks: b.hunks,
    status,
    ...(b.similarity !== undefined ? { similarity: b.similarity } : {}),
  }
}

/** Parses a unified diff (git format) into files. Unparsable input yields an empty list. */
export function dfParse(patch: string): DfFile[] {
  const lines = patch.replace(/^﻿/, '').split('\n')
  const files: DfFile[] = []
  let cur: DfBuilder | null = null
  let hunk: DfBuilder['hunks'][number] | null = null
  let oldLeft = 0
  let newLeft = 0
  let oldNo = 0
  let newNo = 0
  let skipBinary = false

  const close = (): void => {
    if (cur !== null) {
      const file = dfFinish(cur)
      if (file !== null) files.push(file)
    }
    cur = null
    hunk = null
    oldLeft = 0
    newLeft = 0
    skipBinary = false
  }

  for (let idx = 0; idx < lines.length; idx += 1) {
    let line = lines[idx]!
    if (line.endsWith('\r')) line = line.slice(0, -1)

    if (hunk !== null && (oldLeft > 0 || newLeft > 0)) {
      const c = line[0]
      if (c === ' ' || (line === '' && oldLeft > 0 && newLeft > 0 && idx < lines.length - 1)) {
        hunk.lines.push({ kind: 'ctx', old: oldNo, new: newNo, text: line.slice(1) })
        oldNo += 1
        newNo += 1
        oldLeft = Math.max(0, oldLeft - 1)
        newLeft = Math.max(0, newLeft - 1)
        continue
      }
      if (c === '-') {
        hunk.lines.push({ kind: 'del', old: oldNo, new: null, text: line.slice(1) })
        oldNo += 1
        oldLeft = Math.max(0, oldLeft - 1)
        continue
      }
      if (c === '+') {
        hunk.lines.push({ kind: 'add', old: null, new: newNo, text: line.slice(1) })
        newNo += 1
        newLeft = Math.max(0, newLeft - 1)
        continue
      }
      if (c === '\\') {
        const last = hunk.lines[hunk.lines.length - 1]
        if (last !== undefined) last.noEol = true
        continue
      }
      // Anything else ends a hunk whose declared counts were wrong.
      hunk = null
      oldLeft = 0
      newLeft = 0
    } else if (hunk !== null && line.startsWith('\\')) {
      const last = hunk.lines[hunk.lines.length - 1]
      if (last !== undefined) last.noEol = true
      continue
    }

    if (line.startsWith('diff --git ')) {
      close()
      cur = dfNewBuilder(true)
      const pair = dfSplitGitHeader(line.slice('diff --git '.length))
      if (pair !== null) {
        cur.hdrA = pair[0]
        cur.hdrB = pair[1]
      }
      continue
    }
    if (skipBinary) continue

    if (line.startsWith('--- ') && (lines[idx + 1] ?? '').startsWith('+++ ')) {
      if (cur === null || cur.hunks.length > 0 || cur.sawOldMarker) {
        close()
        cur = dfNewBuilder(false)
      }
      cur.oldFile = dfMarkerPath(line.slice(4))
      cur.sawOldMarker = true
      continue
    }
    if (cur === null) continue

    if (line.startsWith('+++ ') && cur.sawOldMarker && cur.newFile === null && cur.hunks.length === 0) {
      cur.newFile = dfMarkerPath(line.slice(4))
      continue
    }
    const hm = dfHunkRe.exec(line)
    if (hm !== null) {
      oldNo = Number.parseInt(hm[1]!, 10)
      newNo = Number.parseInt(hm[3]!, 10)
      oldLeft = hm[2] === undefined ? 1 : Number.parseInt(hm[2], 10)
      newLeft = hm[4] === undefined ? 1 : Number.parseInt(hm[4], 10)
      hunk = { header: line.trim(), oldStart: oldNo, newStart: newNo, lines: [] }
      cur.hunks.push(hunk)
      continue
    }
    if (!cur.git) continue
    if (line.startsWith('new file mode')) cur.newMode = true
    else if (line.startsWith('deleted file mode')) cur.deletedMode = true
    else if (line.startsWith('rename from ')) cur.renameFrom = dfUnquote(line.slice('rename from '.length))
    else if (line.startsWith('rename to ')) cur.renameTo = dfUnquote(line.slice('rename to '.length))
    else if (line.startsWith('copy from ')) cur.copyFrom = dfUnquote(line.slice('copy from '.length))
    else if (line.startsWith('copy to ')) cur.copyTo = dfUnquote(line.slice('copy to '.length))
    else if (line.startsWith('similarity index ')) {
      const pct = Number.parseInt(line.slice('similarity index '.length), 10)
      if (Number.isFinite(pct)) cur.similarity = pct
    } else if (line.startsWith('Binary files ') && line.endsWith(' differ')) cur.binary = true
    else if (line.startsWith('GIT binary patch')) {
      cur.binary = true
      skipBinary = true
    }
  }
  close()
  return files
}

/** Totals over parsed files. */
export function dfStats(files: readonly DfFile[]): { files: number; additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const file of files) {
    additions += file.additions
    deletions += file.deletions
  }
  return { files: files.length, additions, deletions }
}

// ---------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------

type DfNote = NonNullable<DfRenderOptions['notes']>[number]

const dfStatusLabel: Readonly<Record<string, string>> = { added: 'Added', deleted: 'Deleted', renamed: 'Renamed', copied: 'Copied' }

function dfNoteRange(note: DfNote): string {
  const end = note.end ?? note.start
  return end > note.start ? `lines ${note.start}-${end}` : `line ${note.start}`
}

function dfNoteRow(note: DfNote, orphan: boolean): HTMLElement {
  const tag = orphan ? `Note on ${dfNoteRange(note)} (${note.side ?? 'new'})` : `Note on ${dfNoteRange(note)}`
  const body = el('div', { className: 'sb-df-note' }, el('div', { className: 'sb-df-note-tag' }, tag))
  const text = el('div', { className: 'sb-df-note-text' })
  text.appendChild(mdInlineNodes(note.text))
  body.appendChild(text)
  return el('tr', { className: 'sb-df-note-row' }, el('td', { colspan: 4 }, body))
}

function dfNumCell(file: string, side: 'old' | 'new', num: number | null, labels: readonly string[] | undefined): HTMLElement {
  const cls = `sb-df-num sb-df-num-${side}`
  if (num === null) return el('td', { className: `${cls} sb-df-num-empty` })
  const button = el(
    'button',
    {
      type: 'button',
      className: labels === undefined ? 'sb-ln' : 'sb-ln sb-has-comment',
      'data-file': file,
      'data-side': side,
      'data-line': num,
      'aria-label': `Comment on ${side} line ${num}`,
      title: labels === undefined ? null : labels.join('\n'),
    },
    String(num),
  )
  return el('td', { className: cls }, button)
}

function dfLineMap<T>(entries: readonly { readonly key: string; readonly value: T }[]): Map<string, T[]> {
  const map = new Map<string, T[]>()
  for (const entry of entries) {
    const list = map.get(entry.key)
    if (list === undefined) map.set(entry.key, [entry.value])
    else list.push(entry.value)
  }
  return map
}

/** Renders one file as a table; gutter cells carry `data-file`, `data-side` and `data-line`. */
export function dfRenderFile(file: DfFile, opts: DfRenderOptions = {}): HTMLElement {
  const section = el('section', { className: 'sb-df-file', 'data-file': file.path })
  const status = file.status ?? 'modified'
  const head = el('div', { className: 'sb-df-head' })
  const statusLabel = dfStatusLabel[status]
  if (statusLabel !== undefined) head.appendChild(el('span', { className: `sb-df-status sb-df-status-${status}` }, statusLabel))
  const pathText = file.oldPath !== null && file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path
  head.appendChild(el('span', { className: 'sb-df-path', title: pathText }, pathText))
  head.appendChild(
    el('span', { className: 'sb-df-stat' }, el('span', { className: 'sb-df-add' }, `+${file.additions}`), ' ', el('span', { className: 'sb-df-del' }, `−${file.deletions}`)),
  )
  section.appendChild(head)

  if (file.binary) {
    section.appendChild(el('p', { className: 'sb-df-empty' }, 'Binary file not shown.'))
    return section
  }
  if (file.hunks.length === 0) {
    section.appendChild(el('p', { className: 'sb-df-empty' }, status === 'renamed' || status === 'copied' ? 'Moved without content changes.' : 'No content changes.'))
    return section
  }

  const marks = dfLineMap(
    (opts.marks ?? []).flatMap((mark) => {
      const out: { key: string; value: string }[] = []
      const stop = Math.min(mark.end, mark.start + 2000)
      for (let ln = mark.start; ln <= stop; ln += 1) out.push({ key: `${mark.side}:${ln}`, value: mark.label })
      return out
    }),
  )
  const notes = dfLineMap((opts.notes ?? []).map((note) => ({ key: `${note.side ?? 'new'}:${note.end ?? note.start}`, value: note })))
  const placed = new Set<DfNote>()

  const body = el('tbody', {})
  for (const hunk of file.hunks) {
    body.appendChild(el('tr', { className: 'sb-df-hunkrow' }, el('td', { className: 'sb-df-hunk', colspan: 4 }, hunk.header)))
    for (const line of hunk.lines) {
      const oldMarks = line.old === null ? undefined : marks.get(`old:${line.old}`)
      const newMarks = line.new === null ? undefined : marks.get(`new:${line.new}`)
      const commented = oldMarks !== undefined || newMarks !== undefined
      const code = el('td', { className: 'sb-df-code' }, el('span', { className: 'sb-df-text' }, line.text))
      if (line.noEol === true) code.appendChild(el('span', { className: 'sb-df-noeol' }, 'No newline at end of file'))
      body.appendChild(
        el(
          'tr',
          { className: `sb-df-row sb-df-${line.kind}${commented ? ' sb-df-commented' : ''}` },
          dfNumCell(file.path, 'old', line.old, oldMarks),
          dfNumCell(file.path, 'new', line.new, newMarks),
          el('td', { className: 'sb-df-sign', 'aria-hidden': 'true' }, line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '),
          code,
        ),
      )
      const here = [
        ...(line.old === null ? [] : (notes.get(`old:${line.old}`) ?? [])),
        ...(line.new === null ? [] : (notes.get(`new:${line.new}`) ?? [])),
      ]
      for (const note of here) {
        if (placed.has(note)) continue
        placed.add(note)
        body.appendChild(dfNoteRow(note, false))
      }
    }
  }
  for (const note of opts.notes ?? []) {
    if (!placed.has(note)) body.appendChild(dfNoteRow(note, true))
  }

  const table = el('table', { className: 'sb-df' }, body)
  if (opts.onLineClick !== undefined) {
    const onLineClick = opts.onLineClick
    table.addEventListener('click', (ev) => {
      const target = ev.target
      if (!(target instanceof Element)) return
      const button = target.closest('button.sb-ln')
      if (button === null || !table.contains(button)) return
      const side = button.getAttribute('data-side')
      const line = Number.parseInt(button.getAttribute('data-line') ?? '', 10)
      if ((side !== 'old' && side !== 'new') || !Number.isFinite(line)) return
      onLineClick({ file: file.path, side, line, shift: (ev as MouseEvent).shiftKey })
    })
  }
  section.appendChild(el('div', { className: 'sb-df-scroll' }, table))
  return section
}
