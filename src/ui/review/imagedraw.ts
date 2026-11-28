// Image annotation tools for the review surface: Pin (point), Box (region) and Draw (freehand drawing),
// all in normalized 0..1 coordinates over the image, plus the overlay that marks existing comments.
// Pure helpers are unit-tested without a DOM. Module-private names use the `im` prefix (one shared script scope).
import { el } from '../dom.ts'
import type { UiAnchor } from '../types.ts'

export type ImPoint = readonly [number, number]
export type ImTool = 'pin' | 'box' | 'draw'

/** Anchor caps from the contract: <= 40 strokes, <= 2000 points, the serialized anchor <= 16 KiB. */
const imMaxStrokes = 40
const imMaxPoints = 2000
const imMaxChars = 15000
export const imDefaultColor = '#ef4444'

function imRound(v: number, digits: number): number {
  const f = 10 ** digits
  return Math.round(Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0)) * f) / f
}

/** A pixel position inside a box as normalized coordinates, clamped to 0..1. */
export function imNorm(x: number, y: number, box: { readonly w: number; readonly h: number }): [number, number] {
  return [imRound(box.w > 0 ? x / box.w : 0, 4), imRound(box.h > 0 ? y / box.h : 0, 4)]
}

/** The normalized box spanned by two corners. */
export function imRegion(a: ImPoint, b: ImPoint): { x: number; y: number; w: number; h: number } {
  const x = imRound(Math.min(a[0], b[0]), 4)
  const y = imRound(Math.min(a[1], b[1]), 4)
  return { x, y, w: imRound(Math.max(a[0], b[0]) - x, 4), h: imRound(Math.max(a[1], b[1]) - y, 4) }
}

/** A stroke colour that is safe to hand to `setAttribute('stroke', ...)`: `#rrggbb` or the default. */
export function imColor(value: unknown): string {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value : imDefaultColor
}

function imSegDist(p: ImPoint, a: ImPoint, b: ImPoint): number {
  const dx = b[0] - a[0]
  const dy = b[1] - a[1]
  const len = dx * dx + dy * dy
  const t = len === 0 ? 0 : Math.min(1, Math.max(0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len))
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy))
}

/** Ramer-Douglas-Peucker simplification (iterative, so long strokes cannot overflow the stack). */
export function imSimplify(points: readonly ImPoint[], tolerance: number): ImPoint[] {
  if (points.length <= 2) return points.slice()
  const keep = new Uint8Array(points.length)
  keep[0] = 1
  keep[points.length - 1] = 1
  const stack: [number, number][] = [[0, points.length - 1]]
  while (stack.length > 0) {
    const [lo, hi] = stack.pop() as [number, number]
    let worst = -1
    let at = -1
    for (let i = lo + 1; i < hi; i += 1) {
      const d = imSegDist(points[i] as ImPoint, points[lo] as ImPoint, points[hi] as ImPoint)
      if (d > worst) {
        worst = d
        at = i
      }
    }
    if (at > 0 && worst > tolerance) {
      keep[at] = 1
      stack.push([lo, at], [at, hi])
    }
  }
  return points.filter((_, i) => keep[i] === 1)
}

function imEvery(points: readonly ImPoint[], max: number): ImPoint[] {
  if (points.length <= max) return points.slice()
  const out: ImPoint[] = []
  for (let i = 0; i < max; i += 1) out.push(points[Math.round((i * (points.length - 1)) / (max - 1))] as ImPoint)
  return out
}

/**
 * Normalizes and simplifies freehand strokes until they fit the drawing anchor caps: at most 40 strokes,
 * 2000 points in total and a compact serialized size. Every stroke keeps at least two points.
 */
