// Dependency-free diagram renderer: a Mermaid and Graphviz subset to SVG.
// `dgScene` parses and lays out a diagram without touching the DOM, so it is unit-tested in node; `dgRender`
// draws the scene with createElementNS and textContent only, so no label can ever become markup.
// Supported: Mermaid `flowchart`/`graph` (node shapes, link styles and lengths, labels, chains, `&` groups,
// subgraphs), `sequenceDiagram` (participants, actors, messages, notes, loop/alt/opt/par/critical/break/rect
// blocks, autonumber) and `stateDiagram`/`stateDiagram-v2` (start and end, composite states, fork/join/choice,
// notes); Graphviz `graph`/`digraph` (node, edge and graph attributes, defaults, rankdir, `cluster*` subgraphs).
// Another diagram type, or a statement the parser cannot read, yields null so callers fall back to the source.
// Layout is layered: DFS cycle breaking, longest-path ranking on doubled ranks so each edge label rides the
// middle dummy node, barycenter ordering, and isotonic-regression coordinates. Subgraphs are laid out
// recursively and placed as blocks, so frames never overlap. Module-private helpers use the `dg` prefix.

export type DgKind = 'mermaid' | 'graphviz'

export type DgShape =
  | 'rect'
  | 'round'
  | 'stadium'
  | 'diamond'
  | 'hexagon'
  | 'circle'
  | 'cylinder'
  | 'subroutine'
  | 'flag'
  | 'actor'
  | 'note'
  | 'point'
  | 'end'
  | 'bar'

export type DgPt = readonly [number, number]

