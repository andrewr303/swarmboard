// Safe Markdown renderer for artifacts: source text -> DOM nodes, never HTML strings.
// Pure parsing (mdParse, mdInline) is separated from DOM building (mdRender, mdRenderSource) so the parser is unit-tested without a DOM.
// Module-private helpers use the `md` prefix (every UI module shares one script scope).
import { el, isSafeHttpUrl } from '../dom.ts'

export interface MdRenderOptions {
  /** Renders a fenced block (for example mermaid or dot); return null to fall back to a code block. */
  readonly renderFence?: (lang: string, code: string, line: number, end: number) => HTMLElement | SVGElement | null
  /** Resolves an image reference to a same-origin URL; return null to show the alt text instead. */
  readonly imageUrl?: (ref: string) => string | null
}

export interface MdTableRow {
  readonly line: number
  readonly cells: readonly string[]
}

export interface MdTable {
  readonly align: readonly ('left' | 'right' | 'center' | null)[]
  readonly head: readonly string[]
  readonly rows: readonly MdTableRow[]
}

export interface MdListItem {
  /** 1-based first and last source line of the item, nested content included. */
  readonly line: number
  readonly end: number
  /** null for a plain item, true or false for a task-list item. */
  readonly checked: boolean | null
  readonly blocks: readonly MdBlock[]
}

export interface MdList {
  readonly ordered: boolean
  readonly start: number
  /** True when items are separated by blank lines (renders with paragraph spacing). */
  readonly loose: boolean
  readonly items: readonly MdListItem[]
}

export interface MdBlock {
  readonly kind: 'heading' | 'paragraph' | 'list' | 'code' | 'quote' | 'table' | 'hr'
  /** 1-based first and last source line of the block. */
  readonly line: number
  readonly end: number
  readonly level?: number
  readonly lang?: string
  readonly text: string
  /** Code blocks: the body lines, one per source line after the opening fence. */
  readonly lines?: readonly string[]
  /** Block quotes: the parsed inner blocks (line numbers are absolute source lines). */
  readonly children?: readonly MdBlock[]
  /** Lists: the parsed items (line numbers are absolute source lines). */
  readonly list?: MdList
  /** Tables: header, alignment and rows. */
  readonly table?: MdTable
}

export type MdInline =
  | { readonly t: 'text'; readonly v: string }
  | { readonly t: 'code'; readonly v: string }
  | { readonly t: 'br' }
  | { readonly t: 'strong' | 'em' | 'del'; readonly c: readonly MdInline[] }
  | { readonly t: 'link'; readonly href: string; readonly title: string | null; readonly c: readonly MdInline[] }
  | { readonly t: 'image'; readonly ref: string; readonly alt: string; readonly title: string | null }

export interface MdSourceOptions {
  /** Called when a line-number button is clicked; `shift` extends a range from the previous click. */
  readonly onLineClick?: (info: { readonly line: number; readonly shift: boolean }) => void
  /** Lines that already carry comments: marked in the gutter. */
  readonly marks?: readonly { readonly start: number; readonly end: number; readonly label: string }[]
}

// ---------------------------------------------------------------------------------------------
// Block parsing
// ---------------------------------------------------------------------------------------------