export function imFitStrokes(strokes: readonly (readonly ImPoint[])[]): { points: [number, number][] }[] {
  const base = strokes
    .filter((s) => s.length > 0)
    .slice(0, imMaxStrokes)
    .map((s) => (s.length === 1 ? [s[0] as ImPoint, s[0] as ImPoint] : s.slice()))
  const pack = (list: readonly (readonly ImPoint[])[]): { points: [number, number][] }[] =>
    list.map((s) => ({ points: s.map((p): [number, number] => [imRound(p[0], 3), imRound(p[1], 3)]) }))
  const fits = (list: readonly { points: readonly unknown[] }[]): boolean =>
    list.reduce((n, s) => n + s.points.length, 0) <= imMaxPoints && JSON.stringify(list).length <= imMaxChars
  for (let tol = 0.0015; tol < 0.2; tol *= 2) {
    const out = pack(base.map((s) => imSimplify(s, tol)))
    if (fits(out)) return out
  }
  const per = Math.max(2, Math.floor(imMaxChars / 14 / Math.max(1, base.length)))
  return pack(base.map((s) => imEvery(imSimplify(s, 0.2), per)))
}

// ---------------------------------------------------------------------------------------------
// Overlay and tools
// ---------------------------------------------------------------------------------------------

const imNs = 'http://www.w3.org/2000/svg'
let imWrap: HTMLElement | null = null
let imSvg: SVGSVGElement | null = null
let imMarksG: SVGGElement | null = null
let imDraftG: SVGGElement | null = null
let imPins: HTMLElement | null = null
let imTool: ImTool | null = null
let imPending: ImPoint[][] = []
let imOnAnchor: ((anchor: UiAnchor, at: { x: number; y: number }) => void) | null = null

function imShape(tag: 'rect' | 'polyline', attrs: Record<string, string>): SVGElement {
  const node = document.createElementNS(imNs, tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
  node.setAttribute('fill', 'none')
  node.setAttribute('vector-effect', 'non-scaling-stroke')
  return node
}

function imPointsAttr(points: readonly ImPoint[]): string {
  return points.map((p) => `${p[0]},${p[1]}`).join(' ')
}

/** Adds the overlay to `wrap` (which holds the image) and routes tool gestures to `onAnchor`. */
export function imMount(wrap: HTMLElement, onAnchor: (anchor: UiAnchor, at: { x: number; y: number }) => void): void {
  imUnmount()
  imWrap = wrap
  imOnAnchor = onAnchor
  const svg = document.createElementNS(imNs, 'svg')
  svg.setAttribute('class', 'sb-im-svg')
  svg.setAttribute('viewBox', '0 0 1 1')
  svg.setAttribute('preserveAspectRatio', 'none')
  imMarksG = document.createElementNS(imNs, 'g')
  imDraftG = document.createElementNS(imNs, 'g')
  svg.append(imMarksG, imDraftG)
  imSvg = svg
  imPins = el('div', { className: 'sb-im-pins' })
  wrap.append(svg, imPins)

  let start: ImPoint | null = null
  let live: SVGElement | null = null
  let stroke: ImPoint[] = []
  const at = (ev: PointerEvent): ImPoint => {
    const r = svg.getBoundingClientRect()
    return imNorm(ev.clientX - r.left, ev.clientY - r.top, { w: r.width, h: r.height })
  }
  svg.addEventListener('pointerdown', (ev) => {
    if (imTool === null || ev.button !== 0) return
    ev.preventDefault()
    const p = at(ev)
    if (imTool === 'pin') {
      imOnAnchor?.({ type: 'point', x: p[0], y: p[1] }, { x: ev.clientX, y: ev.clientY })
      return
    }
    svg.setPointerCapture(ev.pointerId)
    start = p
    stroke = [p]
    live =
      imTool === 'box'
        ? imShape('rect', { x: String(p[0]), y: String(p[1]), width: '0', height: '0', stroke: imDefaultColor })
        : imShape('polyline', { points: imPointsAttr(stroke), stroke: imDefaultColor })
    imDraftG?.appendChild(live)
  })
  svg.addEventListener('pointermove', (ev) => {
    if (start === null || live === null) return
    const p = at(ev)
    if (imTool === 'box') {
      const r = imRegion(start, p)
      live.setAttribute('x', String(r.x))
      live.setAttribute('y', String(r.y))
      live.setAttribute('width', String(r.w))
      live.setAttribute('height', String(r.h))
    } else {
      const last = stroke[stroke.length - 1] as ImPoint
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) < 0.002 || stroke.length >= 5000) return
      stroke.push(p)
      live.setAttribute('points', imPointsAttr(stroke))
    }
  })
  const end = (ev: PointerEvent): void => {
    if (start === null) return
    const p = at(ev)
    const from = start
    start = null
    const client = { x: ev.clientX, y: ev.clientY }
    if (imTool === 'box') {
      live?.remove()
      live = null
      const r = imRegion(from, p)
      if (r.w < 0.005 || r.h < 0.005) return
      imDraftG?.appendChild(imShape('rect', { x: String(r.x), y: String(r.y), width: String(r.w), height: String(r.h), stroke: imDefaultColor }))
      imOnAnchor?.({ type: 'region', ...r }, client)
      return
    }
    live = null
    if (stroke.length > 0) imPending.push(stroke)
    stroke = []
    imOnAnchor?.({ type: 'drawing', strokes: imFitStrokes(imPending), color: imDefaultColor }, client)
  }
  svg.addEventListener('pointerup', end)
  svg.addEventListener('pointercancel', end)
}