/** A laid-out node. `x` and `y` are its top-left corner. */
export interface DgNode {
  readonly id: string
  readonly label: string
  readonly shape: DgShape
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export interface DgEdge {
  readonly from: string
  readonly to: string
  readonly label: string
  readonly style: 'solid' | 'dashed' | 'thick'
  readonly arrow: 'none' | 'arrow' | 'cross' | 'both'
  /** The full path, starting on the source's border and ending on the target's border. */
  readonly points: readonly DgPt[]
  /** Centre of the label box, or null when the edge has no label. */
  readonly labelAt: DgPt | null
  /** A sequence-diagram lifeline rather than a message. */
  readonly lifeline?: boolean
}

export interface DgFrame {
  readonly label: string
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export interface DgScene {
  readonly type: 'flowchart' | 'sequence' | 'state'
  readonly width: number
  readonly height: number
  readonly nodes: readonly DgNode[]
  readonly edges: readonly DgEdge[]
  readonly frames: readonly DgFrame[]
}

type DgDir = 'TB' | 'BT' | 'LR' | 'RL'
type DgStyle = DgEdge['style']
type DgArrow = DgEdge['arrow']

interface DgRect {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

const DG_MAX_SOURCE = 64 * 1024
const DG_MAX_NODES = 200
const DG_MAX_EDGES = 400
const DG_MAX_CLUSTERS = 60
/** Longest Mermaid statement or line read; a diagram with a longer one is not drawn. Bounds regex work. */
const DG_MAX_STATEMENT = 2000
const DG_FONT = 13
const DG_LINE = 17
const DG_WRAP = 200
const DG_MAX_LINES = 8
const DG_MARGIN = 12
const DG_PAD = 14

// ---------------------------------------------------------------------------------------------------------
// Text measurement. Layout must run without a DOM, so widths come from a per-character table for 13px Inter,
// tuned slightly wide: an overestimate only adds padding, an underestimate would let text spill.

const DG_NARROW = new Set([...'il.,:;!|\'`jI'])
const DG_SLIM = new Set([...'frt()[]{}/\\-"*'])

function dgCharEm(ch: string): number {
  if (ch === ' ' || DG_NARROW.has(ch)) return 0.28
  if (DG_SLIM.has(ch)) return 0.4
  if (ch === 'm' || ch === 'w') return 0.86
  if (ch === 'M' || ch === 'W' || ch === '@' || ch === '%' || ch === '&') return 0.98
  if (ch >= 'A' && ch <= 'Z') return 0.7
  if (ch >= '0' && ch <= '9') return 0.62
  if (ch >= 'a' && ch <= 'z') return 0.57
  return (ch.codePointAt(0) ?? 0) >= 0x2e80 ? 1.05 : 0.62
}

/** Estimated rendered width in pixels of one line of 13px Inter. */
export function dgTextWidth(text: string): number {
  let em = 0
  for (const ch of text) em += dgCharEm(ch)
  return Math.ceil(em * DG_FONT * 1.04)
}

/** Splits a label into display lines: explicit breaks first, then word wrap at 200px, at most 8 lines. */
export function dgLines(label: string): string[] {
  const out: string[] = []
  for (const raw of label.split('\n')) {
    let line = ''
    for (const word of raw.split(/\s+/)) {
      if (word === '') continue
      for (const piece of dgChunk(word)) {
        const next = line === '' ? piece : `${line} ${piece}`
        if (line !== '' && dgTextWidth(next) > DG_WRAP) {
          out.push(line)
          line = piece
        } else {
          line = next
        }
      }
    }
    if (line !== '') out.push(line)
  }
  if (out.length <= DG_MAX_LINES) return out
  const kept = out.slice(0, DG_MAX_LINES)
  kept[DG_MAX_LINES - 1] = `${kept[DG_MAX_LINES - 1] ?? ''}…`
  return kept
}

function dgChunk(word: string): string[] {
  if (dgTextWidth(word) <= DG_WRAP) return [word]
  const parts: string[] = []
  let cur = ''
  for (const ch of word) {
    if (cur !== '' && dgTextWidth(cur + ch) > DG_WRAP) {
      parts.push(cur)
      cur = ch
    } else {
      cur += ch
    }
  }
  if (cur !== '') parts.push(cur)
  return parts
}

interface DgText {
  readonly lines: readonly string[]
  readonly w: number
  readonly h: number
}

function dgText(label: string): DgText {
  const lines = dgLines(label)
  let w = 0
  for (const line of lines) w = Math.max(w, dgTextWidth(line))
  return { lines, w, h: lines.length * DG_LINE }
}

const DG_ENTITIES = new Map<string, string>([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', ' '],
])

/** Decodes HTML entities, plus Mermaid's `#quot;` / `#35;` forms when `hash` is set. */
function dgDecode(s: string, hash: boolean): string {
  const re = hash ? /(?:&#|#)(\d{1,7});|[&#]([a-z]+);/gi : /&#(\d{1,7});|&([a-z]+);/gi
  return s.replace(re, (m, num: string | undefined, name: string | undefined) => {
    if (num !== undefined) {
      const n = Number(num)
      return n >= 32 && n <= 0x10ffff ? String.fromCodePoint(n) : m
    }
    return DG_ENTITIES.get((name ?? '').toLowerCase()) ?? m
  })
}

function dgTidy(s: string): string {
  return s
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .trim()
}

/** Cleans a Mermaid label: quotes, markdown strings, `<br>`, other tags, icons and entities. */
function dgMermaidText(raw: string): string {
  let s = raw.trim()
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1).trim()
  if (s.length >= 2 && s.startsWith('`') && s.endsWith('`')) s = s.slice(1, -1).replace(/\*\*|\*|__/g, '')
  s = s.replace(/<br\s*\/?>/gi, '\n').replace(/<\/?[a-z][^<>]*>/gi, '')
  s = s.replace(/\bfa[bsr]?:fa-[\w-]+\s*/g, '')
  return dgTidy(dgDecode(s, true))
}

// ---------------------------------------------------------------------------------------------------------
// Graph model shared by flowcharts, state diagrams and Graphviz.

interface DgGNode {
  readonly id: string
  label: string
  shape: DgShape
  parent: string | null
  readonly seq: number
}

interface DgGCluster {
  readonly id: string
  label: string
  readonly parent: string | null
  readonly seq: number
}

interface DgGEdge {
  readonly from: string
  readonly to: string
  readonly label: string
  readonly style: DgStyle
  readonly arrow: DgArrow
  readonly minlen: number
  readonly hidden: boolean
}

interface DgGraph {
  readonly type: 'flowchart' | 'state'
  dir: DgDir
  readonly nodes: Map<string, DgGNode>
  readonly clusters: Map<string, DgGCluster>
  readonly edges: DgGEdge[]
  seq: number
}

function dgGraph(type: DgGraph['type']): DgGraph {
  return { type, dir: 'TB', nodes: new Map(), clusters: new Map(), edges: [], seq: 0 }
}

function dgDir(d: string | undefined): DgDir {
  const u = (d ?? '').toUpperCase()
  return u === 'LR' || u === 'RL' || u === 'BT' ? u : 'TB'
}

/** True when cluster `inner` is `outer` or nested inside it. */
function dgWithin(g: DgGraph, inner: string | null, outer: string): boolean {
  let cur = inner
  for (let guard = 0; cur !== null && guard < 64; guard++) {
    if (cur === outer) return true
    cur = g.clusters.get(cur)?.parent ?? null
  }
  return false
}

/**
 * Declares or updates a node. A node joins the first subgraph that mentions it and moves only into a deeper
 * subgraph later, so nodes defined inside a subgraph stay there when edges outside it refer to them.
 */
function dgTouch(g: DgGraph, id: string, parent: string | null, label?: string, shape?: DgShape): void {
  if (g.clusters.has(id)) return
  let n = g.nodes.get(id)
  if (n === undefined) {
    n = { id, label: id, shape: g.type === 'state' ? 'round' : 'rect', parent, seq: g.seq++ }
    g.nodes.set(id, n)
  } else if (parent !== null && parent !== n.parent && (n.parent === null || dgWithin(g, parent, n.parent))) {
    n.parent = parent
  }
  if (label !== undefined) n.label = label
  if (shape !== undefined) n.shape = shape
}

function dgCluster(g: DgGraph, id: string, label: string, parent: string | null): void {
  const existing = g.clusters.get(id)
  if (existing !== undefined) {
    if (label !== '') existing.label = label
    return
  }
  const asNode = g.nodes.get(id)
  g.clusters.set(id, { id, label: label === id && asNode !== undefined ? asNode.label : label, parent, seq: g.seq++ })
  g.nodes.delete(id)
}

// ---------------------------------------------------------------------------------------------------------
// Mermaid

function dgMermaidLines(source: string): string[] {
  const raw = source.replace(/\r\n?/g, '\n').split('\n')
  let i = 0
  while (i < raw.length && (raw[i] ?? '').trim() === '') i++
  if ((raw[i] ?? '').trim() === '---') {
    const close = raw.findIndex((line, k) => k > i && line.trim() === '---')
    if (close < 0) return []
    i = close + 1
  }
  return raw
    .slice(i)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('%%'))
}

/** Splits a flowchart line on `;` outside quotes, `|labels|` and brackets. */
function dgSplitSemis(line: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote = false
  let pipe = false
  let start = 0
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') quote = !quote
    else if (quote) continue
    else if (ch === '|') pipe = !pipe
    else if (pipe) continue
    else if (ch === '[' || ch === '(' || ch === '{') depth++
    else if ((ch === ']' || ch === ')' || ch === '}') && depth > 0) depth--
    else if (ch === ';' && depth === 0) {
      out.push(line.slice(start, i))
      start = i + 1
    }
  }
  out.push(line.slice(start))
  return out.map((s) => s.trim()).filter((s) => s !== '')
}

const DG_FLOW_SHAPES: readonly (readonly [string, readonly string[], DgShape])[] = [
  ['(((', [')))'], 'circle'],
  ['((', ['))'], 'circle'],
  ['([', ['])'], 'stadium'],
  ['[[', [']]'], 'subroutine'],
  ['[(', [')]'], 'cylinder'],
  ['{{', ['}}'], 'hexagon'],
  ['[/', ['/]', '\\]'], 'rect'],
  ['[\\', ['\\]', '/]'], 'rect'],
  ['(', [')'], 'round'],
  ['[', [']'], 'rect'],
  ['{', ['}'], 'diamond'],
  ['>', [']'], 'flag'],
]

const DG_FLOW_ID = /^[\p{L}\p{N}_](?:[\p{L}\p{N}_]|-(?=[\p{L}\p{N}_]))*/u
const DG_CLASS_SUFFIX = /^:::[\w-]+/
const DG_LINK_PLAIN = /^([<xo])?(-{2,}[>xo]|-{3,}|={2,}[>xo]|={3,}|-\.+-[>xo]?|~{3,})/
const DG_LINK_OPEN = /^([<xo])?(--|==|-\.)/

/**
 * Finds the closing half of a text link (`-- text -->`, `== text ==>`, `-. text .->`) at or after `from`,
 * in one linear pass. A regex with a lazy label between whitespace runs backtracks cubically on hostile input.
 */
function dgLinkCloser(s: string, from: number): { readonly at: number; readonly end: number } | null {
  let i = from
  while (i < s.length) {
    const c = s[i]
    if (c === '.') {
      let j = i + 1
      while (s[j] === '-') j++
      if (j > i + 1) return { at: i, end: '>xo'.includes(s[j] ?? ' ') ? j + 1 : j }
      i++
    } else if (c === '-' || c === '=') {
      let j = i
      while (s[j] === c) j++
      if (j - i >= 2 && '>xo'.includes(s[j] ?? ' ')) return { at: i, end: j + 1 }
      if (j - i >= 3) return { at: i, end: j }
      i = j
    } else {
      i++
    }
  }
  return null
}

interface DgLink {
  readonly style: DgStyle
  readonly arrow: DgArrow
  readonly minlen: number
  readonly hidden: boolean
  readonly label: string
}

function dgFlowNode(s: string, i: number): { readonly id: string; readonly label?: string; readonly shape?: DgShape; readonly end: number } | null {
  const m = DG_FLOW_ID.exec(s.slice(i))
  if (m === null) return null
  const id = m[0]
  let j = i + id.length
  let k = j
  while (s[k] === ' ') k++
  for (const [open, closers, shape] of DG_FLOW_SHAPES) {
    if (!s.startsWith(open, k)) continue
    let p = k + open.length
    while (s[p] === ' ') p++
    let text: string
    if (s[p] === '"') {
      const close = s.indexOf('"', p + 1)
      if (close < 0) return null
      text = s.slice(p, close + 1)
      p = close + 1
      while (s[p] === ' ') p++
      const closer = closers.find((c) => s.startsWith(c, p))
      if (closer === undefined) return null
      j = p + closer.length
    } else {
      let at = -1
      let len = 0
      for (const c of closers) {
        const found = s.indexOf(c, p)
        if (found >= 0 && (at < 0 || found < at)) {
          at = found
          len = c.length
        }
      }
      if (at < 0) return null
      text = s.slice(p, at)
      j = at + len
    }
    const cls = DG_CLASS_SUFFIX.exec(s.slice(j))
    return { id, label: dgMermaidText(text), shape, end: j + (cls?.[0].length ?? 0) }
  }
  const cls = DG_CLASS_SUFFIX.exec(s.slice(j))
  return { id, end: j + (cls?.[0].length ?? 0) }
}

function dgFlowLink(s: string, i: number): { readonly link: DgLink; readonly end: number } | null {
  const rest = s.slice(i)
  let tail: string
  let body: string
  let lenPart: string
  let label = ''
  let end: number
  const plain = DG_LINK_PLAIN.exec(rest)
  if (plain !== null) {
    tail = plain[1] ?? ''
    body = plain[2] ?? ''
    lenPart = body
    end = i + plain[0].length
  } else {
    const open = DG_LINK_OPEN.exec(rest)
    if (open === null) return null
    const close = dgLinkCloser(s, i + open[0].length)
    if (close === null) return null
    label = s.slice(i + open[0].length, close.at).trim()
    if (label === '') return null
    tail = open[1] ?? ''
    lenPart = s.slice(close.at, close.end)
    body = `${open[2] ?? ''}${lenPart}`
    end = close.end
  }
  const pipe = /^\s*\|([^|]*)\|/.exec(s.slice(end))
  if (pipe !== null) {
    label = pipe[1] ?? ''
    end += pipe[0].length
  }
  const last = lenPart.at(-1) ?? ''
  const head = last === '>' || last === 'x' || last === 'o' ? last : ''
  const core = head === '' ? lenPart : lenPart.slice(0, -1)
  const dots = (core.match(/\./g) ?? []).length
  const bars = (core.match(/[-=~]/g) ?? []).length
  const span = dots > 0 ? dots : head === '' ? bars - 2 : bars - 1
  const style: DgStyle = body.includes('=') ? 'thick' : body.includes('.') ? 'dashed' : 'solid'
  const arrow: DgArrow = head === '' ? 'none' : tail !== '' ? 'both' : head === 'x' ? 'cross' : 'arrow'
  return {
    link: { style, arrow, minlen: Math.min(4, Math.max(1, span)), hidden: body.includes('~'), label: dgMermaidText(label) },
    end,
  }
}

/** Parses one flowchart statement: node groups joined by links, e.g. `A & B -->|x| C --> D`. */
function dgFlowStatement(g: DgGraph, s: string, parent: string | null): boolean {
  let i = 0
  let prev: string[] | null = null
  let link: DgLink | null = null
  for (;;) {
    while (s[i] === ' ' || s[i] === '\t') i++
    const group: string[] = []
    for (;;) {
      const n = dgFlowNode(s, i)
      if (n === null) return false
      dgTouch(g, n.id, parent, n.label, n.shape)
      group.push(n.id)
      i = n.end
      const amp = /^\s*&\s*/.exec(s.slice(i))
      if (amp === null) break
      i += amp[0].length
    }
    if (prev !== null && link !== null) {
      // `A & B --> C & D` links every pair; stop as soon as the diagram is over the edge limit.
      if (g.edges.length + prev.length * group.length > DG_MAX_EDGES) return false
      for (const from of prev) {
        for (const to of group) g.edges.push({ from, to, ...link })
      }
    }
    while (s[i] === ' ' || s[i] === '\t') i++
    if (i >= s.length) return true
    const next = dgFlowLink(s, i)
    if (next === null) return false
    link = next.link
    i = next.end
    prev = group
  }
}

function dgFlow(lines: readonly string[]): DgGraph | null {
  const stmts = lines.flatMap(dgSplitSemis)
  const head = /^(?:flowchart|graph)(?:\s+(TB|TD|BT|LR|RL))?$/i.exec(stmts[0] ?? '')
  if (head === null) return null
  const g = dgGraph('flowchart')
  g.dir = dgDir(head[1])
  const stack: string[] = []
  let anon = 0
  for (const s of stmts.slice(1)) {
    if (s.length > DG_MAX_STATEMENT || g.edges.length > DG_MAX_EDGES || g.nodes.size > DG_MAX_NODES) return null
    const parent = stack.at(-1) ?? null
    if (/^end$/i.test(s)) {
      if (stack.pop() === undefined) return null
      continue
    }
    const sub = /^subgraph(?:\s+(.*))?$/i.exec(s)
    if (sub !== null) {
      const rest = (sub[1] ?? '').trim()
      // `id[Title]`, parsed without a regex: an anchored lazy match between whitespace runs backtracks badly.
      const open = rest.indexOf('[')
      const bracketId = open > 0 && rest.endsWith(']') ? rest.slice(0, open).trimEnd() : ''
      let id: string
      let label: string
      if (bracketId !== '' && /^[^\s[\]"]+$/.test(bracketId)) {
        id = bracketId
        label = dgMermaidText(rest.slice(open + 1, -1))
      } else if (rest === '') {
        id = `subgraph-${++anon}`
        label = ''
      } else {
        label = dgMermaidText(rest)
        id = rest.startsWith('"') ? label : rest
      }
      if (stack.includes(id)) return null
      dgCluster(g, id, label, parent)
      stack.push(id)
      continue
    }
    if (/^direction\s+(?:TB|TD|BT|LR|RL)$/i.test(s)) continue
    if (/^(?:classDef|class|style|linkStyle|click|accTitle|accDescr|title)\b/.test(s)) continue
    if (!dgFlowStatement(g, s, parent)) return null
  }
  return stack.length === 0 ? g : null
}

function dgState(lines: readonly string[]): DgGraph | null {
  const g = dgGraph('state')
  const stack: string[] = []
  let notes = 0
  let pending: { readonly target: string; readonly parent: string | null; readonly text: string[] } | null = null
  const ref = (name: string, parent: string | null, role: 'from' | 'to'): string => {
    if (name === '[*]') {
      const id = `[*]${role === 'from' ? 'start' : 'end'}:${parent ?? ''}`
      dgTouch(g, id, parent, '', role === 'from' ? 'point' : 'end')
      return id
    }
    const id = name.replace(/:::[\w-]+$/, '')
    dgTouch(g, id, parent)
    return id
  }
  const addNote = (n: { readonly target: string; readonly parent: string | null; readonly text: readonly string[] }): void => {
    const id = `note-${++notes}`
    dgTouch(g, id, n.parent, dgMermaidText(n.text.join('\n')), 'note')
    g.edges.push({ from: n.target, to: id, label: '', style: 'dashed', arrow: 'none', minlen: 1, hidden: false })
  }
  for (const s of lines.slice(1)) {
    if (s.length > DG_MAX_STATEMENT || g.edges.length > DG_MAX_EDGES || g.nodes.size > DG_MAX_NODES) return null
    const parent = stack.at(-1) ?? null
    if (pending !== null) {
      if (/^end\s+note$/i.test(s)) {
        addNote(pending)
        pending = null
      } else {
        pending.text.push(s)
      }
      continue
    }
    if (s === '}') {
      if (stack.pop() === undefined) return null
      continue
    }
    if (s === '--' || /^(?:classDef|class|style|scale|hide|accTitle|accDescr|title)\b/.test(s)) continue
    let m = /^direction\s+(TB|TD|BT|LR|RL)$/i.exec(s)
    if (m !== null) {
      if (parent === null) g.dir = dgDir(m[1])
      continue
    }
    m = /^state\s+"([^"]*)"\s+as\s+([^\s{]+)\s*(\{)?$/.exec(s)
    if (m !== null) {
      const id = m[2] ?? ''
      const label = dgMermaidText(m[1] ?? '')
      if (m[3] !== undefined) {
        if (stack.includes(id)) return null
        dgCluster(g, id, label, parent)
        stack.push(id)
      } else {
        dgTouch(g, id, parent, label)
      }
      continue
    }
    m = /^state\s+([^\s{"<]+)\s*(?:<<(fork|join|choice)>>\s*)?(\{)?$/.exec(s)
    if (m !== null) {
      const id = m[1] ?? ''
      if (m[3] !== undefined) {
        if (stack.includes(id)) return null
        dgCluster(g, id, id, parent)
        stack.push(id)
      } else if (m[2] === 'choice') {
        dgTouch(g, id, parent, '', 'diamond')
      } else if (m[2] !== undefined) {
        dgTouch(g, id, parent, '', 'bar')
      } else {
        dgTouch(g, id, parent)
      }
      continue
    }
    m = /^note\s+(?:left|right)\s+of\s+(\S+?)\s*(?::\s*(.*))?$/i.exec(s)
    if (m !== null) {
      const note = { target: ref(m[1] ?? '', parent, 'to'), parent, text: [] as string[] }
      if (m[2] === undefined) {
        pending = note
      } else {
        note.text.push(m[2])
        addNote(note)
      }
      continue
    }
    m = /^(\S+)\s*-->\s*(\S+?)\s*(?::\s*(.*))?$/.exec(s)
    if (m !== null) {
      const from = ref(m[1] ?? '', parent, 'from')
      const to = ref(m[2] ?? '', parent, 'to')
      g.edges.push({ from, to, label: dgMermaidText(m[3] ?? ''), style: 'solid', arrow: 'arrow', minlen: 1, hidden: false })
      continue
    }
    m = /^([^\s:{}]+)\s*:\s*(.+)$/.exec(s)
    if (m !== null) {
      const id = ref(m[1] ?? '', parent, 'to')
      const n = g.nodes.get(id)
      if (n !== undefined) n.label = `${n.label}\n${dgMermaidText(m[2] ?? '')}`
      continue
    }
    if (/^[^\s:{}]+$/.test(s)) {
      ref(s, parent, 'to')
      continue
    }
    return null
  }
  return stack.length === 0 && pending === null ? g : null
}

interface DgSeqPart {
  readonly id: string
  label: string
  actor: boolean
}

type DgSeqEvent =
  | { readonly k: 'msg'; readonly from: string; readonly to: string; readonly label: string; readonly style: DgStyle; readonly arrow: DgArrow }
  | { readonly k: 'note'; readonly side: 'left' | 'right' | 'over'; readonly a: string; readonly b: string | null; readonly label: string }
  | { readonly k: 'open' | 'split'; readonly label: string }
  | { readonly k: 'close' }

const DG_SEQ_ARROWS = new Map<string, readonly [DgStyle, DgArrow]>([
  ['<<-->>', ['dashed', 'both']],
  ['<<->>', ['solid', 'both']],
  ['-->>', ['dashed', 'arrow']],
  ['->>', ['solid', 'arrow']],
  ['--x', ['dashed', 'cross']],
  ['-x', ['solid', 'cross']],
  ['--)', ['dashed', 'arrow']],
  ['-)', ['solid', 'arrow']],
  ['-->', ['dashed', 'none']],
  ['->', ['solid', 'none']],
])
const DG_SEQ_MSG = /^([^\s:;,+<>()-]+)\s*(<<-->>|<<->>|-->>|->>|--x|-x|--\)|-\)|-->|->)\s*(?:[+-]\s*)?([^\s:;,+<>()-]+)\s*(?::(.*))?$/

function dgSequence(lines: readonly string[]): DgScene | null {
  const parts = new Map<string, DgSeqPart>()
  const part = (name: string, label?: string, actor = false): string => {
    let p = parts.get(name)
    if (p === undefined) {
      p = { id: name, label: name, actor }
      parts.set(name, p)
    }
    if (label !== undefined) p.label = label
    if (actor) p.actor = true
    return name
  }
  const events: DgSeqEvent[] = []
  const blocks: ('box' | 'frame')[] = []
  let auto = 0
  for (const line of lines.slice(1)) {
    if (line.length > DG_MAX_STATEMENT || events.length > DG_MAX_EDGES || parts.size > DG_MAX_NODES) return null
    const s = line.replace(/^create\s+(?=participant|actor)/i, '')
    let m = /^(participant|actor)\s+(\S+?)(?:\s+as\s+(.+))?$/i.exec(s)
    if (m !== null) {
      part(m[2] ?? '', m[3] === undefined ? undefined : dgMermaidText(m[3]), (m[1] ?? '').toLowerCase() === 'actor')
      continue
    }
    m = /^autonumber(?:\s+(\d+))?/i.exec(s)
    if (m !== null) {
      auto = Number(m[1] ?? '1')
      continue
    }
    if (/^(?:activate|deactivate|destroy|title|accTitle|accDescr|links?|properties|details)\b/i.test(s)) continue
    if (/^box\b/i.test(s)) {
      blocks.push('box')
      continue
    }
    m = /^(loop|alt|opt|par|critical|break|rect)\b\s*(.*)$/i.exec(s)
    if (m !== null) {
      const kw = (m[1] ?? '').toLowerCase()
      blocks.push('frame')
      events.push({ k: 'open', label: kw === 'rect' ? '' : `${kw} ${dgMermaidText(m[2] ?? '')}`.trim() })
      continue
    }
    m = /^(else|and|option)\b\s*(.*)$/i.exec(s)
    if (m !== null) {
      if (blocks.at(-1) !== 'frame') return null
      events.push({ k: 'split', label: `${(m[1] ?? '').toLowerCase()} ${dgMermaidText(m[2] ?? '')}`.trim() })
      continue
    }
    if (/^end$/i.test(s)) {
      const b = blocks.pop()
      if (b === undefined) return null
      if (b === 'frame') events.push({ k: 'close' })
      continue
    }
    m = /^note\s+(left\s+of|right\s+of|over)\s+([^\s:,]+)(?:\s*,\s*([^\s:,]+))?\s*:\s*(.*)$/i.exec(s)
    if (m !== null) {
      const where = (m[1] ?? '').toLowerCase()
      const side = where.startsWith('left') ? 'left' : where.startsWith('right') ? 'right' : 'over'
      const a = part(m[2] ?? '')
      const b = m[3] === undefined ? null : part(m[3])
      events.push({ k: 'note', side, a, b, label: dgMermaidText(m[4] ?? '') })
      continue
    }
    m = DG_SEQ_MSG.exec(s)
    if (m !== null) {
      const kind = DG_SEQ_ARROWS.get(m[2] ?? '')
      if (kind === undefined) return null
      const from = part(m[1] ?? '')
      const to = part(m[3] ?? '')
      let label = dgMermaidText(m[4] ?? '')
      if (auto > 0) label = `${auto++}. ${label}`.trim()
      events.push({ k: 'msg', from, to, label, style: kind[0], arrow: kind[1] })
      continue
    }
    return null
  }
  if (blocks.length > 0 || parts.size === 0) return null
  if (parts.size > DG_MAX_NODES || events.length > DG_MAX_EDGES) return null
  return dgSeqLayout([...parts.values()], events)
}

function dgSeqLayout(parts: readonly DgSeqPart[], events: readonly DgSeqEvent[]): DgScene {
  const n = parts.length
  const col = new Map<string, number>()
  parts.forEach((p, i) => col.set(p.id, i))
  const colOf = (id: string): number => col.get(id) ?? 0
  const sizes = parts.map((p) => {
    const t = dgText(p.label)
    return { w: Math.max(t.w + 28, 84), h: p.actor ? 44 + t.h : Math.max(t.h + 18, 38) }
  })
  const head = sizes.reduce((m, s) => Math.max(m, s.h), 0)
  const c: number[] = []
  sizes.forEach((s, i) => {
    const prev = sizes[i - 1]
    c.push(prev === undefined ? s.w / 2 : (c[i - 1] ?? 0) + prev.w / 2 + 36 + s.w / 2)
  })
  // Widen columns so every message label and side note fits between the lifelines it spans.
  const needs: { readonly a: number; readonly b: number; readonly d: number }[] = []
  for (const ev of events) {
    if (ev.k === 'msg') {
      const a = colOf(ev.from)
      const b = colOf(ev.to)
      const lw = dgText(ev.label).w
      if (a !== b) needs.push({ a: Math.min(a, b), b: Math.max(a, b), d: lw + 32 })
      else if (a + 1 < n) needs.push({ a, b: a + 1, d: lw + 52 })
    } else if (ev.k === 'note' && ev.side !== 'over') {
      const a = colOf(ev.a)
      const w = dgText(ev.label).w + 20
      if (ev.side === 'right' && a + 1 < n) needs.push({ a, b: a + 1, d: w + 24 })
      if (ev.side === 'left' && a > 0) needs.push({ a: a - 1, b: a, d: w + 24 })
    }
  }
  needs.sort((x, y) => x.b - x.a - (y.b - y.a))
  for (const nd of needs) {
    const gap = (c[nd.b] ?? 0) - (c[nd.a] ?? 0)
    if (gap >= nd.d) continue
    for (let k = nd.b; k < n; k++) c[k] = (c[k] ?? 0) + nd.d - gap
  }
  const cx = (id: string): number => c[colOf(id)] ?? 0
  const nodes: DgNode[] = parts.map((p, i) => {
    const s = sizes[i] ?? { w: 84, h: 38 }
    return { id: p.id, label: p.label, shape: p.actor ? 'actor' : 'rect', x: (c[i] ?? 0) - s.w / 2, y: head - s.h, w: s.w, h: s.h }
  })
  const messages: DgEdge[] = []
  const frames: DgFrame[] = []
  interface DgOpen {
    lo: number
    hi: number
    label: string
    y0: number
    readonly done: { readonly label: string; readonly y0: number; readonly y1: number }[]
  }
  const open: DgOpen[] = []
  const touch = (lo: number, hi: number): void => {
    for (const f of open) {
      f.lo = Math.min(f.lo, lo)
      f.hi = Math.max(f.hi, hi)
    }
  }
  const headerH = (label: string): number => Math.max(22, dgText(label).h + 8)
  let y = head + 16
  let notes = 0
  for (const ev of events) {
    if (ev.k === 'msg') {
      const a = cx(ev.from)
      const b = cx(ev.to)
      const t = dgText(ev.label)
      y += 10 + (t.h > 0 ? t.h + 2 : 0)
      const base = { from: ev.from, to: ev.to, label: ev.label, style: ev.style, arrow: ev.arrow }
      if (ev.from === ev.to) {
        messages.push({ ...base, points: [[a, y], [a + 34, y], [a + 34, y + 18], [a, y + 18]], labelAt: t.h > 0 ? [a + 6 + t.w / 2, y - 3 - t.h / 2] : null })
        touch(a, a + Math.max(40, t.w + 12))
        y += 18
      } else {
        messages.push({ ...base, points: [[a, y], [b, y]], labelAt: t.h > 0 ? [(a + b) / 2, y - 3 - t.h / 2] : null })
        touch(Math.min(a, b), Math.max(a, b))
      }
      y += 6
    } else if (ev.k === 'note') {
      const t = dgText(ev.label)
      const a = cx(ev.a)
      let w = t.w + 20
      let x0: number
      if (ev.side === 'over') {
        const b = ev.b === null ? a : cx(ev.b)
        const lo = Math.min(a, b)
        const hi = Math.max(a, b)
        w = Math.max(w, hi - lo + 40)
        x0 = (lo + hi) / 2 - w / 2
      } else {
        x0 = ev.side === 'right' ? a + 12 : a - 12 - w
      }
      y += 10
      const h = t.h + 14
      nodes.push({ id: `note-${++notes}`, label: ev.label, shape: 'note', x: x0, y, w, h })
      touch(x0, x0 + w)
      y += h
    } else if (ev.k === 'open') {
      y += 10
      open.push({ lo: Infinity, hi: -Infinity, label: ev.label, y0: y, done: [] })
      y += headerH(ev.label)
    } else if (ev.k === 'split') {
      const f = open.at(-1)
      if (f === undefined) continue
      y += 8
      f.done.push({ label: f.label, y0: f.y0, y1: y })
      f.label = ev.label
      f.y0 = y
      y += headerH(ev.label)
    } else {
      const f = open.pop()
      if (f === undefined) continue
      y += 8
      f.done.push({ label: f.label, y0: f.y0, y1: y })
      const empty = f.lo > f.hi
      const lo = (empty ? (c[0] ?? 0) : f.lo) - DG_PAD
      let hi = (empty ? (c[n - 1] ?? 0) : f.hi) + DG_PAD
      for (const s of f.done) hi = Math.max(hi, lo + dgTextWidth(s.label) + 24)
      for (const s of f.done) frames.push({ label: s.label, x: lo, y: s.y0, w: hi - lo, h: s.y1 - s.y0 })
      touch(lo, hi)
      y += 2
    }
  }
  y += 14
  const lifelines: DgEdge[] = parts.map((p, i) => ({
    from: p.id,
    to: p.id,
    label: '',
    style: 'dashed',
    arrow: 'none',
    points: [
      [c[i] ?? 0, head],
      [c[i] ?? 0, y],
    ],
    labelAt: null,
    lifeline: true,
  }))
  return dgNormalize('sequence', nodes, [...lifelines, ...messages], frames)
}

// ---------------------------------------------------------------------------------------------------------
// Graphviz

type DgTok = { readonly k: 'id'; readonly v: string; readonly q: boolean } | { readonly k: 'p'; readonly v: string }

const DG_DOT_ID = /[A-Za-z_\u0080-￿][\w\u0080-￿]*|-?(?:\.\d+|\d+(?:\.\d*)?)/y

function dgHtmlLabel(html: string): string {
  return dgDecode(html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^<>]*>/g, ''), false)
}