const mdMaxDepth = 12
const mdInlineMax = 20000
const mdFenceOpenRe = /^( {0,3})(`{3,}|~{3,})[ \t]*([^\n]*)$/
const mdAtxRe = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/
const mdHrRe = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const mdMarkerRe = /^( {0,3})([-+*]|\d{1,9}[.)])(?:([ \t]+)(.*))?$/
const mdTaskRe = /^\[([ xX])\](?:[ \t]+|$)/
const mdQuoteRe = /^ {0,3}> ?/
const mdSetextRe = /^ {0,3}(=+|-+)[ \t]*$/
const mdDelimCellRe = /^:?-+:?$/
const mdPunctRe = /[!-/:-@[-`{-~\p{P}\p{S}]/u
const mdAsciiPunctRe = /[!-/:-@[-`{-~]/

function mdIsBlank(line: string): boolean {
  return line.trim() === ''
}

function mdIndentOf(line: string): number {
  let col = 0
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]
    if (c === ' ') col += 1
    else if (c === '\t') col += 4 - (col % 4)
    else break
  }
  return col
}

/** Removes up to `n` columns of leading whitespace. */
function mdStripIndent(line: string, n: number): string {
  let col = 0
  let i = 0
  while (i < line.length && col < n) {
    const c = line[i]
    if (c === ' ') {
      col += 1
      i += 1
    } else if (c === '\t') {
      const w = 4 - (col % 4)
      if (col + w > n) return ' '.repeat(col + w - n) + line.slice(i + 1)
      col += w
      i += 1
    } else break
  }
  return line.slice(i)
}

function mdIsHr(line: string): boolean {
  return mdHrRe.test(line)
}

interface MdMarker {
  readonly indent: number
  readonly ordered: boolean
  readonly num: number
  /** Columns from the line start to the item content. */
  readonly contentIndent: number
  readonly rest: string
}

function mdMarker(line: string): MdMarker | null {
  if (mdIsHr(line)) return null
  const m = mdMarkerRe.exec(line)
  if (m === null) return null
  const indent = m[1]!.length
  const mark = m[2]!
  const ordered = mark.length > 0 && mark[0]! >= '0' && mark[0]! <= '9'
  const ws = m[3] ?? ''
  let rest = m[4] ?? ''
  let width = mark.length + 1
  if (ws.length > 0) {
    const wsCols = ws.replace(/\t/g, '    ').length
    if (wsCols >= 5) rest = ' '.repeat(wsCols - 1) + rest
    else width = mark.length + wsCols
  }
  return { indent, ordered, num: ordered ? Number.parseInt(mark, 10) : 0, contentIndent: indent + width, rest }
}

function mdIsBlockStart(line: string, nest: boolean): boolean {
  if (mdAtxRe.test(line) || mdIsHr(line)) return true
  const f = mdFenceOpenRe.exec(line)
  if (f !== null && !(f[2]![0] === '`' && f[3]!.includes('`'))) return true
  if (!nest) return false
  if (mdQuoteRe.test(line)) return true
  const mk = mdMarker(line)
  if (mk !== null && mk.rest.trim() !== '' && (!mk.ordered || mk.num === 1)) return true
  return false
}

function mdFenceCloses(line: string, ch: string, len: number): boolean {
  const s = line.replace(/^ {0,3}/, '')
  let k = 0
  while (k < s.length && s[k] === ch) k += 1
  return k >= len && s.slice(k).trim() === ''
}

function mdSplitRow(line: string): string[] {
  let s = line.trim()
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
  const cells: string[] = []
  let cur = ''
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i]!
    if (c === '\\' && s[i + 1] === '|') {
      cur += '|'
      i += 1
    } else if (c === '|') {
      cells.push(cur.trim())
      cur = ''
    } else cur += c
  }
  cells.push(cur.trim())
  return cells
}

function mdDelimRow(line: string): ('left' | 'right' | 'center' | null)[] | null {
  if (!line.includes('|')) return null
  const cells = mdSplitRow(line)
  const align: ('left' | 'right' | 'center' | null)[] = []
  for (const cell of cells) {
    if (!mdDelimCellRe.test(cell)) return null
    const l = cell.startsWith(':')
    const r = cell.endsWith(':')
    align.push(l && r ? 'center' : r ? 'right' : l ? 'left' : null)
  }
  return align
}

function mdIsTableStart(lines: readonly string[], i: number): boolean {
  const head = lines[i]
  const delim = lines[i + 1]
  if (head === undefined || delim === undefined || !head.includes('|')) return false
  const align = mdDelimRow(delim)
  return align !== null && mdSplitRow(head).length === align.length
}

interface MdListResult {
  readonly list: MdList
  /** Index just after the last line the list consumed. */
  readonly next: number
  /** 1-based absolute line of the list's last line. */
  readonly endLine: number
}

function mdParseListAt(lines: readonly string[], start: number, offset: number, depth: number): MdListResult {
  const first = mdMarker(lines[start]!)!
  const items: MdListItem[] = []
  let loose = false
  let i = start
  let next = start + 1
  let endLine = offset + start + 1
  while (i < lines.length) {
    const m = mdMarker(lines[i]!)
    if (m === null || m.ordered !== first.ordered) break
    const body: string[] = [m.rest]
    let hasGap = false
    let j = i + 1
    while (j < lines.length) {
      const l = lines[j]!
      if (mdIsBlank(l)) {
        let k = j + 1
        while (k < lines.length && mdIsBlank(lines[k]!)) k += 1
        if (k >= lines.length) break
        if (mdIndentOf(lines[k]!) >= m.contentIndent) {
          for (let b = j; b < k; b += 1) body.push('')
          hasGap = true
          j = k
          continue
        }
        break
      }
      const ind = mdIndentOf(l)
      if (ind >= m.contentIndent) {
        body.push(mdStripIndent(l, m.contentIndent))
        j += 1
        continue
      }
      const sibling = mdMarker(l)
      if (sibling !== null) {
        if (ind >= m.indent + 2) {
          // Under-indented nested marker ("1. a" then "  - b"): treat as nested.
          body.push(mdStripIndent(l, ind))
          j += 1
          continue
        }
        break
      }
      const prev = body[body.length - 1]!
      if (prev.trim() !== '' && !mdIsBlockStart(l, true)) {
        body.push(l.trimStart())
        j += 1
        continue
      }
      break
    }
    let checked: boolean | null = null
    const task = mdTaskRe.exec(body[0]!)
    if (task !== null) {
      checked = task[1] !== ' '
      body[0] = body[0]!.slice(task[0].length)
    }
    if (hasGap) loose = true
    items.push({
      line: offset + i + 1,
      end: offset + i + body.length,
      checked,
      blocks: mdBlocks(body, offset + i, depth + 1),
    })
    endLine = offset + i + body.length
    next = i + body.length
    i = next
    // Another sibling item, possibly after blank lines.
    let k = i
    while (k < lines.length && mdIsBlank(lines[k]!)) k += 1
    if (k >= lines.length) break
    const sm = mdMarker(lines[k]!)
    if (sm === null || sm.ordered !== first.ordered || mdIndentOf(lines[k]!) >= m.contentIndent) break
    if (k > i) loose = true
    i = k
  }
  return { list: { ordered: first.ordered, start: first.ordered ? first.num : 1, loose, items }, next, endLine }
}

function mdBlocks(lines: readonly string[], offset: number, depth: number): MdBlock[] {
  const out: MdBlock[] = []
  const nest = depth < mdMaxDepth
  const n = lines.length
  let i = 0
  while (i < n) {
    const raw = lines[i]!
    if (mdIsBlank(raw)) {
      i += 1
      continue
    }

    const fence = mdFenceOpenRe.exec(raw)
    if (fence !== null && !(fence[2]![0] === '`' && fence[3]!.includes('`'))) {
      const indent = fence[1]!.length
      const ch = fence[2]![0]!
      const len = fence[2]!.length
      const lang = (fence[3]!.trim().split(/\s+/)[0] ?? '').trim()
      const body: string[] = []
      let j = i + 1
      let closed = false
      while (j < n) {
        const l = lines[j]!
        if (mdFenceCloses(l, ch, len)) {
          closed = true
          break
        }
        body.push(mdStripIndent(l, indent))
        j += 1
      }
      const lastIdx = closed ? j : j - 1
      out.push({
        kind: 'code',
        line: offset + i + 1,
        end: offset + lastIdx + 1,
        ...(lang !== '' ? { lang } : {}),
        text: body.join('\n'),
        lines: body,
      })
      i = lastIdx + 1
      continue
    }

    const atx = mdAtxRe.exec(raw)
    if (atx !== null) {
      out.push({ kind: 'heading', line: offset + i + 1, end: offset + i + 1, level: atx[1]!.length, text: (atx[2] ?? '').trim() })
      i += 1
      continue
    }

    if (mdIsHr(raw)) {
      out.push({ kind: 'hr', line: offset + i + 1, end: offset + i + 1, text: '' })
      i += 1
      continue
    }

    if (nest && mdQuoteRe.test(raw)) {
      const inner: string[] = []
      let j = i
      while (j < n) {
        const l = lines[j]!
        if (mdIsBlank(l)) break
        if (mdQuoteRe.test(l)) inner.push(l.replace(mdQuoteRe, ''))
        else if (mdIsBlockStart(l, true) || mdIsTableStart(lines, j)) break
        else inner.push(l.trimStart())
        j += 1
      }
      out.push({
        kind: 'quote',
        line: offset + i + 1,
        end: offset + j,
        text: inner.join('\n'),
        children: mdBlocks(inner, offset + i, depth + 1),
      })
      i = j
      continue
    }

    if (nest && mdMarker(raw) !== null) {
      const r = mdParseListAt(lines, i, offset, depth)
      out.push({
        kind: 'list',
        line: offset + i + 1,
        end: r.endLine,
        text: lines.slice(i, r.next).join('\n'),
        list: r.list,
      })
      i = r.next
      continue
    }

    if (mdIsTableStart(lines, i)) {
      const align = mdDelimRow(lines[i + 1]!)!
      const head = mdSplitRow(raw)
      const rows: MdTableRow[] = []
      let j = i + 2
      while (j < n && !mdIsBlank(lines[j]!) && !mdIsBlockStart(lines[j]!, nest)) {
        const cells = mdSplitRow(lines[j]!)
        while (cells.length < head.length) cells.push('')
        rows.push({ line: offset + j + 1, cells: cells.slice(0, head.length) })
        j += 1
      }
      out.push({
        kind: 'table',
        line: offset + i + 1,
        end: offset + j,
        text: lines.slice(i, j).join('\n'),
        table: { align, head, rows },
      })
      i = j
      continue
    }

    // Paragraph (or a setext heading when an underline follows its lines).
    const start = i
    let level = 0
    i += 1
    while (i < n) {
      const l = lines[i]!
      if (mdIsBlank(l)) break
      const setext = mdSetextRe.exec(l)
      if (setext !== null) {
        level = setext[1]![0] === '=' ? 1 : 2
        i += 1
        break
      }
      if (mdIsBlockStart(l, nest) || mdIsTableStart(lines, i)) break
      i += 1
    }
    if (level > 0) {
      const text = lines
        .slice(start, i - 1)
        .map((l) => l.trim())
        .join(' ')
      out.push({ kind: 'heading', line: offset + start + 1, end: offset + i, level, text })
    } else {
      const text = lines
        .slice(start, i)
        .map((l) => l.trimStart())
        .join('\n')
        .replace(/[ \t]+$/, '')
      out.push({ kind: 'paragraph', line: offset + start + 1, end: offset + i, text })
    }
  }
  return out
}

/** Splits Markdown into top-level blocks with their 1-based source line ranges; lists, quotes and tables carry their parsed structure. */
export function mdParse(source: string): MdBlock[] {
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/)
  return mdBlocks(lines, 0, 0)
}

// ---------------------------------------------------------------------------------------------
// Inline parsing
// ---------------------------------------------------------------------------------------------

interface MdDelim {
  t: 'dl'
  ch: string
  n: number
  orig: number
  open: boolean
  close: boolean
}

type MdNode = MdInline | MdDelim

function mdFlat(nodes: readonly MdNode[]): MdInline[] {
  const out: MdInline[] = []
  for (const node of nodes) {
    let item: MdInline | null
    if (node.t === 'dl') item = node.n > 0 ? { t: 'text', v: node.ch.repeat(node.n) } : null
    else item = node
    if (item === null) continue
    const last = out[out.length - 1]
    if (item.t === 'text' && last !== undefined && last.t === 'text') out[out.length - 1] = { t: 'text', v: last.v + item.v }
    else out.push(item)
  }
  return out
}

function mdEmphasis(nodes: MdNode[]): void {
  for (let ci = 0; ci < nodes.length; ci += 1) {
    const closer = nodes[ci]!
    if (closer.t !== 'dl' || !closer.close || closer.n === 0) continue
    let found = -1
    for (let oi = ci - 1; oi >= 0; oi -= 1) {
      const o = nodes[oi]!
      if (o.t !== 'dl' || !o.open || o.ch !== closer.ch || o.n === 0) continue
      if (closer.ch !== '~' && (o.close || closer.open) && (o.orig + closer.orig) % 3 === 0 && !(o.orig % 3 === 0 && closer.orig % 3 === 0)) continue
      found = oi
      break
    }
    if (found < 0) continue
    const opener = nodes[found] as MdDelim
    const use = closer.ch === '~' ? 2 : opener.n >= 2 && closer.n >= 2 ? 2 : 1
    const inner = mdFlat(nodes.slice(found + 1, ci))
    const wrapper: MdInline = { t: closer.ch === '~' ? 'del' : use === 2 ? 'strong' : 'em', c: inner }
    opener.n -= use
    closer.n -= use
    nodes.splice(found + 1, ci - found - 1, wrapper)
    ci = found + 1
  }
}

function mdFindClose(text: string, open: number): number {
  let depth = 1
  const limit = Math.min(text.length, open + 2000)
  for (let k = open + 1; k < limit; k += 1) {
    const c = text[k]
    if (c === '\\') k += 1
    else if (c === '[') depth += 1
    else if (c === ']') {
      depth -= 1
      if (depth === 0) return k
    }
  }
  return -1
}

interface MdDest {
  readonly href: string
  readonly title: string | null
  readonly next: number
}

function mdParseDest(text: string, p: number): MdDest | null {
  const n = text.length
  let k = p + 1
  while (k < n && /[ \t\n]/.test(text[k]!)) k += 1
  let href: string
  if (text[k] === '<') {
    const end = text.indexOf('>', k)
    if (end < 0) return null
    href = text.slice(k + 1, end)
    if (href.includes('\n') || href.includes('<')) return null
    k = end + 1
  } else {
    const begin = k
    let depth = 0
    while (k < n && k - begin < 2000) {
      const c = text[k]!
      if (c === '\\' && k + 1 < n) {
        k += 2
        continue
      }
      if (/\s/.test(c)) break
      if (c === '(') depth += 1
      else if (c === ')') {
        if (depth === 0) break
        depth -= 1
      }
      k += 1
    }
    if (depth !== 0) return null
    href = text.slice(begin, k)
  }
  while (k < n && /[ \t\n]/.test(text[k]!)) k += 1
  let title: string | null = null
  const q = text[k]
  if (q === '"' || q === "'" || q === '(') {
    const closeCh = q === '(' ? ')' : q
    let e = k + 1
    while (e < n && e - k < 500 && text[e] !== closeCh) {
      if (text[e] === '\\') e += 1
      e += 1
    }
    if (text[e] !== closeCh) return null
    title = text.slice(k + 1, e).replace(/\\([!-/:-@[-`{-~])/g, '$1')
    k = e + 1
    while (k < n && /[ \t\n]/.test(text[k]!)) k += 1
  }
  if (text[k] !== ')') return null
  return { href: href.replace(/\\([!-/:-@[-`{-~])/g, '$1'), title, next: k + 1 }
}

function mdFlatText(tokens: readonly MdInline[]): string {
  let out = ''
  for (const tok of tokens) {
    if (tok.t === 'text' || tok.t === 'code') out += tok.v
    else if (tok.t === 'br') out += ' '
    else if (tok.t === 'image') out += tok.alt
    else out += mdFlatText(tok.c)
  }
  return out
}

function mdTryLink(text: string, open: number, image: boolean): { nodes: MdInline[]; next: number } | null {
  const close = mdFindClose(text, open)
  if (close < 0 || text[close + 1] !== '(') return null
  const dest = mdParseDest(text, close + 1)
  if (dest === null) return null
  const label = text.slice(open + 1, close)
  const kids = mdScan(label, false)
  if (image) return { nodes: [{ t: 'image', ref: dest.href.trim(), alt: mdFlatText(kids), title: dest.title }], next: dest.next }
  const href = dest.href.trim()
  // Unsafe or non-http(s) destinations drop the link and keep its label as plain content.
  if (!isSafeHttpUrl(href)) return { nodes: kids, next: dest.next }
  return { nodes: [{ t: 'link', href, title: dest.title, c: kids.length > 0 ? kids : [{ t: 'text', v: href }] }], next: dest.next }
}

function mdTrimUrl(raw: string): string {
  let url = raw
  for (;;) {
    const last = url[url.length - 1]
    if (last === undefined) return url
    if (/[?!.,:;*_~'"]/.test(last)) {
      url = url.slice(0, -1)
    } else if (last === ')' || last === ']') {
      const openCh = last === ')' ? '(' : '['
      const opens = url.split(openCh).length - 1
      const closes = url.split(last).length - 1
      if (closes > opens) url = url.slice(0, -1)
      else return url
    } else return url
  }
}

function mdScan(text: string, allowLinks: boolean): MdInline[] {
  const nodes: MdNode[] = []
  const n = text.length
  const noTicks = new Set<number>()
  let buf = ''
  let i = 0
  const flush = (): void => {
    if (buf !== '') {
      nodes.push({ t: 'text', v: buf })
      buf = ''
    }
  }
  while (i < n) {
    const c = text[i]!
    if (c === '\\') {
      const next = text[i + 1]
      if (next === '\n') {
        buf = buf.replace(/ +$/, '')
        flush()
        nodes.push({ t: 'br' })
        i += 2
      } else if (next !== undefined && mdAsciiPunctRe.test(next)) {
        buf += next
        i += 2
      } else {
        buf += '\\'
        i += 1
      }
    } else if (c === '\n') {
      if (/ {2,}$/.test(buf)) {
        buf = buf.replace(/ +$/, '')
        flush()
        nodes.push({ t: 'br' })
      } else {
        buf = `${buf.replace(/ +$/, '')}\n`
      }
      i += 1
      while (text[i] === ' ') i += 1
    } else if (c === '`') {
      let k = i
      while (k < n && text[k] === '`') k += 1
      const run = k - i
      let found = -1
      if (!noTicks.has(run)) {
        let j = k
        while (j < n) {
          const at = text.indexOf('`', j)
          if (at < 0) break
          let m = at
          while (m < n && text[m] === '`') m += 1
          if (m - at === run) {
            found = at
            break
          }
          j = m
        }
        if (found < 0) noTicks.add(run)
      }
      if (found < 0) {
        buf += '`'.repeat(run)
        i = k
      } else {
        let code = text.slice(k, found).replace(/\n/g, ' ')
        if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim() !== '') code = code.slice(1, -1)
        flush()
        nodes.push({ t: 'code', v: code })
        i = found + run
      }
    } else if (c === '!' && text[i + 1] === '[') {
      const r = mdTryLink(text, i + 1, true)
      if (r === null) {
        buf += '!'
        i += 1
      } else {
        flush()
        nodes.push(...r.nodes)
        i = r.next
      }
    } else if (c === '[' && allowLinks) {
      const r = mdTryLink(text, i, false)
      if (r === null) {
        buf += '['
        i += 1
      } else {
        flush()
        nodes.push(...r.nodes)
        i = r.next
      }
    } else if (c === '<') {
      const m = /<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*)>/y
      m.lastIndex = i
      const hit = m.exec(text)
      if (hit === null) {
        buf += '<'
        i += 1
      } else {
        const url = hit[1]!
        if (allowLinks && isSafeHttpUrl(url)) {
          flush()
          nodes.push({ t: 'link', href: url, title: null, c: [{ t: 'text', v: url }] })
        } else {
          buf += hit[0]
        }
        i += hit[0].length
      }
    } else if (c === 'h' && allowLinks && (text.startsWith('http://', i) || text.startsWith('https://', i)) && (i === 0 || !/[A-Za-z0-9_]/.test(text[i - 1]!))) {
      const m = /https?:\/\/[^\s<>]+/y
      m.lastIndex = i
      const hit = m.exec(text)
      const url = hit === null ? '' : mdTrimUrl(hit[0])
      if (url.length > 8 && isSafeHttpUrl(url)) {
        flush()
        nodes.push({ t: 'link', href: url, title: null, c: [{ t: 'text', v: url }] })
        i += url.length
      } else {
        buf += 'h'
        i += 1
      }
    } else if (c === '*' || c === '_' || c === '~') {
      let k = i
      while (k < n && text[k] === c) k += 1
      const run = k - i
      if (c === '~' && run !== 2) {
        buf += text.slice(i, k)
        i = k
        continue
      }
      const before = i > 0 ? text[i - 1]! : ' '
      const after = k < n ? text[k]! : ' '
      const wsBefore = /\s/.test(before)
      const wsAfter = /\s/.test(after)
      const punBefore = mdPunctRe.test(before)
      const punAfter = mdPunctRe.test(after)
      const left = !wsAfter && (!punAfter || wsBefore || punBefore)
      const right = !wsBefore && (!punBefore || wsAfter || punAfter)
      const open = c === '_' ? left && (!right || punBefore) : left
      const close = c === '_' ? right && (!left || punAfter) : right
      if (!open && !close) {
        buf += text.slice(i, k)
      } else {
        flush()
        nodes.push({ t: 'dl', ch: c, n: run, orig: run, open, close })
      }
      i = k
    } else {
      buf += c
      i += 1
    }
  }
  flush()
  mdEmphasis(nodes)
  return mdFlat(nodes)
}

