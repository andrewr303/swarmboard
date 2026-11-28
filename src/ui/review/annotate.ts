// Annotation helpers for the review surface: anchor phrases, selection and line-range anchors, the
// untrusted HTML bridge (message validation, size clamping, pin clipping) and the comment popover.
// Pure helpers are unit-tested without a DOM. Module-private names use the `an` prefix (one shared script scope).
import { el } from '../dom.ts'
import type { UiAnchor } from '../types.ts'

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------

const anInvisibleRe = /[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g
const anBreakRe = /[\u0000-\u001f\u007f\u2028\u2029]+/g

/** One display line: controls become spaces, bidi and zero-width marks go, spaces collapse, `max` caps the length. */
export function anOneLine(text: string, max = 0): string {
  const flat = String(text ?? '').replace(anInvisibleRe, '').replace(anBreakRe, ' ').replace(/\s{2,}/g, ' ').trim()
  return max > 0 && flat.length > max ? `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}…` : flat
}

function anPct(n: number): string {
  return Number.isFinite(n) ? `${Math.round(Math.min(1, Math.max(0, n)) * 100)}%` : '?'
}

/** `m:ss` or `h:mm:ss`. */
export function anClock(seconds: number): string {
  const t = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0))
  const h = Math.floor(t / 3600)
  const m = Math.floor((t % 3600) / 60)
  const ss = String(t % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

function anQuoted(text: string | undefined, max = 120): string {
  const q = anOneLine(text ?? '', max)
  return q ? ` "${q}"` : ''
}

/** Where an annotation points, in the same words the server uses in a response. */
export function anAnchorPhrase(a: UiAnchor): string {
  switch (a.type) {
    case 'global':
      return 'general'
    case 'lines': {
      const range = a.end !== undefined && a.end !== a.start ? `lines ${a.start}-${a.end}` : `line ${a.start}`
      return `${a.file ? `${anOneLine(a.file, 120)} ` : ''}${range}${a.side ? ` (${a.side})` : ''}${anQuoted(a.quote)}`
    }
    case 'text':
      return anQuoted(a.quote).trimStart() || 'text'
    case 'element':
      return `element ${anOneLine(a.selector, 120)}${a.text ? ` (${anQuoted(a.text, 80).trimStart()})` : ''}`
    case 'point':
      return `image point x=${anPct(a.x)} y=${anPct(a.y)}`
    case 'region':
      return `image region x=${anPct(a.x)} y=${anPct(a.y)} w=${anPct(a.w)} h=${anPct(a.h)}`
    case 'drawing': {
      const pts = a.strokes.flatMap((s) => s.points)
      if (pts.length === 0) return 'drawing'
      const xs = pts.map((p) => p[0])
      const ys = pts.map((p) => p[1])
      return `drawing over x=${anPct(Math.min(...xs))}-${anPct(Math.max(...xs))} y=${anPct(Math.min(...ys))}-${anPct(Math.max(...ys))}`
    }
    case 'time':
      return `at ${anClock(a.at)}${a.end !== undefined && a.end > a.at ? `-${anClock(a.end)}` : ''}`
    case 'node':
      return `diagram node ${anOneLine(a.id, 80)}${a.label ? ` (${anQuoted(a.label, 80).trimStart()})` : ''}`
    case 'section':
      return `section ${a.index + 1}${anQuoted(a.title, 80)}`
    default:
      return 'comment'
  }
}

/** A `lines` anchor from the source ranges (`data-line`/`data-end`) of the blocks a text selection touches. */
export function anSelectionAnchor(ranges: readonly { readonly line: number; readonly end: number }[], text: string): UiAnchor | null {
  const ok = ranges.filter((r) => Number.isInteger(r.line) && r.line >= 1 && Number.isInteger(r.end))
  const quote = anOneLine(text, 500)
  if (ok.length === 0 || quote === '') return null
  const start = Math.min(...ok.map((r) => r.line))
  const end = Math.max(...ok.map((r) => Math.max(r.line, r.end)))
  return end > start ? { type: 'lines', start, end, quote } : { type: 'lines', start, quote }
}

/** Line-number clicks: a shift-click on the same file and side extends the range from the previous click. */
export function anLineRange(
  prev: { readonly key: string; readonly line: number } | null,
  key: string,
  line: number,
  shift: boolean,
): { start: number; end: number } {
  if (shift && prev !== null && prev.key === key) return { start: Math.min(prev.line, line), end: Math.max(prev.line, line) }
  return { start: line, end: line }
}

/**
 * Turns an image reference in a Markdown artifact into a same-origin artifact URL, or null.
 * Accepted: `art_<id>`, `art_<id>@<version>`, `/api/v2/artifacts/art_<id>/raw[?v=<n>]`. Anything else (remote URLs too) is null.
 */
export function anArtifactImageUrl(ref: string): string | null {
  const m =
    /^(art_[A-Za-z0-9_-]{22})(?:@(\d{1,6}))?$/.exec(ref.trim()) ??
    /^\/api\/v2\/artifacts\/(art_[A-Za-z0-9_-]{22})\/raw(?:\?v=(\d{1,6}))?$/.exec(ref.trim())
  if (m === null) return null
  return `/api/v2/artifacts/${m[1]}/raw${m[2] ? `?v=${m[2]}` : ''}`
}

export interface AnRect {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export type AnBridgeMsg =
  | { readonly type: 'ready' | 'size'; readonly height: number; readonly width: number }
  | {
      readonly type: 'pick'
      readonly selector: string
      readonly tag: string
      readonly text: string
      readonly point: { readonly x: number; readonly y: number }
      readonly rect: AnRect
      readonly doc: { readonly w: number; readonly h: number }
    }
  | { readonly type: 'rects'; readonly items: readonly { readonly id: string; readonly rect: AnRect | null }[] }

const anMaxCoord = 1e7

function anRec(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function anIn(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max
}

function anStr(v: unknown, min: number, max: number): v is string {
  return typeof v === 'string' && v.length >= min && v.length <= max
}

function anRectOf(v: unknown): AnRect | null {
  const r = anRec(v)
  if (r === null) return null
  const { x, y, w, h } = r
  return anIn(x, -anMaxCoord, anMaxCoord) && anIn(y, -anMaxCoord, anMaxCoord) && anIn(w, 0, anMaxCoord) && anIn(h, 0, anMaxCoord) ? { x, y, w, h } : null
}

/**
 * Validates a message from the HTML artifact frame. The frame's own scripts can forge anything, so this is
 * a strict shape check (unknown types, wrong types, out-of-range numbers and oversize strings are rejected).
 */
export function anBridgeMessage(data: unknown): AnBridgeMsg | null {
  const d = anRec(data)
  if (d === null || d['sb'] !== 1) return null
  const type = d['type']
  if (type === 'ready' || type === 'size') {
    const { height, width } = d
    return anIn(height, 0, Number.MAX_SAFE_INTEGER) && anIn(width, 0, Number.MAX_SAFE_INTEGER) ? { type, height, width } : null
  }
  if (type === 'pick') {
    const point = anRec(d['point'])
    const doc = anRec(d['doc'])
    const rect = anRectOf(d['rect'])
    const { selector, tag, text } = d
    if (!anStr(selector, 1, 1024) || !anStr(tag, 0, 40) || !anStr(text, 0, 400) || point === null || doc === null || rect === null) return null
    const { x, y } = point
    const { w, h } = doc
    if (!anIn(x, 0, 1) || !anIn(y, 0, 1) || !anIn(w, 0, anMaxCoord) || !anIn(h, 0, anMaxCoord)) return null
    return { type, selector, tag, text, point: { x, y }, rect, doc: { w, h } }
  }
  if (type === 'rects') {
    const items = d['items']
    if (!Array.isArray(items) || items.length > 500) return null
    const out: { id: string; rect: AnRect | null }[] = []
    for (const item of items) {
      const it = anRec(item)
      if (it === null || !anStr(it['id'], 1, 100)) return null
      const rect = it['rect'] === null ? null : anRectOf(it['rect'])
      if (rect === null && it['rect'] !== null) return null
      out.push({ id: it['id'], rect })
    }
    return { type, items: out }
  }
  return null
}

/** Frame size from an untrusted report: height 1..200000 px but never below the pane, width 1..pane width. */
export function anClampSize(
  report: { readonly height: number; readonly width: number },
  pane: { readonly width: number; readonly height: number },
): { height: number; width: number } {
  const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, Number.isFinite(v) ? Math.round(v) : lo))
  const maxW = Math.max(1, Math.floor(pane.width))
  return { height: Math.max(clamp(report.height, 1, 200000), clamp(pane.height, 0, 200000)), width: clamp(report.width, 1, maxW) }
}

/** A pin position inside the frame box from a reported element rect, or null when it falls outside the box. */
export function anPinPos(
  rect: AnRect,
  point: { readonly x: number; readonly y: number } | undefined,
  box: { readonly w: number; readonly h: number },
): { x: number; y: number } | null {
  const x = rect.x + (point ? point.x : 0) * rect.w
  const y = rect.y + (point ? point.y : 0) * rect.h
  return x >= 0 && y >= 0 && x <= box.w && y <= box.h ? { x, y } : null
}

// ---------------------------------------------------------------------------------------------
// Comment popover and the floating "Comment" button (one of each at a time)
// ---------------------------------------------------------------------------------------------

export interface AnPopoverInput {
  /** The anchor phrase, shown as plain text. */
  readonly phrase: string
  /** Viewport position to open at. */
  readonly at: { readonly x: number; readonly y: number }
  readonly body?: string
  /** Element picks: the selector and text the frame reported, shown and editable before saving. */
  readonly element?: { readonly selector: string; readonly text: string }
  readonly onSave: (body: string, element?: { selector: string; text: string }) => void
  readonly onCancel?: () => void
}

let anPop: HTMLElement | null = null
let anPopPhrase: HTMLElement | null = null
let anPopCancel: (() => void) | undefined
let anBtn: HTMLButtonElement | null = null

function anPlace(node: HTMLElement, at: { readonly x: number; readonly y: number }): void {
  const w = node.offsetWidth || 320
  const h = node.offsetHeight || 160
  const vw = window.innerWidth
  const vh = window.innerHeight
  const left = Math.min(Math.max(8, at.x), Math.max(8, vw - w - 8))
  const top = at.y + 10 + h > vh - 8 ? Math.max(8, at.y - h - 10) : at.y + 10
  node.style.left = `${Math.round(left)}px`
  node.style.top = `${Math.round(top)}px`
}

/** True while the popover is open. */
export function anIsOpen(): boolean {
  return anPop !== null
}

/** Updates the anchor phrase of the open popover (a drawing that grows while it is open). */
export function anSetPhrase(phrase: string): void {
  if (anPopPhrase !== null) anPopPhrase.textContent = phrase
}

/** Closes the popover (as a cancel). Returns false when none was open. */
export function anClose(): boolean {
  if (anPop === null) return false
  const cancel = anPopCancel
  anPop.remove()
  anPop = null
  anPopPhrase = null
  anPopCancel = undefined
  cancel?.()
  return true
}

/** Opens the comment popover; an open one is replaced, keeping its typed text when `body` is not given. */
export function anOpen(input: AnPopoverInput): void {
  const kept = anPop?.querySelector('textarea')?.value ?? ''
  if (anPop !== null) {
    anPop.remove()
    anPop = null
  }
  anHideButton()
  const text = el('textarea', { className: 'sb-rv-pop-text', rows: 3, maxlength: 4000, placeholder: 'Add a comment', 'aria-label': 'Comment' })
  text.value = input.body ?? kept
  const sel = input.element ? el('input', { className: 'sb-rv-pop-field', maxlength: 1024, 'aria-label': 'Selector', spellcheck: 'false' }) : null
  const txt = input.element ? el('input', { className: 'sb-rv-pop-field', maxlength: 400, 'aria-label': 'Element text' }) : null
  if (sel !== null && txt !== null && input.element) {
    sel.value = input.element.selector
    txt.value = input.element.text
  }
  const save = el('button', { type: 'button', className: 'sb-rv-btn sb-rv-primary' }, 'Save')
  const cancel = el('button', { type: 'button', className: 'sb-rv-btn' }, 'Cancel')
  const sync = (): void => {
    save.disabled = text.value.trim() === '' || (sel !== null && sel.value.trim() === '')
  }
  const doSave = (): void => {
    sync()
    if (save.disabled) return
    const body = text.value.trim().slice(0, 4000)
    const element = sel !== null && txt !== null ? { selector: sel.value.trim(), text: anOneLine(txt.value, 400) } : undefined
    anPopCancel = undefined
    anPop?.remove()
    anPop = null
    anPopPhrase = null
    input.onSave(body, element)
  }
  text.addEventListener('input', sync)
  sel?.addEventListener('input', sync)
  text.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault()
      doSave()
    }
  })
  save.addEventListener('click', doSave)
  cancel.addEventListener('click', () => anClose())
  anPopPhrase = el('p', { className: 'sb-rv-pop-anchor' }, input.phrase)
  anPop = el(
    'div',
    { className: 'sb-rv-pop', role: 'dialog', 'aria-label': 'Comment' },
    anPopPhrase,
    sel !== null && txt !== null
      ? el('div', { className: 'sb-rv-pop-el' }, el('label', {}, 'Selector', sel), el('label', {}, 'Text', txt))
      : null,
    text,
    el('div', { className: 'sb-rv-pop-row' }, cancel, save),
  )
  anPopCancel = input.onCancel
  document.body.appendChild(anPop)
  anPlace(anPop, input.at)
  sync()
  text.focus()
}

/** Shows the floating "Comment" button for a text selection. */
export function anShowButton(at: { readonly x: number; readonly y: number }, onClick: () => void): void {
  anHideButton()
  const btn = el('button', { type: 'button', className: 'sb-rv-cbtn' }, 'Comment')
  btn.addEventListener('mousedown', (ev) => ev.preventDefault())
  btn.addEventListener('click', () => {
    anHideButton()
    onClick()
  })
  anBtn = btn
  document.body.appendChild(btn)
  anPlace(btn, at)
}

/** Hides the floating button. Returns false when it was not shown. */
export function anHideButton(): boolean {
  if (anBtn === null) return false
  anBtn.remove()
  anBtn = null
  return true
}