function dgDotLex(src: string): DgTok[] | null {
  const out: DgTok[] = []
  let i = 0
  let lineStart = true
  while (i < src.length) {
    const ch = src[i] ?? ''
    if (ch === '\n') {
      lineStart = true
      i++
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++
      continue
    }
    if ((lineStart && ch === '#') || src.startsWith('//', i)) {
      const e = src.indexOf('\n', i)
      i = e < 0 ? src.length : e
      continue
    }
    lineStart = false
    if (src.startsWith('/*', i)) {
      const e = src.indexOf('*/', i + 2)
      if (e < 0) return null
      i = e + 2
      continue
    }
    if (ch === '"') {
      let v = ''
      let j = i + 1
      for (; j < src.length && src[j] !== '"'; j++) {
        if (src[j] === '\\' && src[j + 1] === '"') {
          v += '"'
          j++
        } else if (src[j] === '\\' && src[j + 1] === '\n') {
          j++
        } else {
          v += src[j]
        }
      }
      if (j >= src.length) return null
      i = j + 1
      const plus = out.at(-1)
      const left = out.at(-2)
      if (plus?.k === 'p' && plus.v === '+' && left?.k === 'id' && left.q) {
        out.splice(-2, 2, { k: 'id', v: left.v + v, q: true })
      } else {
        out.push({ k: 'id', v, q: true })
      }
      continue
    }
    if (ch === '<') {
      let depth = 0
      let j = i
      for (; j < src.length; j++) {
        if (src[j] === '<') depth++
        else if (src[j] === '>' && --depth === 0) break
      }
      if (j >= src.length) return null
      out.push({ k: 'id', v: dgHtmlLabel(src.slice(i + 1, j)), q: true })
      i = j + 1
      continue
    }
    if (src.startsWith('->', i) || src.startsWith('--', i)) {
      out.push({ k: 'p', v: src.slice(i, i + 2) })
      i += 2
      continue
    }
    if ('{}[];,=:+'.includes(ch)) {
      out.push({ k: 'p', v: ch })
      i++
      continue
    }
    DG_DOT_ID.lastIndex = i
    const m = DG_DOT_ID.exec(src)
    if (m === null) return null
    out.push({ k: 'id', v: m[0], q: false })
    i += m[0].length
  }
  return out
}

