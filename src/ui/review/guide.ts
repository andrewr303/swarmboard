// Guided review viewer: a `swarmboard-review` JSON artifact rendered as sections in reading order, each
// with a Markdown summary, per-file summaries and the real diff, plus per-section "Reviewed" checkboxes.
// gdParse is a pure guard over untrusted JSON (unit-tested). Module-private names use the `gd` prefix.
import { el } from '../dom.ts'
import { dfParse, dfRenderFile, dfStats } from './diff.ts'
import type { DfFile } from './diff.ts'
import { mdRender } from './markdown.ts'

export interface GdNote {
  readonly start: number
  readonly end?: number
  readonly side?: 'old' | 'new'
  readonly text: string
}

export interface GdFile {
  readonly path: string
  readonly summary?: string
  readonly notes: readonly GdNote[]
}

export interface GdSection {
  readonly title: string
  readonly summary: string
  readonly files: readonly GdFile[]
}

export interface GdGuide {
  readonly title: string
  readonly intent?: string
  readonly base?: string
  readonly head?: string
  readonly sections: readonly GdSection[]
  readonly patch: string
}

const gdPatchMax = 3 * 1024 * 1024

function gdRec(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function gdText(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v !== '' ? v.slice(0, max) : undefined
}

function gdNoteOf(v: unknown): GdNote | null {
  const n = gdRec(v)
  if (n === null) return null
  const start = n['start']
  const end = n['end']
  const side = n['side']
  const text = gdText(n['text'], 1000)
  if (typeof start !== 'number' || !Number.isInteger(start) || start < 1 || text === undefined) return null
  return {
    start,
    ...(typeof end === 'number' && Number.isInteger(end) && end >= start ? { end } : {}),
    ...(side === 'old' || side === 'new' ? { side } : {}),
    text,
  }
}

/**
 * Parses the raw bytes of a review artifact. Returns null unless it is a `swarmboard-review` version 1
 * object with at least one titled section and a string patch; malformed files and notes are skipped.
 */
export function gdParse(raw: string): GdGuide | null {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return null
  }
  const g = gdRec(json)
  if (g === null || g['kind'] !== 'swarmboard-review' || g['version'] !== 1) return null
  const patch = g['patch']
  const list = g['sections']
  if (typeof patch !== 'string' || patch.length > gdPatchMax || !Array.isArray(list) || list.length === 0 || list.length > 50) return null
  const sections: GdSection[] = []
  for (const item of list) {
    const s = gdRec(item)
    const title = gdText(s?.['title'], 200)
    if (s === null || title === undefined) return null
    const files: GdFile[] = []
    for (const f of Array.isArray(s['files']) ? s['files'].slice(0, 500) : []) {
      const r = gdRec(f)
      const path = gdText(r?.['path'], 512)
      if (r === null || path === undefined) continue
      const summary = gdText(r['summary'], 600)
      const notes = (Array.isArray(r['notes']) ? r['notes'].slice(0, 50) : []).map(gdNoteOf).filter((n): n is GdNote => n !== null)
      files.push({ path, ...(summary ? { summary } : {}), notes })
    }
    sections.push({ title, summary: gdText(s['summary'], 4000) ?? '', files })
  }
  const opt = (k: string, max: number): Record<string, string> => {
    const v = gdText(g[k], max)
    return v === undefined ? {} : { [k]: v }
  }
  return { title: gdText(g['title'], 200) ?? 'Guided review', ...opt('intent', 4000), ...opt('base', 200), ...opt('head', 200), sections, patch }
}

/** localStorage key of the Reviewed checkboxes for one artifact version. */
export function gdReviewedKey(artifactId: string, version: number): string {
  return `sb-reviewed:${artifactId}:v${version}`
}

/** Reads stored Reviewed flags defensively: always `count` booleans. */
export function gdReadReviewed(raw: string | null, count: number): boolean[] {
  let parsed: unknown = null
  try {
    parsed = raw === null ? null : JSON.parse(raw)
  } catch {
    parsed = null
  }
  const list = Array.isArray(parsed) ? parsed : []
  return Array.from({ length: Math.max(0, count) }, (_, i) => list[i] === true)
}

export interface GdRenderOptions {
  readonly artifactId: string
  readonly version: number
  /** Diff line-number clicks (absent: read-only). */
  readonly onLine?: (info: { readonly file: string; readonly side: 'old' | 'new'; readonly line: number; readonly shift: boolean }) => void
  /** Section comment buttons (absent: read-only). */
  readonly onSection?: (index: number, title: string, at: { readonly x: number; readonly y: number }) => void
}

function gdStore(key: string, flags: readonly boolean[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(flags))
  } catch {
    // Storage may be unavailable (private mode, quota); the checkboxes still work for this view.
  }
}

