// Unit tests for the dependency-free diagram renderer's pure half: parsing Mermaid flowchart, sequence and
// state diagrams and Graphviz into a laid-out scene, plus the text measurement it relies on. The test
// environment has no DOM; dgRender is exercised in the browser.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { dgLines, dgScene, dgTextWidth } from '../../src/ui/review/diagram.ts'
import type { DgEdge, DgKind, DgNode, DgPt, DgScene } from '../../src/ui/review/diagram.ts'

interface Box {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

function scene(kind: DgKind, source: string): DgScene {
  const s = dgScene(kind, source)
  if (s === null) throw new Error(`no scene for:\n${source}`)
  return s
}

function node(s: DgScene, id: string): DgNode {
  const n = s.nodes.find((x) => x.id === id)
  if (n === undefined) throw new Error(`missing node ${id}`)
  return n
}

function edge(s: DgScene, from: string, to: string): DgEdge {
  const e = s.edges.find((x) => x.from === from && x.to === to && x.lifeline !== true)
  if (e === undefined) throw new Error(`missing edge ${from} -> ${to}`)
  return e
}

function overlaps(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

function contains(outer: Box, inner: Box): boolean {
  return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h
}

function onBorder(p: DgPt, r: Box, tol = 0.75): boolean {
  const inOuter = p[0] >= r.x - tol && p[0] <= r.x + r.w + tol && p[1] >= r.y - tol && p[1] <= r.y + r.h + tol
  const inInner = p[0] > r.x + tol && p[0] < r.x + r.w - tol && p[1] > r.y + tol && p[1] < r.y + r.h - tol
  return inOuter && !inInner
}

/** Invariants every scene must hold: drawing inside the canvas, no two nodes on top of each other. */
function expectSane(s: DgScene): void {
  const inCanvas = (b: Box): boolean => b.x >= 0 && b.y >= 0 && b.x + b.w <= s.width && b.y + b.h <= s.height
  for (const n of s.nodes) expect(inCanvas(n), `node ${n.id} inside canvas`).toBe(true)
  for (const f of s.frames) expect(inCanvas(f), `frame ${f.label} inside canvas`).toBe(true)
  for (const e of s.edges) {
    expect(e.points.length).toBeGreaterThanOrEqual(2)
    for (const p of e.points) expect(inCanvas({ x: p[0], y: p[1], w: 0, h: 0 })).toBe(true)
  }
  const solid = s.nodes.filter((n) => n.shape !== 'note' || s.type !== 'sequence')
  for (let i = 0; i < solid.length; i++) {
    for (let j = i + 1; j < solid.length; j++) {
      const a = solid[i] as DgNode
      const b = solid[j] as DgNode
      expect(overlaps(a, b), `${a.id} overlaps ${b.id}`).toBe(false)
    }
  }
}

function mermaidFences(path: string): string[] {
  return [...readFileSync(path, 'utf8').matchAll(/```mermaid\n([\s\S]*?)```/g)].map((m) => m[1] ?? '')
}

describe('text measurement', () => {
  it('measures wider text as wider and grows with length', () => {
    expect(dgTextWidth('')).toBe(0)
    expect(dgTextWidth('WWWW')).toBeGreaterThan(dgTextWidth('iiii'))
    expect(dgTextWidth('hello world')).toBeGreaterThan(dgTextWidth('hello'))
  })

  it('keeps explicit breaks and wraps long labels at 200px', () => {
    expect(dgLines('one\ntwo')).toEqual(['one', 'two'])
    const lines = dgLines('Claude Code / Codex / AndrewCode / Cursor / OpenCode / AGY and several more harness names')
    expect(lines.length).toBeGreaterThan(1)
    for (const line of lines) expect(dgTextWidth(line)).toBeLessThanOrEqual(200)
  })

  it('chunks a single overlong word and caps the line count', () => {
    for (const line of dgLines(`https://example.com/${'a'.repeat(120)}`)) expect(dgTextWidth(line)).toBeLessThanOrEqual(200)
    const many = dgLines(Array.from({ length: 20 }, (_, i) => `line${i}`).join('\n'))
    expect(many).toHaveLength(8)
    expect(many[7]).toMatch(/…$/)
  })
})

describe('mermaid flowchart', () => {
  const SHAPES = `flowchart TD
    A[Start] --> B{Is it?}
    B -->|Yes| C(Round)
    B -- No --> D([Stadium])
    C --> E((Circle))
    D -.-> E
    E ==> F[[Sub]]
    F --x G>Flag]
    G --- H[(DB)]
    H <--> I{{Hex}}`

  it('reads node shapes and labels', () => {
    const s = scene('mermaid', SHAPES)
    expect(s.type).toBe('flowchart')
    const shapes = Object.fromEntries(s.nodes.map((n) => [n.id, n.shape]))
    expect(shapes).toEqual({
      A: 'rect',
      B: 'diamond',
      C: 'round',
      D: 'stadium',
      E: 'circle',
      F: 'subroutine',
      G: 'flag',
      H: 'cylinder',
      I: 'hexagon',
    })
    expect(node(s, 'B').label).toBe('Is it?')
    expectSane(s)
  })

  it('reads link styles, heads and labels', () => {
    const s = scene('mermaid', SHAPES)
    expect(s.edges).toHaveLength(9)
    expect(edge(s, 'B', 'C')).toMatchObject({ label: 'Yes', style: 'solid', arrow: 'arrow' })
    expect(edge(s, 'B', 'D')).toMatchObject({ label: 'No', style: 'solid', arrow: 'arrow' })
    expect(edge(s, 'D', 'E')).toMatchObject({ style: 'dashed', arrow: 'arrow', labelAt: null })
    expect(edge(s, 'E', 'F')).toMatchObject({ style: 'thick', arrow: 'arrow' })
    expect(edge(s, 'F', 'G')).toMatchObject({ arrow: 'cross' })
    expect(edge(s, 'G', 'H')).toMatchObject({ arrow: 'none' })
    expect(edge(s, 'H', 'I')).toMatchObject({ arrow: 'both' })
    expect(edge(s, 'B', 'C').labelAt).not.toBeNull()
  })

  it('lays ranks top to bottom with edges starting and ending on node borders', () => {
    const s = scene('mermaid', SHAPES)
    const y = (id: string): number => node(s, id).y
    expect(y('A')).toBeLessThan(y('B'))
    expect(y('B')).toBeLessThan(y('C'))
    expect(y('C')).toBeLessThan(y('E'))
    expect(y('D')).toBeLessThan(y('E'))
    const ab = edge(s, 'A', 'B')
    expect(onBorder(ab.points[0] as DgPt, node(s, 'A'))).toBe(true)
    const b = node(s, 'B')
    const [ex, ey] = ab.points.at(-1) as DgPt
    const diamond = Math.abs(ex - (b.x + b.w / 2)) / (b.w / 2) + Math.abs(ey - (b.y + b.h / 2)) / (b.h / 2)
    expect(diamond).toBeCloseTo(1, 1)
  })

  it('honours the direction keyword', () => {
    const lr = scene('mermaid', 'flowchart LR\n A --> B --> C')
    expect(node(lr, 'A').x).toBeLessThan(node(lr, 'B').x)
    expect(node(lr, 'B').x).toBeLessThan(node(lr, 'C').x)
    const bt = scene('mermaid', 'graph BT\n A --> B')
    expect(node(bt, 'A').y).toBeGreaterThan(node(bt, 'B').y)
    const rl = scene('mermaid', 'flowchart RL\n A --> B')
    expect(node(rl, 'A').x).toBeGreaterThan(node(rl, 'B').x)
  })

  it('expands & groups and chains, and accepts semicolons', () => {
    const s = scene('mermaid', 'flowchart LR\n A & B --> C --> D & E')
    expect(s.edges.map((e) => `${e.from}${e.to}`).sort()).toEqual(['AC', 'BC', 'CD', 'CE'])
    const semis = scene('mermaid', 'graph LR; A-->B; B-->C;')
    expect(semis.edges).toHaveLength(2)
  })

  it('cleans labels without ever keeping markup', () => {
    const s = scene(
      'mermaid',
      'flowchart TD\n A["Line one<br/>Line two"]\n B["<b>bold</b> &amp; #quot;q#quot;"]\n C["`**Bold** text`"]\n D["<script>alert(1)</script>"]',
    )
    expect(node(s, 'A').label).toBe('Line one\nLine two')
    expect(node(s, 'B').label).toBe('bold & "q"')
    expect(node(s, 'C').label).toBe('Bold text')
    expect(node(s, 'D').label).toBe('alert(1)')
  })

  it('makes longer links span more ranks', () => {
    const short = scene('mermaid', 'flowchart TD\n A --> B')
    const long = scene('mermaid', 'flowchart TD\n A ----> B')
    const gap = (s: DgScene): number => node(s, 'B').y - node(s, 'A').y
    expect(gap(long)).toBeGreaterThan(gap(short))
  })

  it('uses invisible links for layout without drawing them', () => {
    const s = scene('mermaid', 'flowchart TD\n A ~~~ B')
    expect(s.edges).toHaveLength(0)
    expect(node(s, 'B').y).toBeGreaterThan(node(s, 'A').y)
  })

  it('still lays out cycles and self loops', () => {
    const s = scene('mermaid', 'flowchart TD\n A-->B-->C-->A\n C-->C')
    expectSane(s)
    const ca = edge(s, 'C', 'A')
    expect(onBorder(ca.points.at(-1) as DgPt, node(s, 'A'))).toBe(true)
    expect(edge(s, 'C', 'C').points.length).toBe(4)
  })

  it('draws subgraphs as frames that hold their members and never overlap', () => {
    const [readme] = mermaidFences(fileURLToPath(new URL('../../README.md', import.meta.url)))
    const s = scene('mermaid', readme ?? '')
    expect(s.nodes).toHaveLength(11)
    expect(s.edges).toHaveLength(12)
    expect(s.frames.map((f) => f.label).sort()).toEqual([
      'Agent Harnesses & Humans',
      'Local Interfaces',
      'Single-File Storage (~/.local/state/swarmboard/global/)',
      'Swarmboard Runtime',
    ])
    const frame = (label: string): Box => s.frames.find((f) => f.label === label) as Box
    for (const id of ['H1', 'H2', 'H3']) expect(contains(frame('Agent Harnesses & Humans'), node(s, id))).toBe(true)
    for (const id of ['D', 'WQ', 'M1', 'CORE']) expect(contains(frame('Swarmboard Runtime'), node(s, id))).toBe(true)
    for (let i = 0; i < s.frames.length; i++) {
      for (let j = i + 1; j < s.frames.length; j++) expect(overlaps(s.frames[i] as Box, s.frames[j] as Box)).toBe(false)
    }
    expect(edge(s, 'MCP', 'M1')).toMatchObject({ style: 'dashed', label: 'direct fallback' })
    expectSane(s)
  })

  it('fans out edge ends that meet the same side of a node', () => {
    const [readme] = mermaidFences(fileURLToPath(new URL('../../README.md', import.meta.url)))
    const s = scene('mermaid', readme ?? '')
    const d = node(s, 'D')
    const ends = s.edges.filter((e) => e.to === 'D').map((e) => e.points.at(-1) as DgPt)
    expect(ends).toHaveLength(3)
    for (const p of ends) expect(onBorder(p, d)).toBe(true)
    const ys = ends.map((p) => p[1]).sort((a, b) => a - b)
    for (let i = 1; i < ys.length; i++) expect((ys[i] ?? 0) - (ys[i - 1] ?? 0)).toBeGreaterThanOrEqual(8)
    const fan = scene('mermaid', 'flowchart TD\n A --> X\n B --> X\n C --> X')
    const xs = fan.edges.map((e) => (e.points.at(-1) as DgPt)[0]).sort((a, b) => a - b)
    expect(new Set(xs).size).toBe(3)
    for (const e of fan.edges) expect(onBorder(e.points.at(-1) as DgPt, node(fan, 'X'))).toBe(true)
  })

  it('renders every mermaid block in the docs', () => {
    const fences = [
      ...mermaidFences(fileURLToPath(new URL('../../README.md', import.meta.url))),
      ...mermaidFences(fileURLToPath(new URL('../../docs/architecture.md', import.meta.url))),
    ]
    expect(fences.length).toBeGreaterThanOrEqual(2)
    for (const f of fences) expectSane(scene('mermaid', f))
  })

  it('attaches edges that name a subgraph to its frame, and nests frames', () => {
    const s = scene('mermaid', 'flowchart TD\n X --> S\n subgraph S [Group]\n A --> B\n subgraph T [Inner]\n C\n end\n end')
    expect(s.nodes.map((n) => n.id).sort()).toEqual(['A', 'B', 'C', 'X'])
    const outer = s.frames.find((f) => f.label === 'Group') as Box
    const inner = s.frames.find((f) => f.label === 'Inner') as Box
    expect(contains(outer, inner)).toBe(true)
    expect(contains(inner, node(s, 'C'))).toBe(true)
    expect(onBorder(edge(s, 'X', 'S').points.at(-1) as DgPt, outer)).toBe(true)
    expectSane(s)
  })

  it('is deterministic', () => {
    expect(JSON.stringify(scene('mermaid', SHAPES))).toBe(JSON.stringify(scene('mermaid', SHAPES)))
  })
})

describe('mermaid sequence diagram', () => {
  const SEQ = `sequenceDiagram
    autonumber
    actor U as User
    participant W as Web
    participant API
    U->>W: Open page
    W->>+API: GET /items
    API-->>-W: 200 OK
    loop Every minute
      W->>API: poll
    end
    alt cache hit
      W->>W: render cached
    else miss
      W-xAPI: fetch
    end
    Note right of API: rate limited
    Note over U,W: session`

  it('places participants in order with lifelines', () => {
    const s = scene('mermaid', SEQ)
    expect(s.type).toBe('sequence')
    const [u, w, api] = ['U', 'W', 'API'].map((id) => node(s, id))
    expect(u?.shape).toBe('actor')
    expect(u?.label).toBe('User')
    expect((u as DgNode).x).toBeLessThan((w as DgNode).x)
    expect((w as DgNode).x).toBeLessThan((api as DgNode).x)
    expect(s.edges.filter((e) => e.lifeline === true)).toHaveLength(3)
    expectSane(s)
  })

  it('numbers and styles messages top to bottom', () => {
    const s = scene('mermaid', SEQ)
    const msgs = s.edges.filter((e) => e.lifeline !== true)
    expect(msgs.map((e) => e.label)).toEqual(['1. Open page', '2. GET /items', '3. 200 OK', '4. poll', '5. render cached', '6. fetch'])
    expect(msgs[2]).toMatchObject({ style: 'dashed', arrow: 'arrow' })
    expect(msgs[5]).toMatchObject({ arrow: 'cross' })
    expect(msgs[4]?.points).toHaveLength(4)
    const ys = msgs.map((e) => e.points[0]?.[1] ?? 0)
    expect([...ys].sort((a, b) => a - b)).toEqual(ys)
  })

  it('frames blocks, stacking else sections under their alt', () => {
    const s = scene('mermaid', SEQ)
    expect(s.frames.map((f) => f.label).sort()).toEqual(['alt cache hit', 'else miss', 'loop Every minute'])
    const alt = s.frames.find((f) => f.label === 'alt cache hit') as Box
    const other = s.frames.find((f) => f.label === 'else miss') as Box
    expect(other.x).toBe(alt.x)
    expect(other.w).toBe(alt.w)
    expect(other.y).toBeCloseTo(alt.y + alt.h, 0)
  })

  it('places notes beside or across lifelines', () => {
    const s = scene('mermaid', SEQ)
    const notes = s.nodes.filter((n) => n.shape === 'note')
    expect(notes.map((n) => n.label)).toEqual(['rate limited', 'session'])
    const api = node(s, 'API')
    expect(notes[0]?.x).toBeGreaterThan(api.x + api.w / 2)
    const [u, w] = [node(s, 'U'), node(s, 'W')]
    const over = notes[1] as DgNode
    expect(over.x).toBeLessThan(u.x + u.w / 2)
    expect(over.x + over.w).toBeGreaterThan(w.x + w.w / 2)
  })

  it('rejects unbalanced blocks and unknown statements', () => {
    expect(dgScene('mermaid', 'sequenceDiagram\n loop x\n A->>B: y')).toBeNull()
    expect(dgScene('mermaid', 'sequenceDiagram\n A->>B: y\n end')).toBeNull()
    expect(dgScene('mermaid', 'sequenceDiagram\n A ==> B')).toBeNull()
  })
})

describe('mermaid state diagram', () => {
  const STATE = `stateDiagram-v2
    direction LR
    [*] --> Idle
    Idle --> Running : start
    state Running {
      [*] --> Working
      Working --> Paused : pause
      Paused --> Working : resume
    }
    Running --> check
    state check <<choice>>
    check --> [*]
    Idle : waiting for input
    note right of Idle : first state`

  it('reads start and end markers, composite states and descriptions', () => {
    const s = scene('mermaid', STATE)
    expect(s.type).toBe('state')
    expect(s.nodes.filter((n) => n.shape === 'point')).toHaveLength(2)
    expect(s.nodes.filter((n) => n.shape === 'end')).toHaveLength(1)
    expect(node(s, 'Idle')).toMatchObject({ shape: 'round', label: 'Idle\nwaiting for input' })
    expect(node(s, 'check')).toMatchObject({ shape: 'diamond', label: '' })
    const running = s.frames.find((f) => f.label === 'Running') as Box
    expect(contains(running, node(s, 'Working'))).toBe(true)
    expect(contains(running, node(s, 'Paused'))).toBe(true)
    expect(s.nodes.some((n) => n.id === 'Running')).toBe(false)
    expect(onBorder(edge(s, 'Running', 'check').points[0] as DgPt, running)).toBe(true)
    expectSane(s)
  })

  it('lays left to right and attaches notes with a dashed link', () => {
    const s = scene('mermaid', STATE)
    expect(node(s, 'Idle').x).toBeLessThan((s.frames[0] as Box).x)
    const note = s.nodes.find((n) => n.shape === 'note') as DgNode
    expect(note.label).toBe('first state')
    expect(edge(s, 'Idle', note.id)).toMatchObject({ style: 'dashed', arrow: 'none' })
  })

  it('reads multi-line notes and rejects unclosed composites', () => {
    const s = scene('mermaid', 'stateDiagram\n A --> B\n note left of B\n line one\n line two\n end note')
    expect(s.nodes.find((n) => n.shape === 'note')?.label).toBe('line one\nline two')
    expect(dgScene('mermaid', 'stateDiagram-v2\n state X {\n A --> B')).toBeNull()
  })
})

describe('graphviz', () => {
  const DOT = `// comment
    digraph G {
      rankdir=LR; /* block */
      node [shape=box];
      a [label="Start\\nhere"];
      b [shape=diamond, label="ok?"];
      a -> b [label="go"];
      b -> c [style=dashed];
      b -> d [dir=both];
      subgraph cluster_x { label="Workers"; c; d [shape=circle]; }
      e [shape=point];
      d -> e [arrowhead=none];
      "quoted id" -> a;
    }`

  it('reads attributes, defaults and direction', () => {
    const s = scene('graphviz', DOT)
    expect(node(s, 'a')).toMatchObject({ label: 'Start\nhere', shape: 'rect' })
    expect(node(s, 'b')).toMatchObject({ label: 'ok?', shape: 'diamond' })
    expect(node(s, 'd').shape).toBe('circle')
    expect(node(s, 'e')).toMatchObject({ shape: 'point', label: '' })
    expect(node(s, 'quoted id').shape).toBe('rect')
    expect(node(s, 'a').x).toBeLessThan(node(s, 'b').x)
    expect(edge(s, 'a', 'b')).toMatchObject({ label: 'go', arrow: 'arrow' })
    expect(edge(s, 'b', 'c').style).toBe('dashed')
    expect(edge(s, 'b', 'd').arrow).toBe('both')
    expect(edge(s, 'd', 'e').arrow).toBe('none')
    expectSane(s)
  })

  it('frames cluster subgraphs only', () => {
    const s = scene('graphviz', DOT)
    expect(s.frames).toHaveLength(1)
    const workers = s.frames[0] as Box
    expect(s.frames[0]?.label).toBe('Workers')
    expect(contains(workers, node(s, 'c'))).toBe(true)
    expect(contains(workers, node(s, 'd'))).toBe(true)
    expect(contains(workers, node(s, 'a'))).toBe(false)
    expect(scene('graphviz', 'digraph { subgraph s { x -> y } }').frames).toHaveLength(0)
  })

  it('handles undirected graphs, subgraph operands, HTML and record labels', () => {
    const g = scene('graphviz', 'graph { a -- b -- c; {a b} -- d }')
    expect(g.edges).toHaveLength(4)
    expect(g.edges.every((e) => e.arrow === 'none')).toBe(true)
    expect(node(g, 'a').shape).toBe('stadium')
    const html = scene('graphviz', 'digraph { x [label=<<b>Hi</b><br/>there &amp; you>]; r [shape=record, label="{left|<p> right}"] }')
    expect(node(html, 'x').label).toBe('Hi\nthere & you')
    expect(node(html, 'r').label).toBe('left\nright')
    const concat = scene('graphviz', 'digraph { "a" + "b" -> c }')
    expect(node(concat, 'ab').id).toBe('ab')
  })

  it('rejects malformed graphs', () => {
    for (const src of ['digraph {', 'not a graph', 'digraph { a -> }', 'digraph { a [label=] }', 'digraph { "open }']) {
      expect(dgScene('graphviz', src), src).toBeNull()
    }
  })
})

describe('unsupported input', () => {
  it.each([
    'pie title Pets\n "Dogs" : 386',
    'gantt\n title x',
    'erDiagram\n A ||--o{ B : has',
    'flowchart TD\n A --> ',
    'flowchart TD\n A[unclosed',
    'flowchart TD\n subgraph X\n A',
    'flowchart TD\n end',
    'flowchart-elk TD\n A --> B',
    '',
  ])('returns null for %j', (src) => {
    expect(dgScene('mermaid', src)).toBeNull()
  })

  it('stays fast on input built to make regexes backtrack', () => {
    const spaces = (n: number): string => ' '.repeat(n)
    const hostile = [
      ['mermaid', `flowchart TD\nA -- ${spaces(1900)} x`],
      ['mermaid', `flowchart TD\nA -- ${spaces(60000)} x`],
      ['mermaid', `flowchart TD\nsubgraph A[${spaces(60000)}x\nB\nend`],
      ['mermaid', `stateDiagram-v2\nstate X${spaces(1900)}y`],
      ['mermaid', `sequenceDiagram\nA->>${spaces(1900)})`],
      ['mermaid', `stateDiagram\n${'a-->'.repeat(16000)}a z`],
      ['mermaid', `flowchart TD\n${Array.from({ length: 200 }, (_, i) => `N${i}`).join(' & ')} --> ${Array.from({ length: 200 }, (_, i) => `M${i}`).join(' & ')}`],
      ['graphviz', `digraph { {${Array.from({ length: 3000 }, (_, i) => `a${i}`).join(' ')}} -> {${Array.from({ length: 3000 }, (_, i) => `b${i}`).join(' ')}} }`],
    ] as const
    for (const [kind, src] of hostile) {
      const t0 = performance.now()
      expect(dgScene(kind, src)).toBeNull()
      expect(performance.now() - t0, src.slice(0, 40)).toBeLessThan(250)
    }
    // An unclosed `[` under the length cap is a legal plain title, so this one draws; it must still be fast.
    const t0 = performance.now()
    expect(dgScene('mermaid', `flowchart TD\nsubgraph A[${spaces(1900)}x\nB\nend`)?.frames).toHaveLength(1)
    expect(performance.now() - t0).toBeLessThan(250)
  })

  it('still reads every text-link form after the linear scanner rewrite', () => {
    const s = scene('mermaid', 'flowchart LR\n A -- plain words --> B\n B -. maybe .-> C\n C == go ==> D\n D -- no-arrow --- E\n E -- x--y label --x F')
    expect(edge(s, 'A', 'B')).toMatchObject({ label: 'plain words', style: 'solid', arrow: 'arrow' })
    expect(edge(s, 'B', 'C')).toMatchObject({ label: 'maybe', style: 'dashed', arrow: 'arrow' })
    expect(edge(s, 'C', 'D')).toMatchObject({ label: 'go', style: 'thick', arrow: 'arrow' })
    expect(edge(s, 'D', 'E')).toMatchObject({ label: 'no-arrow', arrow: 'none' })
    expect(edge(s, 'E', 'F')).toMatchObject({ label: 'x--y label', arrow: 'cross' })
    expect(dgScene('mermaid', 'flowchart LR\n A --  --> B')).toBeNull()
  })

  it('refuses oversized sources and graphs', () => {
    expect(dgScene('mermaid', `flowchart TD\n${'A --> B\n'.repeat(9000)}`)).toBeNull()
    const big = ['flowchart TD', ...Array.from({ length: 250 }, (_, i) => `N${i} --> N${i + 1}`)].join('\n')
    expect(dgScene('mermaid', big)).toBeNull()
  })

  it('skips Mermaid front matter, comments and styling statements', () => {
    const s = scene('mermaid', '---\ntitle: Demo\n---\n%% a comment\nflowchart TD\n classDef hot fill:#f00\n A:::hot --> B\n style B fill:#0f0\n click A "https://example.com"')
    expect(s.nodes.map((n) => n.id)).toEqual(['A', 'B'])
  })
})