const DG_DOT_SHAPES = new Map<string, DgShape>([
  ['box', 'rect'],
  ['rect', 'rect'],
  ['rectangle', 'rect'],
  ['square', 'rect'],
  ['plaintext', 'rect'],
  ['plain', 'rect'],
  ['none', 'rect'],
  ['record', 'rect'],
  ['mrecord', 'round'],
  ['ellipse', 'stadium'],
  ['oval', 'stadium'],
  ['egg', 'stadium'],
  ['circle', 'circle'],
  ['doublecircle', 'circle'],
  ['mcircle', 'circle'],
  ['diamond', 'diamond'],
  ['mdiamond', 'diamond'],
  ['point', 'point'],
  ['note', 'note'],
  ['tab', 'subroutine'],
  ['folder', 'subroutine'],
  ['component', 'subroutine'],
  ['box3d', 'subroutine'],
  ['cylinder', 'cylinder'],
  ['hexagon', 'hexagon'],
  ['octagon', 'hexagon'],
  ['doubleoctagon', 'hexagon'],
  ['cds', 'flag'],
  ['rarrow', 'flag'],
])

function dgDotLabel(raw: string, id: string): string {
  const s = raw.replace(/\\([NGETHlrn\\])/g, (_m, c: string) => (c === 'N' ? id : 'GETH'.includes(c) ? '' : c === '\\' ? '\\' : '\n'))
  return dgTidy(dgDecode(s, false))
}

function dgDotStyle(a: ReadonlyMap<string, string>): DgStyle {
  const s = (a.get('style') ?? '').toLowerCase()
  if (s.includes('dashed') || s.includes('dotted')) return 'dashed'
  return s.includes('bold') || Number(a.get('penwidth') ?? '1') >= 2 ? 'thick' : 'solid'
}

function dgDotArrow(a: ReadonlyMap<string, string>, directed: boolean): DgArrow {
  const dir = (a.get('dir') ?? (directed ? 'forward' : 'none')).toLowerCase()
  if (dir === 'none') return 'none'
  if (dir === 'both') return 'both'
  if (dir !== 'back' && (a.get('arrowhead') ?? '').toLowerCase() === 'none') return 'none'
  return 'arrow'
}

interface DgDotScope {
  readonly cluster: string | null
  readonly node: Map<string, string>
  readonly edge: Map<string, string>
}

function dgDot(src: string): DgGraph | null {
  const toks = dgDotLex(src)
  if (toks === null) return null
  const g = dgGraph('flowchart')
  let i = 0
  let clusters = 0
  const isP = (v: string, at = i): boolean => {
    const t = toks[at]
    return t !== undefined && t.k === 'p' && t.v === v
  }
  const isKw = (w: string, at = i): boolean => {
    const t = toks[at]
    return t !== undefined && t.k === 'id' && !t.q && t.v.toLowerCase() === w
  }
  if (isKw('strict')) i++
  const directed = isKw('digraph')
  if (!directed && !isKw('graph')) return null
  i++
  if (toks[i]?.k === 'id') i++
  if (!isP('{')) return null
  i++

  const attrs = (): Map<string, string> | null => {
    const out = new Map<string, string>()
    while (isP('[')) {
      i++
      while (!isP(']')) {
        const key = toks[i]
        if (key === undefined || key.k !== 'id') return null
        i++
        let value = 'true'
        if (isP('=')) {
          i++
          const v = toks[i]
          if (v === undefined || v.k !== 'id') return null
          value = v.v
          i++
        }
        out.set(key.v.toLowerCase(), value)
        if (isP(',') || isP(';')) i++
      }
      i++
    }
    return out
  }
  const graphAttrs = (sc: DgDotScope, a: ReadonlyMap<string, string>): void => {
    const dir = a.get('rankdir')
    if (dir !== undefined && sc.cluster === null) g.dir = dgDir(dir)
    const label = a.get('label')
    const cluster = sc.cluster === null ? undefined : g.clusters.get(sc.cluster)
    if (label !== undefined && cluster !== undefined) cluster.label = dgDotLabel(label, '')
  }
  const declare = (id: string, sc: DgDotScope, a: ReadonlyMap<string, string> | null): void => {
    const fresh = !g.nodes.has(id)
    const all = fresh ? new Map([...sc.node, ...(a ?? [])]) : (a ?? new Map<string, string>())
    const shapeName = all.get('shape')?.toLowerCase()
    const shape = shapeName === undefined ? (fresh ? 'stadium' : undefined) : (DG_DOT_SHAPES.get(shapeName) ?? 'rect')
    const raw = all.get('label')
    let label = raw === undefined ? undefined : dgDotLabel(raw, id)
    if (label !== undefined && (shapeName === 'record' || shapeName === 'mrecord')) {
      label = dgTidy(label.replace(/<[^<>]*>/g, '').replace(/[{}]/g, '').split('|').join('\n'))
    }
    if (shape === 'point') label = ''
    dgTouch(g, id, sc.cluster, label, shape)
  }
  // Forward declarations through `let` keep the three mutually recursive readers readable.
  let list: (sc: DgDotScope) => string[] | null = () => null
  const subgraph = (sc: DgDotScope): string[] | null => {
    let name: string | null = null
    if (isKw('subgraph')) {
      i++
      const t = toks[i]
      if (t !== undefined && t.k === 'id') {
        name = t.v
        i++
      }
    }
    if (!isP('{')) return null
    i++
    let cluster = sc.cluster
    if (name !== null && /^cluster/i.test(name)) {
      cluster = `\u0000cluster-${++clusters}`
      dgCluster(g, cluster, '', sc.cluster)
    }
    return list({ cluster, node: new Map(sc.node), edge: new Map(sc.edge) })
  }
  const operand = (sc: DgDotScope, members: string[]): string[] | null => {
    if (isKw('subgraph') || isP('{')) {
      const inner = subgraph(sc)
      if (inner === null) return null
      members.push(...inner)
      return inner
    }
    const t = toks[i]
    if (t === undefined || t.k !== 'id') return null
    if (!t.q && ['node', 'edge', 'graph', 'digraph', 'subgraph', 'strict'].includes(t.v.toLowerCase())) return null
    i++
    for (let port = 0; port < 2 && isP(':'); port++) {
      i++
      if (toks[i]?.k === 'id') i++
    }
    return [t.v]
  }
  const statement = (sc: DgDotScope, members: string[]): boolean => {
    const t = toks[i]
    if (t === undefined) return false
    if (t.k === 'id' && !t.q && isP('[', i + 1)) {
      const w = t.v.toLowerCase()
      if (w === 'graph' || w === 'node' || w === 'edge') {
        i++
        const a = attrs()
        if (a === null) return false
        if (w === 'graph') graphAttrs(sc, a)
        else for (const [k, v] of a) (w === 'node' ? sc.node : sc.edge).set(k, v)
        return true
      }
    }
    if (t.k === 'id' && isP('=', i + 1)) {
      const v = toks[i + 2]
      if (v === undefined || v.k !== 'id') return false
      i += 3
      graphAttrs(sc, new Map([[t.v.toLowerCase(), v.v]]))
      return true
    }
    const startsWithSubgraph = isKw('subgraph') || isP('{')
    const first = operand(sc, members)
    if (first === null) return false
    const operands: string[][] = [first]
    while (isP('->') || isP('--')) {
      i++
      const next = operand(sc, members)
      if (next === null) return false
      operands.push(next)
    }
    const a = attrs()
    if (a === null) return false
    if (operands.length === 1) {
      const id = first[0]
      if (!startsWithSubgraph && id !== undefined) {
        declare(id, sc, a)
        members.push(id)
      }
      return true
    }
    for (const ids of operands) {
      for (const id of ids) {
        if (g.nodes.has(id)) dgTouch(g, id, sc.cluster)
        else declare(id, sc, null)
        members.push(id)
      }
    }
    const ea = new Map([...sc.edge, ...a])
    const label = dgDotLabel(ea.get('label') ?? ea.get('xlabel') ?? '', '')
    const minlen = Number(ea.get('minlen') ?? '1')
    const back = (ea.get('dir') ?? '').toLowerCase() === 'back'
    const edge = {
      label,
      style: dgDotStyle(ea),
      arrow: dgDotArrow(ea, directed),
      minlen: Number.isFinite(minlen) ? minlen : 1,
      hidden: (ea.get('style') ?? '').toLowerCase() === 'invis',
    }
    for (let k = 0; k + 1 < operands.length; k++) {
      // `{a b} -> {c d}` links every pair; refuse before a hostile product allocates millions of edges.
      if (g.edges.length + (operands[k] ?? []).length * (operands[k + 1] ?? []).length > DG_MAX_EDGES) return false
      for (const from of operands[k] ?? []) {
        for (const to of operands[k + 1] ?? []) g.edges.push(back ? { from: to, to: from, ...edge } : { from, to, ...edge })
      }
    }
    return true
  }
  list = (sc: DgDotScope): string[] | null => {
    const members: string[] = []
    for (;;) {
      while (isP(';') || isP(',')) i++
      if (isP('}')) {
        i++
        return members
      }
      if (i >= toks.length || !statement(sc, members)) return null
    }
  }
  return list({ cluster: null, node: new Map(), edge: new Map() }) === null ? null : g
}