/** Selects the active tool (null: none, the image is not interactive). */
export function imSetTool(tool: ImTool | null): void {
  imTool = tool
  if (imWrap !== null) imWrap.dataset.tool = tool ?? ''
}

/** Drops the shape being commented (after the popover saves or cancels). */
export function imClearPending(): void {
  imPending = []
  while (imDraftG?.firstChild) imDraftG.firstChild.remove()
}

/** Removes the overlay. */
export function imUnmount(): void {
  imSvg?.remove()
  imPins?.remove()
  imWrap = imSvg = imMarksG = imDraftG = imPins = null
  imPending = []
  imOnAnchor = null
}

function imPin(key: string, n: number, x: number, y: number): void {
  const pin = el('span', { className: 'sb-rv-pin', 'data-rv-mark': key }, String(n))
  pin.style.left = `${imRound(x, 4) * 100}%`
  pin.style.top = `${imRound(y, 4) * 100}%`
  imPins?.appendChild(pin)
}

/** Draws the existing comments: numbered pins, region boxes and drawings (colour only via setAttribute). */
export function imMarks(marks: readonly { readonly key: string; readonly n: number; readonly anchor: UiAnchor }[]): void {
  if (imMarksG === null || imPins === null) return
  while (imMarksG.firstChild) imMarksG.firstChild.remove()
  while (imPins.firstChild) imPins.firstChild.remove()
  for (const { key, n, anchor: a } of marks) {
    if (a.type === 'point') imPin(key, n, a.x, a.y)
    else if (a.type === 'region') {
      const r = imShape('rect', { x: String(imRound(a.x, 4)), y: String(imRound(a.y, 4)), width: String(imRound(a.w, 4)), height: String(imRound(a.h, 4)) })
      r.setAttribute('stroke', imDefaultColor)
      imMarksG.appendChild(r)
      imPin(key, n, a.x, a.y)
    } else if (a.type === 'drawing') {
      const color = imColor(a.color)
      for (const s of a.strokes.slice(0, imMaxStrokes)) {
        const line = imShape('polyline', { points: imPointsAttr(s.points.slice(0, imMaxPoints).map((p) => [imRound(p[0], 4), imRound(p[1], 4)])) })
        line.setAttribute('stroke', color)
        imMarksG.appendChild(line)
      }
      const first = a.strokes[0]?.points[0]
      if (first) imPin(key, n, first[0], first[1])
    }
  }
}