/**
 * Tokenizes inline Markdown: strong, emphasis, inline code, strikethrough, links, autolinks, images and hard breaks.
 * Pure: no DOM. Only http(s) link destinations survive; other links keep their label as plain text. Raw HTML stays literal text.
 */
export function mdInline(text: string): MdInline[] {
  if (text.length > mdInlineMax) return [{ t: 'text', v: text }]
  return mdScan(text, true)
}

// ---------------------------------------------------------------------------------------------
// DOM rendering
// ---------------------------------------------------------------------------------------------

function mdPos(range: { readonly line: number; readonly end: number }): { 'data-line': number; 'data-end': number } {
  return { 'data-line': range.line, 'data-end': range.end }
}

function mdSafeImageUrl(url: unknown): string | null {
  if (typeof url !== 'string' || url === '') return null
  if (url.startsWith('/') && !url.startsWith('//')) return url
  return isSafeHttpUrl(url) ? url : null
}

/** Appends inline tokens to `parent` as DOM nodes (text goes through text nodes only). */
export function mdRenderInline(parent: Node, tokens: readonly MdInline[], opts: MdRenderOptions = {}): void {
  for (const tok of tokens) {
    switch (tok.t) {
      case 'text':
        parent.appendChild(document.createTextNode(tok.v))
        break
      case 'code':
        parent.appendChild(el('code', { className: 'sb-md-icode' }, tok.v))
        break
      case 'br':
        parent.appendChild(el('br'))
        break
      case 'strong':
      case 'em':
      case 'del': {
        const node = el(tok.t, {})
        mdRenderInline(node, tok.c, opts)
        parent.appendChild(node)
        break
      }
      case 'link': {
        if (!isSafeHttpUrl(tok.href)) {
          mdRenderInline(parent, tok.c, opts)
          break
        }
        const a = el('a', { className: 'sb-md-link', href: tok.href, target: '_blank', rel: 'noopener noreferrer', title: tok.title })
        mdRenderInline(a, tok.c, opts)
        parent.appendChild(a)
        break
      }
      case 'image': {
        let url: string | null = null
        try {
          url = mdSafeImageUrl(opts.imageUrl?.(tok.ref))
        } catch {
          url = null
        }
        if (url === null) {
          parent.appendChild(el('span', { className: 'sb-md-noimg' }, tok.alt !== '' ? tok.alt : '[image]'))
        } else {
          parent.appendChild(el('img', { className: 'sb-md-img', src: url, alt: tok.alt, title: tok.title, loading: 'lazy', referrerpolicy: 'no-referrer' }))
        }
        break
      }
    }
  }
}