// ---------------------------------------------------------------------------------------------------------
// Layered layout of one scope: items are nodes or already laid-out subgraph blocks.

interface DgLItem {
  readonly id: string
  readonly w: number
  readonly h: number
}

interface DgLEdge {
  readonly key: number
  readonly from: string
  readonly to: string
  readonly minlen: number
  /** Label box size, 0 by 0 when the edge has no label. */
  readonly lw: number
  readonly lh: number
}

interface DgRoute {
  readonly pts: readonly DgPt[]
  readonly label: DgPt | null
  /** The first or last point is where the edge crosses a subgraph border, in line with its endpoint. */
  readonly startPort?: boolean
  readonly endPort?: boolean
}

interface DgLOut {
  readonly w: number
  readonly h: number
  /** Item centres. */
  readonly pos: ReadonlyMap<string, DgPt>
  readonly routes: ReadonlyMap<number, DgRoute>
}

interface DgVert {
  readonly item: number
  readonly rank: number
  /** Size across the ranks and along them. */
  readonly cs: number
  readonly ms: number
  readonly up: number[]
  readonly down: number[]
}

/** Order-preserving placement closest (least squares) to `desired`, keeping `gaps` between neighbours. */
function dgPav(desired: readonly number[], gaps: readonly number[]): number[] {
  const off: number[] = [0]
  for (let i = 1; i < desired.length; i++) off.push((off[i - 1] ?? 0) + (gaps[i - 1] ?? 0))
  const blocks: { sum: number; cnt: number }[] = []
  desired.forEach((d, i) => {
    blocks.push({ sum: d - (off[i] ?? 0), cnt: 1 })
    for (;;) {
      const b = blocks[blocks.length - 1]
      const a = blocks[blocks.length - 2]
      if (a === undefined || b === undefined || a.sum / a.cnt <= b.sum / b.cnt) break
      a.sum += b.sum
      a.cnt += b.cnt
      blocks.pop()
    }
  })
  const out: number[] = []
  for (const b of blocks) for (let k = 0; k < b.cnt; k++) out.push(b.sum / b.cnt + (off[out.length] ?? 0))
  return out
}

function dgLayered(items: readonly DgLItem[], edges: readonly DgLEdge[], dir: DgDir): DgLOut {
  const n = items.length
  if (n === 0) return { w: 0, h: 0, pos: new Map(), routes: new Map() }
  const horiz = dir === 'LR' || dir === 'RL'
  const index = new Map<string, number>()
  items.forEach((it, i) => index.set(it.id, i))

  // 1. Break cycles: a DFS in declaration order reverses every edge that closes a cycle.
  const es: { readonly e: DgLEdge; readonly u: number; readonly v: number; rev: boolean }[] = []
  for (const e of edges) {
    const u = index.get(e.from)
    const v = index.get(e.to)
    if (u !== undefined && v !== undefined && u !== v) es.push({ e, u, v, rev: false })
  }
  const outs: number[][] = items.map(() => [])
  es.forEach((x, k) => outs[x.u]?.push(k))
  const mark = new Uint8Array(n)
  for (let s = 0; s < n; s++) {
    if (mark[s] !== 0) continue
    mark[s] = 1
    const stack: [number, number][] = [[s, 0]]
    while (stack.length > 0) {
      const top = stack[stack.length - 1] as [number, number]
      const list = outs[top[0]] ?? []
      if (top[1] >= list.length) {
        mark[top[0]] = 2
        stack.pop()
        continue
      }
      const x = es[list[top[1]] ?? -1]
      top[1] += 1
      if (x === undefined) continue
      if (mark[x.v] === 1) x.rev = true
      else if (mark[x.v] === 0) {
        mark[x.v] = 1
        stack.push([x.v, 0])
      }
    }
  }
  const src = (x: (typeof es)[number]): number => (x.rev ? x.v : x.u)
  const dst = (x: (typeof es)[number]): number => (x.rev ? x.u : x.v)
  // Doubled ranks: every edge spans at least two, so a label can sit on the dummy halfway along.
  const span = (x: (typeof es)[number]): number => 2 * Math.max(1, Math.min(4, Math.round(x.e.minlen)))

  // 2. Rank by longest path, then pull pure sources down next to their targets.
  const rank = new Array<number>(n).fill(0)
  const indeg = new Array<number>(n).fill(0)
  const fwd: number[][] = items.map(() => [])
  es.forEach((x, k) => {
    fwd[src(x)]?.push(k)
    indeg[dst(x)] = (indeg[dst(x)] ?? 0) + 1
  })
  const hasIn = indeg.map((d) => d > 0)
  const queue: number[] = []
  for (let i = 0; i < n; i++) if (indeg[i] === 0) queue.push(i)
  for (let q = 0; q < queue.length; q++) {
    const u = queue[q] ?? 0
    for (const k of fwd[u] ?? []) {
      const x = es[k]
      if (x === undefined) continue
      const v = dst(x)
      rank[v] = Math.max(rank[v] ?? 0, (rank[u] ?? 0) + span(x))
      indeg[v] = (indeg[v] ?? 0) - 1
      if (indeg[v] === 0) queue.push(v)
    }
  }
  for (let u = 0; u < n; u++) {
    const out = fwd[u] ?? []
    if (hasIn[u] === true || out.length === 0) continue
    let r = Infinity
    for (const k of out) {
      const x = es[k]
      if (x !== undefined) r = Math.min(r, (rank[dst(x)] ?? 0) - span(x))
    }
    if (Number.isFinite(r)) rank[u] = Math.max(rank[u] ?? 0, r)
  }

  // 3. Dummy vertices for every rank an edge crosses; the middle one carries its label.
  const V: DgVert[] = items.map((it, i) => ({ item: i, rank: rank[i] ?? 0, cs: horiz ? it.h : it.w, ms: horiz ? it.w : it.h, up: [], down: [] }))
  const chains = new Map<number, { readonly verts: readonly number[]; readonly label: number }>()
  for (const x of es) {
    const a = src(x)
    const b = dst(x)
    const ra = rank[a] ?? 0
    const rb = rank[b] ?? 0
    const mid = Math.floor((ra + rb) / 2)
    const hasLabel = x.e.lw > 0
    const verts: number[] = []
    let labelV = -1
    let prev = a
    for (let r = ra + 1; r < rb; r++) {
      const isLabel = hasLabel && r === mid
      const id = V.length
      V.push({ item: -1, rank: r, cs: isLabel ? (horiz ? x.e.lh : x.e.lw) : 4, ms: isLabel ? (horiz ? x.e.lw : x.e.lh) : 0, up: [prev], down: [] })
      V[prev]?.down.push(id)
      verts.push(id)
      if (isLabel) labelV = id
      prev = id
    }
    V[prev]?.down.push(b)
    V[b]?.up.push(prev)
    chains.set(x.e.key, { verts: x.rev ? verts.slice().reverse() : verts, label: labelV })
  }
  let maxRank = 0
  for (const v of V) maxRank = Math.max(maxRank, v.rank)
  let layers: number[][] = Array.from({ length: maxRank + 1 }, () => [])
  V.forEach((v, id) => layers[v.rank]?.push(id))

  // 4. Order each rank by barycenter sweeps, keeping the order with the fewest crossings.
  const pos = new Float64Array(V.length)
  const setPos = (): void => {
    for (const layer of layers) layer.forEach((id, i) => (pos[id] = i))
  }
  setPos()
  const crossings = (): number => {
    let total = 0
    for (let r = 0; r < maxRank; r++) {
      const pairs: [number, number][] = []
      for (const u of layers[r] ?? []) for (const v of V[u]?.down ?? []) pairs.push([pos[u] ?? 0, pos[v] ?? 0])
      pairs.sort((p, q) => p[0] - q[0] || p[1] - q[1])
      const size = (layers[r + 1] ?? []).length
      const bit = new Int32Array(size + 1)
      for (let k = pairs.length - 1; k >= 0; k--) {
        const b = pairs[k]?.[1] ?? 0
        for (let q = b; q > 0; q -= q & -q) total += bit[q] ?? 0
        for (let p = b + 1; p <= size; p += p & -p) bit[p] = (bit[p] ?? 0) + 1
      }
    }
    return total
  }
  const sweep = (down: boolean): void => {
    const order: number[] = []
    if (down) for (let r = 1; r <= maxRank; r++) order.push(r)
    else for (let r = maxRank - 1; r >= 0; r--) order.push(r)
    for (const r of order) {
      const layer = layers[r] ?? []
      const keyed = layer.map((id, i) => {
        const nb = (down ? V[id]?.up : V[id]?.down) ?? []
        let sum = 0
        for (const q of nb) sum += pos[q] ?? 0
        return { id, i, key: nb.length > 0 ? sum / nb.length : i }
      })
      keyed.sort((p, q) => p.key - q.key || p.i - q.i)
      layers[r] = keyed.map((k) => k.id)
      keyed.forEach((k, i) => (pos[k.id] = i))
    }
  }
  let best = layers.map((l) => l.slice())
  let bestCrossings = crossings()
  for (let it = 0; it < 16 && bestCrossings > 0; it++) {
    sweep(it % 2 === 0)
    const now = crossings()
    if (now < bestCrossings) {
      bestCrossings = now
      best = layers.map((l) => l.slice())
    }
  }
  layers = best
  setPos()

  // 5. Coordinates across the ranks: pull each vertex toward its neighbours, never reordering or overlapping.
  const realGap = horiz ? 22 : 28
  const gapBetween = (a: number, b: number): number => {
    const ra = (V[a]?.item ?? -1) >= 0
    const rb = (V[b]?.item ?? -1) >= 0
    return ra && rb ? realGap : ra || rb ? 14 : 8
  }
  const cross = new Float64Array(V.length)
  for (const layer of layers) {
    let cur = 0
    layer.forEach((id, i) => {
      const prev = layer[i - 1]
      if (prev !== undefined) cur += (V[prev]?.cs ?? 0) / 2 + gapBetween(prev, id) + (V[id]?.cs ?? 0) / 2
      cross[id] = cur
    })
    for (const id of layer) cross[id] = (cross[id] ?? 0) - cur / 2
  }
  const place = (r: number, use: 'up' | 'down' | 'both'): void => {
    const layer = layers[r] ?? []
    if (layer.length === 0) return
    const desired = layer.map((id) => {
      const v = V[id]
      const nb = v === undefined ? [] : use === 'up' ? v.up : use === 'down' ? v.down : [...v.up, ...v.down]
      if (nb.length === 0) return cross[id] ?? 0
      let sum = 0
      for (const q of nb) sum += cross[q] ?? 0
      return sum / nb.length
    })
    const gaps = layer.slice(1).map((id, i) => {
      const prev = layer[i] ?? id
      return (V[prev]?.cs ?? 0) / 2 + gapBetween(prev, id) + (V[id]?.cs ?? 0) / 2
    })
    dgPav(desired, gaps).forEach((x, i) => (cross[layer[i] ?? 0] = x))
  }
  for (let it = 0; it < 6; it++) {
    if (it % 2 === 0) for (let r = 1; r <= maxRank; r++) place(r, 'up')
    else for (let r = maxRank - 1; r >= 0; r--) place(r, 'down')
  }
  for (let it = 0; it < 2; it++) for (let r = 0; r <= maxRank; r++) place(r, 'both')

  // 6. Coordinates along the ranks.
  const thick = new Array<number>(maxRank + 1).fill(0)
  for (const v of V) thick[v.rank] = Math.max(thick[v.rank] ?? 0, v.ms)
  const rankGap = horiz ? 28 : 24
  const along: number[] = []
  for (let r = 0; r <= maxRank; r++) {
    const prev = along[r - 1]
    along.push(prev === undefined ? (thick[0] ?? 0) / 2 : prev + (thick[r - 1] ?? 0) / 2 + rankGap + (thick[r] ?? 0) / 2)
  }
  const flip = dir === 'BT' || dir === 'RL' ? -1 : 1
  const at = (id: number): DgPt => {
    const m = flip * (along[V[id]?.rank ?? 0] ?? 0)
    const c = cross[id] ?? 0
    return horiz ? [m, c] : [c, m]
  }
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  V.forEach((v, id) => {
    const [x, y] = at(id)
    const hw = (horiz ? v.ms : v.cs) / 2
    const hh = (horiz ? v.cs : v.ms) / 2
    x0 = Math.min(x0, x - hw)
    y0 = Math.min(y0, y - hh)
    x1 = Math.max(x1, x + hw)
    y1 = Math.max(y1, y + hh)
  })
  const shift = (p: DgPt): DgPt => [p[0] - x0, p[1] - y0]
  const posOut = new Map<string, DgPt>()
  items.forEach((it, i) => posOut.set(it.id, shift(at(i))))
  const routes = new Map<number, DgRoute>()
  for (const [key, chain] of chains) {
    routes.set(key, { pts: chain.verts.map((id) => shift(at(id))), label: chain.label >= 0 ? shift(at(chain.label)) : null })
  }
  return { w: x1 - x0, h: y1 - y0, pos: posOut, routes }
}

