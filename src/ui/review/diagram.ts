// Dependency-free diagram renderer: a Mermaid and Graphviz subset to SVG.
// STUB with the final signatures; the diagram task replaces the bodies. Module-private helpers use the `dg` prefix.

export type DgKind = 'mermaid' | 'graphviz'

export interface DgNode {
  readonly id: string
  readonly label: string
  readonly shape: 'rect' | 'round' | 'stadium' | 'diamond' | 'circle' | 'subroutine' | 'flag' | 'actor' | 'note' | 'point'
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
  readonly arrow: 'none' | 'arrow' | 'cross'
  readonly points: readonly (readonly [number, number])[]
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

/** Parses and lays out a diagram. Returns null for a diagram type or syntax this renderer does not support. */
export function dgScene(kind: DgKind, source: string): DgScene | null {
  void kind
  void source
  return null
}

/** Draws a diagram as an inline SVG, or returns null when `dgScene` cannot handle the source. */
export function dgRender(
  kind: DgKind,
  source: string,
  opts: { readonly onNodeClick?: (node: { readonly id: string; readonly label: string }) => void } = {},
): SVGSVGElement | null {
  void opts
  return dgScene(kind, source) === null ? null : null
}
