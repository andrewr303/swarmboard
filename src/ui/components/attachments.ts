// Artifact tiles shown under a message, and small artifact chips for list rows.
// Module-private helpers use the `at` prefix. Pure helpers are exported so they can be tested without a DOM.
import type { UiActions } from '../actions.ts'
import { el, svgIcon } from '../dom.ts'
import type { UiState } from '../state.ts'
import type { ArtifactKind, UiArtifactRef, UiDraftTarget, UiMessageView, UiReviewStats } from '../types.ts'

const AT_KIND_LABELS: Readonly<Record<ArtifactKind, string>> = {
  markdown: 'Markdown',
  html: 'HTML',
  mermaid: 'Mermaid',
  graphviz: 'Graphviz',
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
  code: 'Code',
  text: 'Text',
  diff: 'Diff',
  review: 'Guided review',
  pdf: 'PDF',
  file: 'File',
}

const AT_KIND_GLYPHS: Readonly<Record<ArtifactKind, string>> = {
  markdown: 'MD',
  html: '</>',
  mermaid: 'DG',
  graphviz: 'DG',
  image: 'IMG',
  video: 'VID',
  audio: 'AUD',
  code: '{}',
  text: 'TXT',
  diff: '+/-',
  review: 'RV',
  pdf: 'PDF',
  file: 'FILE',
}

/** 'Markdown', 'HTML', 'Mermaid', 'Graphviz', 'Image', 'Video', 'Code', 'Guided review', ... */
export function atKindLabel(kind: ArtifactKind): string {
  return AT_KIND_LABELS[kind] ?? kind
}

/** A short text glyph for the kind icon tile. */
export function atKindGlyph(kind: ArtifactKind): string {
  return AT_KIND_GLYPHS[kind] ?? 'FILE'
}

/** "4 sections, 6 files, +212 −38" */
export function atReviewStatsLine(stats: Pick<UiReviewStats, 'sections' | 'files' | 'additions' | 'deletions'>): string {
  const s = stats.sections === 1 ? '1 section' : `${stats.sections} sections`
  const f = stats.files === 1 ? '1 file' : `${stats.files} files`
  return `${s}, ${f}, +${stats.additions} −${stats.deletions}`
}

/** "Markdown, 2 annotations" (annotation count omitted when zero). */
export function atTileMeta(ref: Pick<UiArtifactRef, 'kind' | 'annotations'>): string {
  const base = atKindLabel(ref.kind)
  if (ref.annotations <= 0) return base
  return `${base}, ${ref.annotations === 1 ? '1 annotation' : `${ref.annotations} annotations`}`
}

/** The tile's name line: the review's title for a guided review, else the file name. */
export function atTileName(ref: Pick<UiArtifactRef, 'kind' | 'name' | 'title'>): string {
  if (ref.kind === 'review') return `review: ${ref.title ?? ref.name}`
  return ref.name
}

/** "2 attachments" */
export function atHeading(count: number): string {
  return count === 1 ? '1 attachment' : `${count} attachments`
}

/** "Edited since sent: v2 sent, v4 is latest", or null when the sent version is still the newest. */
export function atEditedNote(ref: Pick<UiArtifactRef, 'editedSinceSent' | 'version' | 'headVersion'>): string | null {
  if (!ref.editedSinceSent) return null
  return `Edited since sent: v${ref.version} sent, v${ref.headVersion} is latest`
}

/** The draft that receives comments made on this message's artifacts. */
export function atTargetFor(msg: Pick<UiMessageView, 'id' | 'thread' | 'channel'>): UiDraftTarget {
  return { re: msg.id, root: msg.thread || msg.id, channel: msg.channel }
}

function atGlyphTile(kind: ArtifactKind): HTMLElement {
  if (kind === 'review') {
    const tile = el('span', { className: 'sb-att-ico', 'data-kind': kind, 'aria-hidden': 'true' })
    tile.appendChild(svgIcon('tasks', 16))
    return tile
  }
  return el('span', { className: 'sb-att-ico', 'data-kind': kind, 'aria-hidden': 'true' }, atKindGlyph(kind))
}