/** Renders a short inline Markdown string (for example a reviewer note) into a fragment. */
export function mdInlineNodes(text: string, opts: MdRenderOptions = {}): DocumentFragment {
  const frag = document.createDocumentFragment()
  mdRenderInline(frag, mdInline(text), opts)
  return frag
}

function mdRenderFence(block: MdBlock, opts: MdRenderOptions): HTMLElement {
  const lang = block.lang ?? ''
  if (opts.renderFence !== undefined) {
    let custom: HTMLElement | SVGElement | null = null
    try {
      custom = opts.renderFence(lang, block.text, block.line, block.end)
    } catch {
      custom = null
    }
    if (custom !== null) return el('div', { className: 'sb-md-embed', ...mdPos(block), 'data-lang': lang }, custom)
  }
  const wrap = el('div', { className: 'sb-md-fence', ...mdPos(block), 'data-lang': lang === '' ? null : lang })
  if (lang !== '') wrap.appendChild(el('div', { className: 'sb-md-lang' }, lang))
  const code = el('code', { className: 'sb-md-code-body' })
  const body = block.lines ?? block.text.split('\n')
  body.forEach((text, idx) => {
    const line = block.line + 1 + idx
    code.appendChild(el('span', { className: 'sb-md-line', 'data-line': line, 'data-end': line }, text))
  })
  wrap.appendChild(el('pre', { className: 'sb-md-code' }, code))
  return wrap
}