// ---------------------------------------------------------------------------------------------------------
// Recursive placement of a graph with subgraphs, and the finished scene.

function dgNodeSize(n: DgGNode, dir: DgDir): { readonly w: number; readonly h: number } {
  const t = dgText(n.label)
  const box = (padX: number): { w: number; h: number } => ({ w: Math.max(t.w + padX, 48), h: Math.max(t.h + 18, 36) })
  switch (n.shape) {
    case 'point':
      return { w: 12, h: 12 }
    case 'end':
      return { w: 18, h: 18 }
    case 'bar':
      return dir === 'LR' || dir === 'RL' ? { w: 8, h: 64 } : { w: 64, h: 8 }
    case 'circle': {
      const d = t.h === 0 ? 24 : Math.max(t.w, t.h) + 24
      return { w: d, h: d }
    }
    case 'diamond': {
      if (t.h === 0) return { w: 26, h: 26 }
      const h = t.h + 40
      return { w: Math.round((t.w * h) / 40 + 16), h }
    }
    case 'stadium': {
      const b = box(28)
      return { w: b.w + b.h * 0.4, h: b.h }
    }
    case 'hexagon':
    case 'subroutine':
    case 'flag':
      return box(44)
    case 'cylinder': {
      const b = box(28)
      return { w: b.w, h: b.h + 12 }
    }
    default:
      return box(28)
  }
}

function dgCenter(r: DgRect): DgPt {
  return [r.x + r.w / 2, r.y + r.h / 2]
}

function dgClamp(v: number, lo: number, hi: number): number {
  return lo > hi ? (lo + hi) / 2 : Math.min(hi, Math.max(lo, v))
}

/** Where an edge leaves (or enters) a subgraph block: its flow-facing side, in line with the inner endpoint. */
function dgPort(r: DgRect, inner: DgPt, toward: DgPt, dir: DgDir): DgPt {
  if (dir === 'LR' || dir === 'RL') return [toward[0] >= r.x + r.w / 2 ? r.x + r.w : r.x, dgClamp(inner[1], r.y + 8, r.y + r.h - 8)]
  return [dgClamp(inner[0], r.x + 8, r.x + r.w - 8), toward[1] >= r.y + r.h / 2 ? r.y + r.h : r.y]
}

/** The point where the segment from the shape's centre toward `toward` crosses its border. */
function dgClip(r: DgRect, shape: DgShape, toward: DgPt): DgPt {
  const [cx, cy] = dgCenter(r)
  const dx = toward[0] - cx
  const dy = toward[1] - cy
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return [cx, r.y + r.h]
  if (shape === 'circle' || shape === 'point' || shape === 'end') {
    const rad = Math.min(r.w, r.h) / 2
    const d = Math.hypot(dx, dy)
    return [cx + (dx / d) * rad, cy + (dy / d) * rad]
  }
  if (shape === 'diamond') {
    const t = 1 / (Math.abs(dx) / (r.w / 2) + Math.abs(dy) / (r.h / 2))
    return [cx + dx * t, cy + dy * t]
  }
  const t = Math.min(dx === 0 ? Infinity : r.w / 2 / Math.abs(dx), dy === 0 ? Infinity : r.h / 2 / Math.abs(dy))
  return [cx + dx * t, cy + dy * t]
}

function dgMidpoint(pts: readonly DgPt[]): DgPt {
  let total = 0
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1] ?? [0, 0]
    const b = pts[i] ?? a
    total += Math.hypot(b[0] - a[0], b[1] - a[1])
  }
  let half = total / 2
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1] ?? [0, 0]
    const b = pts[i] ?? a
    const d = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (d > 0 && d >= half) return [a[0] + ((b[0] - a[0]) * half) / d, a[1] + ((b[1] - a[1]) * half) / d]
    half -= d
  }
  return pts[0] ?? [0, 0]
}

interface DgPlaced {
  readonly w: number
  readonly h: number
  /** Node and subgraph rectangles, relative to the scope's top-left corner. */
  readonly rects: Map<string, DgRect>
  readonly routes: Map<number, DgRoute>
}

function dgPlace(g: DgGraph, scope: string | null, depth: number): DgPlaced {
  if (depth > 24) throw new Error('subgraphs nested too deeply')
  interface DgItem extends DgLItem {
    readonly seq: number
    readonly inner: DgPlaced | null
    readonly top: number
  }
  const items: DgItem[] = []
  for (const c of g.clusters.values()) {
    if (c.parent !== scope) continue
    const inner = dgPlace(g, c.id, depth + 1)
    const t = dgText(c.label)
    const top = t.h > 0 ? t.h + 14 : DG_PAD
    items.push({ id: c.id, w: Math.max(inner.w, t.w, 24) + 2 * DG_PAD, h: inner.h + top + DG_PAD, seq: c.seq, inner, top })
  }
  for (const n of g.nodes.values()) {
    if (n.parent === scope) items.push({ id: n.id, ...dgNodeSize(n, g.dir), seq: n.seq, inner: null, top: 0 })
  }
  items.sort((a, b) => a.seq - b.seq)
  const itemOf = (id: string): string | null => {
    let cur = id
    for (let guard = 0; guard < 64; guard++) {
      const node = g.nodes.get(cur)
      const parent = node !== undefined ? node.parent : (g.clusters.get(cur)?.parent ?? null)
      if (parent === scope) return cur
      if (parent === null) return null
      cur = parent
    }
    return null
  }
  const ledges: DgLEdge[] = []
  g.edges.forEach((e, key) => {
    if (e.from === e.to) return
    const a = itemOf(e.from)
    const b = itemOf(e.to)
    if (a === null || b === null || a === b) return
    const t = e.label !== '' && !e.hidden ? dgText(e.label) : null
    ledges.push({ key, from: a, to: b, minlen: e.minlen, lw: t === null ? 0 : t.w + 12, lh: t === null ? 0 : t.h + 6 })
  })
  const laid = dgLayered(items, ledges, g.dir)
  const rects = new Map<string, DgRect>()
  const routes = new Map<number, DgRoute>()
  for (const it of items) {
    const [cx, cy] = laid.pos.get(it.id) ?? [it.w / 2, it.h / 2]
    const r = { x: cx - it.w / 2, y: cy - it.h / 2, w: it.w, h: it.h }
    rects.set(it.id, r)
    if (it.inner === null) continue
    const ox = r.x + (r.w - it.inner.w) / 2
    const oy = r.y + it.top
    const move = (p: DgPt): DgPt => [p[0] + ox, p[1] + oy]
    for (const [id, ir] of it.inner.rects) rects.set(id, { x: ir.x + ox, y: ir.y + oy, w: ir.w, h: ir.h })
    for (const [key, rt] of it.inner.routes) routes.set(key, { ...rt, pts: rt.pts.map(move), label: rt.label === null ? null : move(rt.label) })
  }
  for (const le of ledges) {
    const lr = laid.routes.get(le.key)
    const e = g.edges[le.key]
    const A = rects.get(le.from)
    const B = rects.get(le.to)
    if (lr === undefined || e === undefined || A === undefined || B === undefined) continue
    const S = rects.get(e.from) ?? A
    const T = rects.get(e.to) ?? B
    const pts: DgPt[] = []
    if (S !== A) pts.push(dgPort(A, dgCenter(S), lr.pts[0] ?? dgCenter(B), g.dir))
    pts.push(...lr.pts)
    if (T !== B) pts.push(dgPort(B, dgCenter(T), lr.pts.at(-1) ?? dgCenter(A), g.dir))
    routes.set(le.key, { pts, label: lr.label, startPort: S !== A, endPort: T !== B })
  }
  return { w: laid.w, h: laid.h, rects, routes }
}

function dgLoop(r: DgRect, shape: DgShape, dir: DgDir, label: string): { readonly points: DgPt[]; readonly label: DgPt | null } {
  const t = label === '' ? null : dgText(label)
  const [cx, cy] = dgCenter(r)
  if (dir === 'LR' || dir === 'RL') {
    const by = r.y + r.h
    const a: DgPt = [cx - 14, by + 22]
    const b: DgPt = [cx + 14, by + 22]
    return { points: [dgClip(r, shape, [cx - 8, by + 4]), a, b, dgClip(r, shape, [cx + 8, by + 4])], label: t === null ? null : [cx, by + 30 + t.h / 2] }
  }
  const rx = r.x + r.w
  const a: DgPt = [rx + 22, cy - 14]
  const b: DgPt = [rx + 22, cy + 14]
  return { points: [dgClip(r, shape, [rx + 4, cy - 8]), a, b, dgClip(r, shape, [rx + 4, cy + 8])], label: t === null ? null : [rx + 30 + t.w / 2, cy] }
}