function atTile(msg: UiMessageView, ref: UiArtifactRef, actions: UiActions): HTMLElement {
  const wrap = el('div', { className: `sb-att-wrap${ref.editedSinceSent ? ' is-edited' : ''}` })
  const target = atTargetFor(msg)
  const open = (version: number): void => {
    actions.openArtifact({ artifactId: ref.id, version, mode: 'beside', target })
  }

  const btn = el('button', { type: 'button', className: `sb-att${ref.kind === 'review' ? ' is-review' : ''}`, 'data-artifact': ref.id, 'aria-label': `Open ${ref.name}` })
  btn.appendChild(atGlyphTile(ref.kind))
  const text = el('span', { className: 'sb-att-text' }, el('span', { className: 'sb-att-nm' }, atTileName(ref)))
  text.appendChild(el('span', { className: 'sb-att-kd' }, atTileMeta(ref)))
  if (ref.kind === 'review' && ref.review) {
    text.appendChild(el('span', { className: 'sb-att-kd sb-att-review' }, atReviewStatsLine(ref.review)))
  }
  btn.appendChild(text)
  btn.appendChild(el('span', { className: 'sb-att-open' }, 'Open'))
  btn.addEventListener('click', () => open(ref.version))
  wrap.appendChild(btn)

  const note = atEditedNote(ref)
  if (note) {
    const row = el('div', { className: 'sb-att-edited' }, el('span', { className: 'sb-att-edited-text' }, note))
    const latest = el('button', { type: 'button', className: 'sb-att-link' }, 'View latest')
    latest.addEventListener('click', () => open(ref.headVersion))
    const sent = el('button', { type: 'button', className: 'sb-att-link' }, 'View sent version')
    sent.addEventListener('click', () => open(ref.version))
    row.appendChild(latest)
    row.appendChild(sent)
    wrap.appendChild(row)
  }
  return wrap
}

function atUnavailableTile(): HTMLElement {
  const wrap = el('div', { className: 'sb-att-wrap' })
  const tile = el('div', { className: 'sb-att is-off', role: 'note' })
  const ico = el('span', { className: 'sb-att-ico', 'aria-hidden': 'true' })
  ico.appendChild(svgIcon('lock', 16))
  tile.appendChild(ico)
  tile.appendChild(el('span', { className: 'sb-att-text' }, el('span', { className: 'sb-att-nm' }, 'Not available to you')))
  wrap.appendChild(tile)
  return wrap
}

/** The "N attachments" row with one tile per artifact the message carries, or null when it carries none. */
export function atRenderArtifacts(msg: UiMessageView, state: UiState, actions: UiActions): HTMLElement | null {
  void state
  const refs = msg.artifacts ?? []
  if (refs.length === 0) return null
  const root = el('section', { className: 'sb-atts', 'aria-label': 'Attachments' })
  root.appendChild(el('div', { className: 'sb-att-h' }, atHeading(refs.length)))
  const grid = el('div', { className: 'sb-att-grid' })
  for (const ref of refs) grid.appendChild(ref.unavailable === true ? atUnavailableTile() : atTile(msg, ref, actions))
  root.appendChild(grid)
  return root
}

/** A small pill for list rows: kind glyph and the file name ("Guided review" for a review). */
export function atRenderChip(ref: { readonly name: string; readonly kind: ArtifactKind; readonly unavailable?: boolean }): HTMLElement {
  const label = ref.unavailable === true ? 'Not available' : ref.kind === 'review' ? 'Guided review' : ref.name
  const chip = el('span', { className: 'sb-att-chip', title: ref.unavailable === true ? label : `${atKindLabel(ref.kind)}: ${ref.name}` })
  if (ref.kind === 'review') chip.appendChild(svgIcon('tasks', 13))
  else chip.appendChild(el('span', { className: 'sb-att-chip-g', 'aria-hidden': 'true' }, atKindGlyph(ref.kind)))
  chip.appendChild(el('span', { className: 'sb-att-chip-nm' }, label))
  return chip
}