function mdRenderTable(block: MdBlock, opts: MdRenderOptions): HTMLElement {
  const table = block.table!
  const cellClass = (idx: number): string | null => {
    const a = table.align[idx]
    return a === undefined || a === null ? null : `sb-md-al-${a}`
  }
  const thead = el('thead', {})
  const headRow = el('tr', { 'data-line': block.line, 'data-end': block.line })
  table.head.forEach((cell, idx) => {
    const th = el('th', { scope: 'col', className: cellClass(idx) })
    mdRenderInline(th, mdInline(cell), opts)
    headRow.appendChild(th)
  })
  thead.appendChild(headRow)
  const tbody = el('tbody', {})
  for (const row of table.rows) {
    const tr = el('tr', { 'data-line': row.line, 'data-end': row.line })
    row.cells.forEach((cell, idx) => {
      const td = el('td', { className: cellClass(idx) })
      mdRenderInline(td, mdInline(cell), opts)
      tr.appendChild(td)
    })
    tbody.appendChild(tr)
  }
  return el('div', { className: 'sb-md-table', ...mdPos(block) }, el('table', {}, thead, tbody))
}

function mdRenderList(block: MdBlock, opts: MdRenderOptions): HTMLElement {
  const list = block.list!
  const node = el(list.ordered ? 'ol' : 'ul', {
    className: list.loose ? 'sb-md-list' : 'sb-md-list sb-md-tight',
    start: list.ordered && list.start !== 1 ? list.start : null,
    ...mdPos(block),
  })
  for (const item of list.items) {
    const li = el('li', { className: item.checked === null ? null : 'sb-md-task', ...mdPos(item) })
    mdRenderBlocks(li, item.blocks, opts)
    if (item.checked !== null) {
      const box = el('input', {
        type: 'checkbox',
        className: 'sb-md-check',
        disabled: true,
        checked: item.checked,
        'aria-label': item.checked ? 'Done' : 'Not done',
      })
      const firstEl = li.firstElementChild
      if (firstEl !== null && firstEl.tagName === 'P') firstEl.insertBefore(box, firstEl.firstChild)
      else li.insertBefore(box, li.firstChild)
    }
    node.appendChild(li)
  }
  return node
}