function dgFinish(g: DgGraph | null): DgScene | null {
  if (g === null) return null
  for (const id of g.clusters.keys()) g.nodes.delete(id)
  if (g.nodes.size + g.clusters.size === 0) return null
  if (g.nodes.size > DG_MAX_NODES || g.edges.length > DG_MAX_EDGES || g.clusters.size > DG_MAX_CLUSTERS) return null
  const known = (id: string): boolean => g.nodes.has(id) || g.clusters.has(id)
  if (!g.edges.every((e) => known(e.from) && known(e.to))) return null
  const placed = dgPlace(g, null, 0)
  const shapeOf = (id: string): DgShape => g.nodes.get(id)?.shape ?? 'rect'
  const nodes: DgNode[] = []
  for (const n of g.nodes.values()) {
    const r = placed.rects.get(n.id)
    if (r === undefined) return null
    nodes.push({ id: n.id, label: n.label, shape: n.shape, x: r.x, y: r.y, w: r.w, h: r.h })
  }
  const frames: DgFrame[] = []
  for (const c of g.clusters.values()) {
    const r = placed.rects.get(c.id)
    if (r === undefined) return null
    frames.push({ label: c.label, x: r.x, y: r.y, w: r.w, h: r.h })
  }
  const drafts: DgDraft[] = []
  g.edges.forEach((e, key) => {
    if (e.hidden) return
    const S = placed.rects.get(e.from)
    const T = placed.rects.get(e.to)
    if (S === undefined || T === undefined) return
    let points: DgPt[]
    let labelAt: DgPt | null
    if (e.from === e.to) {
      const loop = dgLoop(S, shapeOf(e.from), g.dir, e.label)
      points = loop.points
      labelAt = loop.label
    } else {
      const rt = placed.routes.get(key)
      const mids = rt?.pts ?? []
      const start = dgClip(S, shapeOf(e.from), mids[0] ?? dgCenter(T))
      const end = dgClip(T, shapeOf(e.to), mids.at(-1) ?? dgCenter(S))
      points = [start, ...mids, end]
      labelAt = rt?.label ?? dgMidpoint(points)
      drafts.push({ e, points, labelAt, startPort: rt?.startPort === true, endPort: rt?.endPort === true })
      return
    }
    drafts.push({ e, points, labelAt, startPort: false, endPort: false })
  })
  dgSpreadEnds(drafts, placed.rects, shapeOf)
  const edges: DgEdge[] = drafts.map((d) => ({
    from: d.e.from,
    to: d.e.to,
    label: d.e.label,
    style: d.e.style,
    arrow: d.e.arrow,
    points: d.points,
    labelAt: d.e.label === '' ? null : d.labelAt,
  }))
  return dgNormalize(g.type, nodes, edges, frames)
}

interface DgDraft {
  readonly e: DgGEdge
  readonly points: DgPt[]
  readonly labelAt: DgPt | null
  readonly startPort: boolean
  readonly endPort: boolean
}

type DgSide = 'top' | 'bottom' | 'left' | 'right'

function dgSideOf(r: DgRect, p: DgPt): DgSide {
  const dists: [DgSide, number][] = [
    ['top', Math.abs(p[1] - r.y)],
    ['bottom', Math.abs(p[1] - (r.y + r.h))],
    ['left', Math.abs(p[0] - r.x)],
    ['right', Math.abs(p[0] - (r.x + r.w))],
  ]
  dists.sort((a, b) => a[1] - b[1])
  return dists[0]?.[0] ?? 'top'
}

/** The straight stretch of a side that can take edge ends, or null when the shape's side is not straight. */
function dgSideSpan(r: DgRect, shape: DgShape, side: DgSide): readonly [number, number] | null {
  const horizontal = side === 'top' || side === 'bottom'
  let inset: number
  switch (shape) {
    case 'rect':
    case 'subroutine':
    case 'note':
      inset = 8
      break
    case 'round':
    case 'cylinder':
      inset = 14
      break
    case 'stadium':
      if (!horizontal) return null
      inset = r.h / 2
      break
    case 'hexagon':
    case 'flag':
      if (!horizontal) return null
      inset = 18
      break
    default:
      return null
  }
  const lo = (horizontal ? r.x : r.y) + inset
  const hi = (horizontal ? r.x + r.w : r.y + r.h) - inset
  return hi > lo ? [lo, hi] : null
}

/**
 * Fans out edge ends that meet the same side of a node, so arrowheads do not pile onto one point. Ends are
 * spaced evenly around the side's middle in the order their neighbouring points arrive; when the point next
 * to an end is a subgraph port, it moves with the end so the segment between them stays straight.
 */
function dgSpreadEnds(drafts: readonly DgDraft[], rects: ReadonlyMap<string, DgRect>, shapeOf: (id: string) => DgShape): void {
  interface DgEnd {
    readonly d: DgDraft
    readonly start: boolean
    readonly along: number
    readonly order: number
  }
  const groups = new Map<string, { readonly r: DgRect; readonly side: DgSide; readonly span: readonly [number, number]; readonly ends: DgEnd[] }>()
  drafts.forEach((d, i) => {
    if (d.e.from === d.e.to || d.points.length < 2) return
    for (const start of [true, false]) {
      const id = start ? d.e.from : d.e.to
      const r = rects.get(id)
      const p = start ? d.points[0] : d.points[d.points.length - 1]
      const q = start ? d.points[1] : d.points[d.points.length - 2]
      if (r === undefined || p === undefined || q === undefined) continue
      const side = dgSideOf(r, p)
      const span = dgSideSpan(r, shapeOf(id), side)
      if (span === null) continue
      const key = `${id}\u0000${side}`
      let group = groups.get(key)
      if (group === undefined) {
        group = { r, side, span, ends: [] }
        groups.set(key, group)
      }
      group.ends.push({ d, start, along: side === 'top' || side === 'bottom' ? q[0] : q[1], order: i * 2 + (start ? 0 : 1) })
    }
  })
  for (const { r, side, span, ends } of groups.values()) {
    const n = ends.length
    if (n < 2) continue
    ends.sort((a, b) => a.along - b.along || a.order - b.order)
    const horizontal = side === 'top' || side === 'bottom'
    const [lo, hi] = span
    const gap = Math.min(14, (hi - lo) / (n - 1))
    const mid = horizontal ? r.x + r.w / 2 : r.y + r.h / 2
    const first = Math.max(lo, Math.min(hi - gap * (n - 1), mid - (gap * (n - 1)) / 2))
    const edge = side === 'top' ? r.y : side === 'bottom' ? r.y + r.h : side === 'left' ? r.x : r.x + r.w
    ends.forEach((end, k) => {
      const pts = end.d.points
      const idx = end.start ? 0 : pts.length - 1
      const old = pts[idx]
      if (old === undefined) return
      const pos = first + gap * k
      const delta = pos - (horizontal ? old[0] : old[1])
      pts[idx] = horizontal ? [pos, edge] : [edge, pos]
      const adj = end.start ? 1 : pts.length - 2
      const near = pts[adj]
      const isPort = end.start ? end.d.startPort : end.d.endPort
      if (isPort && near !== undefined && adj > 0 && adj < pts.length - 1) pts[adj] = horizontal ? [near[0] + delta, near[1]] : [near[0], near[1] + delta]
    })
  }
}

/** Moves everything so the drawing starts at the margin, rounds coordinates and sizes the canvas. */
function dgNormalize(type: DgScene['type'], nodes: readonly DgNode[], edges: readonly DgEdge[], frames: readonly DgFrame[]): DgScene {
  let x0 = Infinity
  let y0 = Infinity
  let x1 = -Infinity
  let y1 = -Infinity
  const box = (x: number, y: number, w: number, h: number): void => {
    x0 = Math.min(x0, x)
    y0 = Math.min(y0, y)
    x1 = Math.max(x1, x + w)
    y1 = Math.max(y1, y + h)
  }
  for (const n of nodes) box(n.x, n.y, n.w, n.h)
  for (const f of frames) box(f.x, f.y, f.w, f.h)
  for (const e of edges) {
    for (const [x, y] of e.points) box(x, y, 0, 0)
    if (e.labelAt !== null) {
      const t = dgText(e.label)
      box(e.labelAt[0] - t.w / 2 - 6, e.labelAt[1] - t.h / 2 - 3, t.w + 12, t.h + 6)
    }
  }
  if (!Number.isFinite(x0)) {
    x0 = 0
    y0 = 0
    x1 = 0
    y1 = 0
  }
  const dx = DG_MARGIN - x0
  const dy = DG_MARGIN - y0
  const r = (v: number): number => Math.round(v * 10) / 10
  const pt = (p: DgPt): DgPt => [r(p[0] + dx), r(p[1] + dy)]
  return {
    type,
    width: Math.ceil(x1 - x0 + 2 * DG_MARGIN),
    height: Math.ceil(y1 - y0 + 2 * DG_MARGIN),
    nodes: nodes.map((n) => ({ ...n, x: r(n.x + dx), y: r(n.y + dy), w: r(n.w), h: r(n.h) })),
    edges: edges.map((e) => ({ ...e, points: e.points.map(pt), labelAt: e.labelAt === null ? null : pt(e.labelAt) })),
    frames: [...frames]
      .sort((a, b) => b.w * b.h - a.w * a.h)
      .map((f) => ({ ...f, x: r(f.x + dx), y: r(f.y + dy), w: r(f.w), h: r(f.h) })),
  }
}

/** Parses and lays out a diagram. Returns null for a diagram type or syntax this renderer does not support. */
export function dgScene(kind: DgKind, source: string): DgScene | null {
  if (typeof source !== 'string' || source.length > DG_MAX_SOURCE) return null
  try {
    if (kind === 'graphviz') return dgFinish(dgDot(source))
    const lines = dgMermaidLines(source)
    const head = lines[0] ?? ''
    if (/^(?:flowchart|graph)\b/i.test(head)) return dgFinish(dgFlow(lines))
    if (/^stateDiagram(?:-v2)?$/.test(head)) return dgFinish(dgState(lines))
    if (/^sequenceDiagram$/.test(head)) return dgSequence(lines)
    return null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------------------------------------
// Drawing

const DG_SVG_NS = 'http://www.w3.org/2000/svg'
const DG_UNCLICKABLE: ReadonlySet<DgShape> = new Set(['point', 'end', 'bar'])

function dgEl<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Readonly<Record<string, string | number>>, parent: Element): SVGElementTagNameMap[K] {
  const node = document.createElementNS(DG_SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
  parent.appendChild(node)
  return node
}

function dgNum(v: number): string {
  return String(Math.round(v * 10) / 10)
}

function dgTextLines(parent: Element, lines: readonly string[], x: number, cy: number, cls: string, anchor: 'start' | 'middle' = 'middle'): void {
  const top = cy - (lines.length * DG_LINE) / 2
  lines.forEach((line, i) => {
    const t = dgEl('text', { x: dgNum(x), y: dgNum(top + DG_LINE * (i + 0.5)), class: cls, 'text-anchor': anchor, 'dominant-baseline': 'central' }, parent)
    t.textContent = line
  })
}

/** A path through the points; curved through interior points for graphs, straight for sequence diagrams. */
function dgPathD(pts: readonly DgPt[], curved: boolean): string {
  const first = pts[0]
  if (first === undefined) return ''
  let d = `M${dgNum(first[0])} ${dgNum(first[1])}`
  if (!curved || pts.length < 3) {
    for (const p of pts.slice(1)) d += `L${dgNum(p[0])} ${dgNum(p[1])}`
    return d
  }
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i] ?? first
    const q = pts[i + 1] ?? p
    const to: DgPt = i === pts.length - 2 ? q : [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]
    d += `Q${dgNum(p[0])} ${dgNum(p[1])} ${dgNum(to[0])} ${dgNum(to[1])}`
  }
  return d
}

/** Moves `p` by `k` pixels toward `toward`, unless the segment is too short. */
function dgPullBack(p: DgPt, toward: DgPt, k: number): DgPt {
  const dx = toward[0] - p[0]
  const dy = toward[1] - p[1]
  const d = Math.hypot(dx, dy)
  return d <= k * 1.5 ? p : [p[0] + (dx / d) * k, p[1] + (dy / d) * k]
}

function dgArrowHead(parent: Element, tip: DgPt, from: DgPt): void {
  const dx = tip[0] - from[0]
  const dy = tip[1] - from[1]
  const d = Math.hypot(dx, dy) || 1
  const ux = dx / d
  const uy = dy / d
  const bx = tip[0] - ux * 9
  const by = tip[1] - uy * 9
  const pts = [tip, [bx - uy * 4.5, by + ux * 4.5], [bx + uy * 4.5, by - ux * 4.5]].map((p) => `${dgNum(p[0] ?? 0)},${dgNum(p[1] ?? 0)}`)
  dgEl('polygon', { points: pts.join(' '), class: 'sb-dg-arrow' }, parent)
}