function gdFileBlock(path: string, file: DfFile | undefined, summary: string | undefined, notes: readonly GdNote[], opts: GdRenderOptions): HTMLElement {
  const stat = file ? el('span', { className: 'sb-gd-fstat' }, el('span', { className: 'sb-df-add' }, `+${file.additions}`), ' ', el('span', { className: 'sb-df-del' }, `−${file.deletions}`)) : null
  return el(
    'details',
    { className: 'sb-gd-file', open: true },
    el('summary', {}, el('span', { className: 'sb-gd-path' }, path), stat),
    summary ? el('p', { className: 'sb-gd-fsum' }, summary) : null,
    file
      ? el('div', { className: 'sb-gd-diff' }, dfRenderFile(file, { ...(opts.onLine ? { onLineClick: opts.onLine } : {}), notes }))
      : el('p', { className: 'sb-rv-note' }, 'This file is not in the patch.'),
  )
}

/** Renders the guide. Sections carry `data-section`; diff gutters carry `data-file`/`data-side`/`data-line`. */
export function gdRender(guide: GdGuide, opts: GdRenderOptions): HTMLElement {
  const files = dfParse(guide.patch)
  const byPath = new Map(files.map((f) => [f.path, f] as const))
  const stats = dfStats(files)
  const key = gdReviewedKey(opts.artifactId, opts.version)
  let stored: string | null = null
  try {
    stored = localStorage.getItem(key)
  } catch {
    stored = null
  }
  const reviewed = gdReadReviewed(stored, guide.sections.length)
  const progress = el('span', { className: 'sb-gd-progress' })
  const showProgress = (): void => {
    progress.textContent = `${reviewed.filter(Boolean).length}/${reviewed.length} reviewed`
  }
  showProgress()
  const nSec = guide.sections.length
  const root = el(
    'div',
    { className: 'sb-gd' },
    el(
      'header',
      { className: 'sb-gd-head' },
      el('h1', { className: 'sb-gd-title' }, guide.title),
      guide.intent ? el('p', { className: 'sb-gd-intent' }, guide.intent) : null,
      el(
        'p',
        { className: 'sb-gd-meta' },
        `${nSec} ${nSec === 1 ? 'section' : 'sections'}, ${stats.files} ${stats.files === 1 ? 'file' : 'files'}, +${stats.additions} −${stats.deletions}`,
        guide.base || guide.head ? ` · ${guide.base ?? '?'}..${guide.head ?? 'HEAD'}` : '',
        ' · ',
        progress,
      ),
    ),
  )
  const placed = new Set<string>()
  guide.sections.forEach((section, index) => {
    const body = el('div', { className: 'sb-gd-body' }, section.summary ? mdRender(section.summary) : null)
    for (const f of section.files) {
      placed.add(f.path)
      body.appendChild(gdFileBlock(f.path, byPath.get(f.path), f.summary, f.notes, opts))
    }
    const box = el('input', { type: 'checkbox' })
    box.checked = reviewed[index] === true
    const fold = el('button', { type: 'button', className: 'sb-gd-fold', 'aria-expanded': String(!box.checked) }, box.checked ? 'Show' : 'Hide')
    const setOpen = (open: boolean): void => {
      body.hidden = !open
      fold.textContent = open ? 'Hide' : 'Show'
      fold.setAttribute('aria-expanded', String(open))
    }
    setOpen(!box.checked)
    fold.addEventListener('click', () => setOpen(body.hidden !== false))
    box.addEventListener('change', () => {
      reviewed[index] = box.checked
      gdStore(key, reviewed)
      showProgress()
      setOpen(!box.checked)
    })
    const comment = opts.onSection
      ? el('button', { type: 'button', className: 'sb-rv-btn sb-gd-comment' }, 'Comment')
      : null
    comment?.addEventListener('click', (ev) => opts.onSection?.(index, section.title, { x: ev.clientX, y: ev.clientY }))
    root.appendChild(
      el(
        'section',
        { className: 'sb-gd-sec', 'data-section': index },
        el(
          'div',
          { className: 'sb-gd-sechead' },
          el('span', { className: 'sb-gd-num' }, String(index + 1)),
          el('h2', { className: 'sb-gd-sectitle' }, section.title),
          comment,
          el('label', { className: 'sb-gd-check' }, box, 'Reviewed'),
          fold,
        ),
        body,
      ),
    )
  })
  const rest = files.filter((f) => !placed.has(f.path))
  if (rest.length > 0) {
    root.appendChild(
      el(
        'section',
        { className: 'sb-gd-sec sb-gd-rest' },
        el('div', { className: 'sb-gd-sechead' }, el('h2', { className: 'sb-gd-sectitle' }, 'Everything else')),
        el('div', { className: 'sb-gd-body' }, ...rest.map((f) => gdFileBlock(f.path, f, undefined, [], opts))),
      ),
    )
  }
  return root
}