function mdRenderBlocks(parent: HTMLElement, blocks: readonly MdBlock[], opts: MdRenderOptions): void {
  for (const block of blocks) {
    switch (block.kind) {
      case 'heading': {
        const level = Math.min(6, Math.max(1, block.level ?? 1))
        const h = el(`h${level}` as 'h1', { ...mdPos(block) })
        mdRenderInline(h, mdInline(block.text), opts)
        parent.appendChild(h)
        break
      }
      case 'paragraph': {
        const p = el('p', { ...mdPos(block) })
        mdRenderInline(p, mdInline(block.text), opts)
        parent.appendChild(p)
        break
      }
      case 'code':
        parent.appendChild(mdRenderFence(block, opts))
        break
      case 'quote': {
        const q = el('blockquote', { ...mdPos(block) })
        mdRenderBlocks(q, block.children ?? [], opts)
        parent.appendChild(q)
        break
      }
      case 'list':
        parent.appendChild(mdRenderList(block, opts))
        break
      case 'table':
        parent.appendChild(mdRenderTable(block, opts))
        break
      case 'hr':
        parent.appendChild(el('hr', { ...mdPos(block) }))
        break
    }
  }
}

/** Renders Markdown into a `div.sb-md`; every block element carries `data-line` and `data-end`. */
export function mdRender(source: string, opts: MdRenderOptions = {}): HTMLElement {
  const root = el('div', { className: 'sb-md' })
  mdRenderBlocks(root, mdParse(source), opts)
  return root
}