function dgCrossHead(parent: Element, tip: DgPt, from: DgPt): void {
  const dx = tip[0] - from[0]
  const dy = tip[1] - from[1]
  const d = Math.hypot(dx, dy) || 1
  const cx = tip[0] - (dx / d) * 6
  const cy = tip[1] - (dy / d) * 6
  const s = 4.5
  dgEl('path', { d: `M${dgNum(cx - s)} ${dgNum(cy - s)}L${dgNum(cx + s)} ${dgNum(cy + s)}M${dgNum(cx + s)} ${dgNum(cy - s)}L${dgNum(cx - s)} ${dgNum(cy + s)}`, class: 'sb-dg-cross' }, parent)
}

function dgDrawEdge(parent: Element, e: DgEdge, type: DgScene['type']): void {
  const pts = [...e.points]
  const first = pts[0]
  const last = pts.at(-1)
  if (first === undefined || last === undefined || pts.length < 2) return
  const g = dgEl('g', { class: e.lifeline === true ? 'sb-dg-link sb-dg-life' : 'sb-dg-link' }, parent)
  const head = e.arrow === 'arrow' || e.arrow === 'both'
  const beforeLast = pts[pts.length - 2] ?? first
  const afterFirst = pts[1] ?? last
  if (head) pts[pts.length - 1] = dgPullBack(last, beforeLast, 7)
  if (e.arrow === 'both') pts[0] = dgPullBack(first, afterFirst, 7)
  dgEl('path', { d: dgPathD(pts, type !== 'sequence'), class: `sb-dg-edge sb-dg-edge-${e.style}` }, g)
  if (head) dgArrowHead(g, last, beforeLast)
  if (e.arrow === 'both') dgArrowHead(g, first, afterFirst)
  if (e.arrow === 'cross') dgCrossHead(g, last, beforeLast)
}

function dgDrawEdgeLabel(parent: Element, e: DgEdge, type: DgScene['type']): void {
  if (e.labelAt === null || e.label === '') return
  const t = dgText(e.label)
  const [cx, cy] = e.labelAt
  if (type !== 'sequence') {
    dgEl('rect', { x: dgNum(cx - t.w / 2 - 5), y: dgNum(cy - t.h / 2 - 2), width: dgNum(t.w + 10), height: dgNum(t.h + 4), rx: 4, class: 'sb-dg-elabel-bg' }, parent)
  }
  dgTextLines(parent, t.lines, cx, cy, 'sb-dg-elabel')
}

function dgDrawFrame(parent: Element, f: DgFrame, type: DgScene['type']): void {
  const g = dgEl('g', { class: 'sb-dg-frame-g' }, parent)
  dgEl('rect', { x: dgNum(f.x), y: dgNum(f.y), width: dgNum(f.w), height: dgNum(f.h), rx: type === 'sequence' ? 3 : 8, class: 'sb-dg-frame' }, g)
  if (f.label === '') return
  const t = dgText(f.label)
  if (type === 'sequence') {
    const tw = Math.min(t.w + 16, f.w)
    const th = t.h + 4
    dgEl('path', { d: `M${dgNum(f.x)} ${dgNum(f.y)}h${dgNum(tw)}v${dgNum(th - 5)}l-5 5H${dgNum(f.x)}z`, class: 'sb-dg-tab' }, g)
    dgTextLines(g, t.lines, f.x + 8, f.y + 2 + t.h / 2, 'sb-dg-frame-label', 'start')
    return
  }
  dgTextLines(g, t.lines, f.x + f.w / 2, f.y + 7 + t.h / 2, 'sb-dg-frame-label')
}

function dgDrawShape(g: Element, n: DgNode): void {
  const { x, y, w, h } = n
  const cx = x + w / 2
  const cy = y + h / 2
  const poly = (pts: readonly DgPt[]): void => {
    dgEl('polygon', { points: pts.map((p) => `${dgNum(p[0])},${dgNum(p[1])}`).join(' '), class: 'sb-dg-shape' }, g)
  }
  const rect = (rx: number): void => {
    dgEl('rect', { x: dgNum(x), y: dgNum(y), width: dgNum(w), height: dgNum(h), rx: dgNum(rx), class: 'sb-dg-shape' }, g)
  }
  switch (n.shape) {
    case 'round':
      rect(Math.min(12, h / 2))
      return
    case 'stadium':
      rect(h / 2)
      return
    case 'subroutine':
      rect(3)
      dgEl('path', { d: `M${dgNum(x + 9)} ${dgNum(y)}V${dgNum(y + h)}M${dgNum(x + w - 9)} ${dgNum(y)}V${dgNum(y + h)}`, class: 'sb-dg-detail' }, g)
      return
    case 'diamond':
      poly([
        [cx, y],
        [x + w, cy],
        [cx, y + h],
        [x, cy],
      ])
      return
    case 'hexagon': {
      const e = Math.min(h / 2, 16)
      poly([
        [x + e, y],
        [x + w - e, y],
        [x + w, cy],
        [x + w - e, y + h],
        [x + e, y + h],
        [x, cy],
      ])
      return
    }
    case 'flag':
      poly([
        [x, y],
        [x + w, y],
        [x + w, y + h],
        [x, y + h],
        [x + 14, cy],
      ])
      return
    case 'circle':
      dgEl('circle', { cx: dgNum(cx), cy: dgNum(cy), r: dgNum(Math.min(w, h) / 2), class: 'sb-dg-shape' }, g)
      return
    case 'cylinder': {
      const ry = 6
      const half = dgNum(w / 2)
      dgEl(
        'path',
        {
          d: `M${dgNum(x)} ${dgNum(y + ry)}A${half} ${ry} 0 0 1 ${dgNum(x + w)} ${dgNum(y + ry)}V${dgNum(y + h - ry)}A${half} ${ry} 0 0 1 ${dgNum(x)} ${dgNum(y + h - ry)}Z`,
          class: 'sb-dg-shape',
        },
        g,
      )
      dgEl('path', { d: `M${dgNum(x)} ${dgNum(y + ry)}A${half} ${ry} 0 0 0 ${dgNum(x + w)} ${dgNum(y + ry)}`, class: 'sb-dg-detail' }, g)
      return
    }
    case 'note':
      dgEl('path', { d: `M${dgNum(x)} ${dgNum(y)}H${dgNum(x + w - 9)}L${dgNum(x + w)} ${dgNum(y + 9)}V${dgNum(y + h)}H${dgNum(x)}Z`, class: 'sb-dg-shape' }, g)
      dgEl('path', { d: `M${dgNum(x + w - 9)} ${dgNum(y)}V${dgNum(y + 9)}H${dgNum(x + w)}`, class: 'sb-dg-detail' }, g)
      return
    case 'point':
      dgEl('circle', { cx: dgNum(cx), cy: dgNum(cy), r: dgNum(Math.min(w, h) / 2), class: 'sb-dg-dot' }, g)
      return
    case 'end':
      dgEl('circle', { cx: dgNum(cx), cy: dgNum(cy), r: dgNum(Math.min(w, h) / 2), class: 'sb-dg-shape' }, g)
      dgEl('circle', { cx: dgNum(cx), cy: dgNum(cy), r: dgNum(Math.min(w, h) / 2 - 4), class: 'sb-dg-dot' }, g)
      return
    case 'bar':
      dgEl('rect', { x: dgNum(x), y: dgNum(y), width: dgNum(w), height: dgNum(h), rx: 2, class: 'sb-dg-dot' }, g)
      return
    case 'actor': {
      const top = y + 2
      dgEl('circle', { cx: dgNum(cx), cy: dgNum(top + 7), r: 7, class: 'sb-dg-shape' }, g)
      dgEl(
        'path',
        {
          d: `M${dgNum(cx)} ${dgNum(top + 14)}V${dgNum(top + 28)}M${dgNum(cx - 11)} ${dgNum(top + 19)}H${dgNum(cx + 11)}M${dgNum(cx - 9)} ${dgNum(top + 39)}L${dgNum(cx)} ${dgNum(top + 28)}L${dgNum(cx + 9)} ${dgNum(top + 39)}`,
          class: 'sb-dg-detail sb-dg-figure',
        },
        g,
      )
      return
    }
    default:
      rect(4)
  }
}

function dgDrawNode(parent: Element, n: DgNode, onNodeClick: ((node: { readonly id: string; readonly label: string }) => void) | undefined): void {
  const g = dgEl('g', { class: `sb-dg-node sb-dg-node-${n.shape}` }, parent)
  dgDrawShape(g, n)
  const t = dgText(n.label)
  if (t.lines.length > 0) {
    const cy = n.shape === 'actor' ? n.y + 44 + (n.h - 44) / 2 : n.y + n.h / 2
    dgTextLines(g, t.lines, n.x + n.w / 2, cy, 'sb-dg-text')
  }
  if (onNodeClick === undefined || DG_UNCLICKABLE.has(n.shape)) return
  const name = (n.label || n.id).replace(/\s+/g, ' ')
  g.setAttribute('tabindex', '0')
  g.setAttribute('role', 'button')
  g.setAttribute('aria-label', `Comment on ${name}`)
  dgEl('title', {}, g).textContent = `Comment on ${name}`
  const fire = (): void => onNodeClick({ id: n.id, label: n.label })
  g.addEventListener('click', fire)
  g.addEventListener('keydown', (ev) => {
    if (ev instanceof KeyboardEvent && (ev.key === 'Enter' || ev.key === ' ')) {
      ev.preventDefault()
      fire()
    }
  })
}

function dgSummary(s: DgScene): string {
  if (s.type === 'sequence') {
    const people = s.nodes.filter((n) => n.shape !== 'note').length
    const messages = s.edges.filter((e) => e.lifeline !== true).length
    return `Sequence diagram: ${people} participants, ${messages} messages`
  }
  return `${s.type === 'state' ? 'State diagram' : 'Flowchart'}: ${s.nodes.length} nodes, ${s.edges.length} connections`
}

/** Draws a diagram as an inline SVG, or returns null when `dgScene` cannot handle the source. */
export function dgRender(
  kind: DgKind,
  source: string,
  opts: { readonly onNodeClick?: (node: { readonly id: string; readonly label: string }) => void } = {},
): SVGSVGElement | null {
  const scene = dgScene(kind, source)
  if (scene === null) return null
  const svg = document.createElementNS(DG_SVG_NS, 'svg')
  svg.setAttribute('viewBox', `0 0 ${scene.width} ${scene.height}`)
  svg.setAttribute('width', String(scene.width))
  svg.setAttribute('height', String(scene.height))
  svg.setAttribute('class', `sb-dg sb-dg-${scene.type}`)
  svg.style.setProperty('--dg-w', `${scene.width}px`)
  svg.setAttribute('role', 'group')
  svg.setAttribute('aria-label', dgSummary(scene))
  const frames = dgEl('g', { class: 'sb-dg-frames' }, svg)
  for (const f of scene.frames) dgDrawFrame(frames, f, scene.type)
  const edges = dgEl('g', { class: 'sb-dg-edges', 'aria-hidden': 'true' }, svg)
  for (const e of scene.edges) dgDrawEdge(edges, e, scene.type)
  const nodes = dgEl('g', { class: 'sb-dg-nodes' }, svg)
  for (const n of scene.nodes) dgDrawNode(nodes, n, opts.onNodeClick)
  const labels = dgEl('g', { class: 'sb-dg-labels' }, svg)
  for (const e of scene.edges) dgDrawEdgeLabel(labels, e, scene.type)
  return svg
}