/** Numbered plain-text view for code and text artifacts and the Source toggle: `div.sb-src`, one row per line. */
export function mdRenderSource(text: string, opts: MdSourceOptions = {}): HTMLElement {
  const root = el('div', { className: 'sb-src' })
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const marked = new Map<number, string[]>()
  for (const mark of opts.marks ?? []) {
    const stop = Math.min(mark.end, mark.start + 5000)
    for (let ln = mark.start; ln <= stop; ln += 1) {
      const labels = marked.get(ln)
      if (labels === undefined) marked.set(ln, [mark.label])
      else labels.push(mark.label)
    }
  }
  lines.forEach((value, idx) => {
    const line = idx + 1
    const labels = marked.get(line)
    const button = el('button', {
      type: 'button',
      className: labels === undefined ? 'sb-ln' : 'sb-ln sb-has-comment',
      'data-line': line,
      'aria-label': `Comment on line ${line}`,
      title: labels === undefined ? null : labels.join('\n'),
    }, String(line))
    root.appendChild(el('div', { className: labels === undefined ? 'sb-src-row' : 'sb-src-row sb-marked', 'data-line': line }, button, el('span', { className: 'sb-src-text' }, value)))
  })
  if (opts.onLineClick !== undefined) {
    const onLineClick = opts.onLineClick
    root.addEventListener('click', (ev) => {
      const target = ev.target
      if (!(target instanceof Element)) return
      const button = target.closest('button.sb-ln')
      if (button === null || !root.contains(button)) return
      const line = Number.parseInt(button.getAttribute('data-line') ?? '', 10)
      if (Number.isFinite(line)) onLineClick({ line, shift: (ev as MouseEvent).shiftKey })
    })
  }
  return root
}
