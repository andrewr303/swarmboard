// Review surface: the persistent layer that shows one artifact beside its thread or full screen.
// The shell calls rvSync after every render; the content element is built once per artifact version and
// view, and later calls only update the header, comment rail and in-place marks, so iframes, media,
// scroll position and open popovers survive. Module-private names use the `rv` prefix.
import type { UiActions } from '../actions.ts'
import type { SwarmboardApi } from '../api.ts'
import { clearEl, el, svgIcon } from '../dom.ts'
import { agentBrandOf, agentLogo, agentName } from '../logos.ts'
import { buildActorLabelMap } from '../state.ts'
import type { UiState } from '../state.ts'
import type { UiAnchor, UiAnnotation, UiArtifactDetail, UiDraftTarget, UiReviewState } from '../types.ts'
import {
  anAnchorPhrase,
  anArtifactImageUrl,
  anBridgeMessage,
  anClampSize,
  anClock,
  anClose,
  anHideButton,
  anLineRange,
  anOpen,
  anPinPos,
  anSelectionAnchor,
  anShowButton,
} from './annotate.ts'
import { dfParse, dfRenderFile } from './diff.ts'
import { dgRender } from './diagram.ts'
import { gdParse, gdRender } from './guide.ts'
import { imClearPending, imMarks, imMount, imSetTool, imUnmount } from './imagedraw.ts'
import type { ImTool } from './imagedraw.ts'
import { mdRender, mdRenderSource } from './markdown.ts'

export interface RvDeps {
  readonly api: SwarmboardApi
  readonly actions: UiActions
  readonly getState: () => UiState
}

interface RvItem {
  readonly key: string
  /** Number shown on pins and marks; 0 for comments on another version (listed, not marked). */
  readonly n: number
  readonly anchor: UiAnchor
  readonly body: string
  readonly actor: string | null
  readonly state: 'draft' | 'open' | 'resolved'
  readonly version: number
  readonly ann?: UiAnnotation
  readonly index?: number
}

let rvLayer: HTMLElement | null = null
let rvDeps: RvDeps | null = null
let rvState: UiState | null = null
let rvKey = ''
let rvSeq = 0
let rvDetail: UiArtifactDetail | null = null
let rvBuiltView = ''
let rvBuilt = false
let rvHeadSig = ''
let rvRailSig = ''
let rvMarkSig = ''
let rvRailOpen = true
let rvFocusDone: string | null = null
let rvTool: ImTool | null = null
let rvPointer = { x: 0, y: 0 }
let rvRange: { key: string; line: number } | null = null
let rvHits: [Element, string][] = []
let rvFirst = new Map<string, Element>()
let rvElemMarks = new Map<string, { n: number; selector: string; point?: { readonly x: number; readonly y: number } }>()
let rvFrame: HTMLIFrameElement | null = null
let rvPins: HTMLElement | null = null
let rvFrameLoads = 0
let rvFrameReady = false
let rvFrameH = 0
let rvLastPick = 0
let rvModeSent: boolean | null = null
let rvMedia: HTMLMediaElement | null = null
let rvDraftN = 0
let rvResize: ResizeObserver | null = null
let rvName: HTMLElement | null = null
let rvFrom: HTMLElement | null = null
let rvCtl: HTMLElement | null = null
let rvCount: HTMLButtonElement | null = null
let rvFull: HTMLButtonElement | null = null
let rvBody: HTMLElement | null = null
let rvRail: HTMLElement | null = null

const rvViewKinds = new Set(['markdown', 'html', 'mermaid', 'graphviz', 'diff', 'review'])

function rvTarget(): UiDraftTarget | null {
  return rvState?.review?.target ?? null
}

function rvRaw(opts: { readonly bridge?: boolean; readonly rendition?: boolean } = {}): string {
  const d = rvDetail
  return d === null || rvDeps === null ? '' : rvDeps.api.artifactRawUrl(d.artifact.id, d.version.version, opts)
}

function rvNote(text: string): HTMLElement {
  return el('p', { className: 'sb-rv-note' }, text)
}

function rvViewOf(r: UiReviewState): string {
  return rvDetail !== null && rvViewKinds.has(rvDetail.artifact.kind) ? r.view : 'rendered'
}

function rvReduced(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** The version of this artifact that the thread sent (the target message first), or null. */
function rvSentVersion(state: UiState, id: string): number | null {
  const t = state.activeThread
  if (t === null) return null
  const msgs = [t.message, ...t.replies]
  const re = state.review?.target?.re
  const ordered = [...msgs.filter((m) => m.id === re), ...msgs]
  for (const m of ordered) {
    const ref = m.artifacts?.find((a) => a.id === id && a.unavailable !== true)
    if (ref) return ref.version
  }
  return null
}

function rvWho(actor: string | null): string {
  if (actor === null) return 'Unknown'
  const brand = agentBrandOf(actor)
  if ((brand === 'person' || brand === 'unknown') && rvState !== null) return buildActorLabelMap(rvState).get(actor) ?? agentName(actor)
  return agentName(actor)
}

function rvLogo(actor: string | null, size: number): HTMLElement {
  const harness = rvState?.presence.find((p) => p.agent === actor)?.harness ?? null
  return agentLogo(actor, { size, harness, label: rvWho(actor) })
}

function rvSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`
}

// ---------------------------------------------------------------------------------------------
// Mount, sync, teardown
// ---------------------------------------------------------------------------------------------

/** Called once at start-up with the persistent layer element; the shell render never rebuilds this layer. */
export function rvMount(layer: HTMLElement, deps: RvDeps): void {
  rvLayer = layer
  rvDeps = deps
  layer.classList.add('sb-rv-layer')
  layer.hidden = true
  window.addEventListener('keydown', rvOnKey, true)
  window.addEventListener('message', rvOnMessage)
}

export function rvUnmount(): void {
  window.removeEventListener('keydown', rvOnKey, true)
  window.removeEventListener('message', rvOnMessage)
  rvTeardown()
  rvLayer = rvDeps = rvState = null
}

/** Called after every shell render: opens, updates or closes the surface to match `state.review` and the drafts. */
export function rvSync(state: UiState): void {
  rvState = state
  const layer = rvLayer
  if (layer === null || rvDeps === null) return
  const r = state.review
  if (r === null) {
    if (rvKey !== '') rvTeardown()
    return
  }
  const key = `${r.artifactId}@${r.version ?? ''}`
  if (key !== rvKey) {
    rvTeardown()
    rvKey = key
    rvOpen(state, r)
  }
  layer.hidden = false
  layer.dataset.mode = r.mode
  if (rvDetail === null) return
  if (rvBuiltView !== rvViewOf(r)) rvBuild()
  rvUpdate(state, r)
}

function rvTeardown(): void {
  rvSeq += 1
  anClose()
  anHideButton()
  imUnmount()
  rvResize?.disconnect()
  rvResize = null
  if (rvLayer !== null) {
    clearEl(rvLayer)
    rvLayer.hidden = true
    delete rvLayer.dataset.mode
  }
  rvKey = ''
  rvDetail = null
  rvBuiltView = rvHeadSig = rvRailSig = rvMarkSig = ''
  rvBuilt = false
  rvFocusDone = null
  rvTool = null
  rvRange = null
  rvHits = []
  rvFirst = new Map()
  rvElemMarks = new Map()
  rvFrame = rvPins = null
  rvMedia = null
  rvDraftN = 0
  rvName = rvFrom = rvCtl = rvBody = rvRail = null
  rvCount = rvFull = null
}

function rvButton(cls: string, label: string, onClick: () => void, ...children: (Node | string)[]): HTMLButtonElement {
  const b = el('button', { type: 'button', className: `sb-rv-btn ${cls}`, 'aria-label': label, title: label }, ...children)
  b.addEventListener('click', onClick)
  return b
}

function rvOpen(state: UiState, r: UiReviewState): void {
  const layer = rvLayer
  const deps = rvDeps
  if (layer === null || deps === null) return
  const close = (): void => deps.actions.closeArtifact()
  rvName = el('span', { className: 'sb-rv-name' }, 'Loading')
  rvFrom = el('span', { className: 'sb-rv-from' })
  rvCtl = el('div', { className: 'sb-rv-ctl' })
  rvCount = rvButton('sb-rv-count', 'Show or hide comments', () => {
    rvRailOpen = !rvRailOpen
    rvRailSig = ''
    if (rvState?.review) rvUpdate(rvState, rvState.review)
  })
  rvFull = rvButton('sb-rv-fullbtn', 'Full screen', () => {
    const mode = rvState?.review?.mode
    deps.actions.updateReview({ mode: mode === 'full' ? 'beside' : 'full' })
  })
  rvBody = el('div', { className: 'sb-rv-body', tabindex: -1 })
  rvRail = el('aside', { className: 'sb-rv-rail', 'aria-label': 'Comments' })
  rvBody.addEventListener('pointerdown', (ev) => (rvPointer = { x: ev.clientX, y: ev.clientY }), true)
  rvBody.addEventListener('scroll', () => anHideButton(), { passive: true })
  const head = el(
    'header',
    { className: 'sb-rv-head' },
    rvButton('sb-rv-back', 'Back to the thread', close, svgIcon('chevron-right', 16)),
    el('div', { className: 'sb-rv-titles' }, rvName, rvFrom),
    rvCtl,
    rvCount,
    rvFull,
    rvButton('sb-rv-close', 'Close', close, svgIcon('close', 16)),
  )
  layer.appendChild(el('div', { className: 'sb-rv-card', role: 'region', 'aria-label': 'Artifact review' }, head, el('div', { className: 'sb-rv-main' }, rvBody, rvRail)))
  rvBody.appendChild(rvNote('Loading the artifact.'))
  if (typeof ResizeObserver === 'function') {
    rvResize = new ResizeObserver(() => rvFrameSize())
    rvResize.observe(rvBody)
  }
  const seq = rvSeq
  const version = r.version ?? rvSentVersion(state, r.artifactId)
  deps.api
    .artifact(r.artifactId, { version, content: true })
    .then((d) => {
      if (seq !== rvSeq) return
      rvDetail = d
      const a = d.artifact
      if (rvName !== null) {
        rvName.textContent = a.name
        rvName.title = a.title ?? a.name
      }
      if (rvFrom !== null) {
        const project = /^repos\/([^/]+)/.exec(a.channel)?.[1] ?? a.channel
        rvFrom.append(rvLogo(a.by.actor, 14), `from ${rvWho(a.by.actor)} in ${project}`)
      }
      if (rvState !== null) rvSync(rvState)
    })
    .catch((err: unknown) => {
      if (seq !== rvSeq || rvBody === null) return
      clearEl(rvBody)
      const retry = rvButton('', 'Retry', () => {
        rvKey = ''
        if (rvState !== null) rvSync(rvState)
      }, 'Retry')
      rvBody.append(rvNote(`This artifact could not be opened: ${err instanceof Error ? err.message : 'request failed'}.`), retry)
    })
}

// ---------------------------------------------------------------------------------------------
// Header, rail and marks (cheap updates on every sync)
// ---------------------------------------------------------------------------------------------

function rvUpdate(state: UiState, r: UiReviewState): void {
  const d = rvDetail
  if (d === null || rvDeps === null) return
  const actions = rvDeps.actions
  const kind = d.artifact.kind
  const sentV = rvSentVersion(state, d.artifact.id)
  const headSig = [r.view, r.commentMode, r.target === null, rvTool, d.version.version, d.versions.length, sentV].join('|')
  if (headSig !== rvHeadSig && rvCtl !== null) {
    rvHeadSig = headSig
    clearEl(rvCtl)
    if (d.versions.length > 1 || (sentV !== null && sentV !== d.version.version)) {
      const sel = el('select', { className: 'sb-rv-ver', 'aria-label': 'Version' })
      for (const ver of [...d.versions].sort((a, b) => b.version - a.version)) {
        const tags = [ver.version === sentV ? 'as sent' : '', ver.version === d.artifact.headVersion ? 'latest' : ''].filter(Boolean).join(', ')
        const opt = el('option', { value: ver.version }, `v${ver.version}${tags ? ` ${tags}` : ''}`)
        opt.selected = ver.version === d.version.version
        sel.appendChild(opt)
      }
      sel.addEventListener('change', () => actions.updateReview({ version: Number(sel.value) }))
      rvCtl.appendChild(sel)
      if (sentV !== null && d.artifact.headVersion > sentV) rvCtl.appendChild(el('span', { className: 'sb-rv-edited' }, 'edited since sent'))
    }
    if (rvViewKinds.has(kind)) {
      const seg = el('div', { className: 'sb-rv-seg', role: 'group', 'aria-label': 'View' })
      for (const [v, label] of [['rendered', 'Rendered'], ['source', 'Source']] as const) {
        const b = rvButton('', label, () => actions.updateReview({ view: v }), label)
        b.setAttribute('aria-pressed', String(r.view === v))
        seg.appendChild(b)
      }
      rvCtl.appendChild(seg)
    }
    if (kind === 'html' && r.target !== null && r.view === 'rendered') {
      const b = rvButton('', 'Comment mode', () => actions.updateReview({ commentMode: !r.commentMode }), 'Comment mode')
      b.setAttribute('aria-pressed', String(r.commentMode))
      rvCtl.appendChild(b)
    }
    if (kind === 'image' && r.target !== null) {
      const seg = el('div', { className: 'sb-rv-seg', role: 'group', 'aria-label': 'Image tools' })
      for (const [t, label] of [['pin', 'Pin'], ['box', 'Box'], ['draw', 'Draw']] as const) {
        const b = rvButton('', label, () => {
          rvTool = rvTool === t ? null : t
          imSetTool(rvTool)
          if (rvState?.review) rvUpdate(rvState, rvState.review)
        }, label)
        b.setAttribute('aria-pressed', String(rvTool === t))
        seg.appendChild(b)
      }
      rvCtl.appendChild(seg)
    }
  }
  if (rvFull !== null) {
    rvFull.textContent = r.mode === 'full' ? 'Exit full screen' : 'Full screen'
    rvFull.setAttribute('aria-pressed', String(r.mode === 'full'))
  }
  const comment = kind === 'html' && r.commentMode && r.target !== null
  if (rvFrameReady && comment !== rvModeSent) {
    rvModeSent = comment
    rvPost({ sb: 1, type: 'mode', comment })
  }

  const items = rvItems(state)
  const drafts = items.filter((i) => i.state === 'draft').length
  if (drafts < rvDraftN && r.target !== null && state.drafts[r.target.re] === undefined) rvRefresh()
  rvDraftN = drafts
  rvRender(state, items)
  if (rvBuilt) {
    const markSig = JSON.stringify(items.map((i) => [i.key, i.n, i.anchor]))
    if (markSig !== rvMarkSig) {
      rvMarkSig = markSig
      rvMarks(items)
    }
    const focus = r.focusAnnotation
    if (focus !== null && focus !== rvFocusDone) {
      const item = items.find((i) => i.ann?.id === focus)
      if (item) {
        rvFocusDone = focus
        rvFocus(item)
      }
    }
  }
}

function rvItems(state: UiState): RvItem[] {
  const d = rvDetail
  if (d === null) return []
  const id = d.artifact.id
  const v = d.version.version
  let n = 0
  const out: RvItem[] = []
  for (const ann of d.annotations) {
    if (ann.artifact !== id) continue
    out.push({ key: ann.id, n: ann.version === v ? (n += 1) : 0, anchor: ann.anchor, body: ann.body, actor: ann.by.actor, state: ann.state, version: ann.version, ann })
  }
  const t = state.review?.target
  const drafts = t ? (state.drafts[t.re]?.body.annotations ?? []) : []
  drafts.forEach((a, index) => {
    if (a.artifact !== id) return
    const ver = a.version ?? v
    out.push({ key: `d${index}`, n: ver === v ? (n += 1) : 0, anchor: a.anchor, body: a.body, actor: state.me?.actor ?? null, state: 'draft', version: ver, index })
  })
  return out
}

function rvCanResolve(state: UiState): boolean {
  const me = state.me
  const by = rvDetail?.artifact.by
  return me !== null && by !== undefined && (me.actor === by.actor || (me.kind === 'person' && me.principal === by.principal))
}

function rvRender(state: UiState, items: readonly RvItem[]): void {
  const rail = rvRail
  if (rail === null || rvDeps === null) return
  const actions = rvDeps.actions
  const canResolve = rvCanResolve(state)
  const sig = JSON.stringify([rvRailOpen, canResolve, state.review?.target?.re ?? null, items.map((i) => [i.key, i.n, i.body, i.state, i.actor])])
  if (sig === rvRailSig) return
  rvRailSig = sig
  if (rvCount !== null) {
    rvCount.textContent = `${items.length} ${items.length === 1 ? 'comment' : 'comments'}`
    rvCount.setAttribute('aria-expanded', String(rvRailOpen))
  }
  rail.hidden = !rvRailOpen
  clearEl(rail)
  const target = state.review?.target ?? null
  rail.appendChild(el('h2', { className: 'sb-rv-rail-title' }, 'Comments'))
  if (items.length === 0) {
    rail.appendChild(rvNote(target === null ? 'No comments yet.' : 'No comments yet. Select text, click a line number or use the tools to add one.'))
    return
  }
  const list = el('ol', { className: 'sb-rv-list' })
  for (const item of items) {
    const acts = el('div', { className: 'sb-rv-acts' })
    if (item.state === 'draft' && target !== null && item.index !== undefined) {
      const index = item.index
      acts.append(
        rvButton('', 'Edit comment', () => {
          const box = li.getBoundingClientRect()
          anOpen({ phrase: anAnchorPhrase(item.anchor), at: { x: box.left, y: box.top }, body: item.body, onSave: (body) => actions.updateDraftAnnotation(target, index, body) })
        }, 'Edit'),
        rvButton('', 'Remove comment', () => actions.removeDraftAnnotation(target, index), 'Remove'),
      )
    } else if (item.state === 'open' && item.ann && canResolve) {
      const ann = item.ann
      acts.append(rvButton('', 'Resolve comment', () => void actions.resolveAnnotations(ann.message, [ann.id]).then(rvRefresh, () => undefined), 'Resolve'))
    }
    const jump = rvButton('sb-rv-anchor', 'Show in the artifact', () => rvFocus(item), anAnchorPhrase(item.anchor))
    const li = el(
      'li',
      { className: 'sb-rv-item', 'data-state': item.state },
      el(
        'div',
        { className: 'sb-rv-item-head' },
        item.n > 0 ? el('span', { className: 'sb-rv-num' }, String(item.n)) : el('span', { className: 'sb-rv-tag' }, `v${item.version}`),
        rvLogo(item.actor, 18),
        el('span', { className: 'sb-rv-who' }, rvWho(item.actor)),
        el('span', { className: 'sb-rv-tag' }, item.state === 'draft' ? 'Draft' : item.state === 'resolved' ? 'Resolved' : 'Open'),
      ),
      jump,
      el('p', { className: 'sb-rv-text' }, item.body),
      acts.childNodes.length > 0 ? acts : null,
    )
    list.appendChild(li)
  }
  rail.appendChild(list)
}

export function rvRefresh(): void {
  const d = rvDetail
  const deps = rvDeps
  if (d === null || deps === null) return
  const seq = rvSeq
  deps.api
    .artifact(d.artifact.id, { version: d.version.version })
    .then((fresh) => {
      if (seq !== rvSeq || rvDetail === null) return
      rvDetail = { ...fresh, content: rvDetail.content }
      if (rvState?.review) rvUpdate(rvState, rvState.review)
    })
    .catch(() => undefined)
}

function rvHit(key: string, node: Element | null | undefined, cls = 'sb-rv-hit'): void {
  if (!node) return
  node.classList.add(cls)
  rvHits.push([node, cls])
  if (!rvFirst.has(key)) rvFirst.set(key, node)
}

/** Marks every comment on this version in place where its anchor can be resolved. */
function rvMarks(items: readonly RvItem[]): void {
  const body = rvBody
  if (body === null) return
  for (const [node, cls] of rvHits) node.classList.remove(cls)
  rvHits = []
  rvFirst = new Map()
  rvElemMarks = new Map()
  const image: { key: string; n: number; anchor: UiAnchor }[] = []
  const blocks = [...body.querySelectorAll('.sb-md [data-line]')]
  for (const item of items) {
    if (item.n === 0) continue
    const a = item.anchor
    if (a.type === 'lines') {
      const end = Math.min(Math.max(a.end ?? a.start, a.start), a.start + 500)
      if (a.file !== undefined) {
        const side = a.side === 'old' ? 'old' : 'new'
        for (let ln = a.start; ln <= end; ln += 1) {
          for (const b of body.querySelectorAll(`button.sb-ln[data-side="${side}"][data-line="${ln}"]`)) {
            if (b.getAttribute('data-file') !== a.file) continue
            rvHit(item.key, b.closest('tr'), 'sb-df-commented')
            rvHit(item.key, b, 'sb-has-comment')
          }
        }
      } else if (body.querySelector('.sb-src') !== null) {
        for (let ln = a.start; ln <= end; ln += 1) {
          const row = body.querySelector(`.sb-src-row[data-line="${ln}"]`)
          rvHit(item.key, row, 'sb-marked')
          rvHit(item.key, row?.querySelector('.sb-ln'), 'sb-has-comment')
        }
      } else {
        const hit = blocks.filter((b) => Number(b.getAttribute('data-line')) <= end && Number(b.getAttribute('data-end')) >= a.start)
        for (const b of hit) if (!hit.some((o) => o !== b && b.contains(o))) rvHit(item.key, b)
      }
    } else if (a.type === 'section') {
      rvHit(item.key, body.querySelector(`[data-section="${Math.floor(Number(a.index))}"]`))
    } else if (a.type === 'node') {
      rvHit(item.key, [...body.querySelectorAll('[data-node-id],[data-node]')].find((n) => (n.getAttribute('data-node-id') ?? n.getAttribute('data-node')) === a.id))
    } else if (a.type === 'element') {
      rvElemMarks.set(item.key, { n: item.n, selector: a.selector, ...(a.point ? { point: a.point } : {}) })
    } else if (a.type === 'point' || a.type === 'region' || a.type === 'drawing') {
      image.push({ key: item.key, n: item.n, anchor: a })
    }
  }
  imMarks(image)
  rvLocate()
}

function rvFocus(item: RvItem): void {
  const body = rvBody
  if (body === null) return
  if (item.anchor.type === 'time' && rvMedia !== null) rvMedia.currentTime = item.anchor.at
  const node =
    item.anchor.type === 'time'
      ? rvMedia
      : (rvFirst.get(item.key) ?? body.querySelector(`[data-rv-mark="${item.key.replace(/[^A-Za-z0-9_-]/g, '')}"]`) ?? (item.anchor.type === 'element' ? rvFrame : null))
  if (!node) return
  node.scrollIntoView({ block: 'center', behavior: rvReduced() ? 'auto' : 'smooth' })
  node.classList.remove('sb-rv-flash')
  void (node as HTMLElement).offsetWidth
  node.classList.add('sb-rv-flash')
  setTimeout(() => node.classList.remove('sb-rv-flash'), 1600)
}

// ---------------------------------------------------------------------------------------------
// Commenting
// ---------------------------------------------------------------------------------------------

function rvComment(
  anchor: UiAnchor,
  at: { readonly x: number; readonly y: number } = rvPointer,
  pick?: { readonly selector: string; readonly text: string; readonly tag: string; readonly point: { readonly x: number; readonly y: number } },
): void {
  const target = rvTarget()
  const d = rvDetail
  const deps = rvDeps
  if (target === null || d === null || deps === null) return
  anOpen({
    phrase: anAnchorPhrase(anchor),
    at,
    ...(pick ? { element: { selector: pick.selector, text: pick.text } } : {}),
    onSave: (body, edited) => {
      const final: UiAnchor =
        pick && edited
          ? { type: 'element', selector: edited.selector, ...(edited.text ? { text: edited.text } : {}), ...(pick.tag ? { tag: pick.tag } : {}), point: pick.point }
          : anchor
      deps.actions.addDraftAnnotation(target, { artifact: d.artifact.id, version: d.version.version, anchor: final, body })
      imClearPending()
    },
    onCancel: imClearPending,
  })
}

function rvLineClick(key: string, info: { readonly line: number; readonly shift: boolean; readonly file?: string; readonly side?: 'old' | 'new' }): void {
  if (rvTarget() === null) return
  const r = anLineRange(rvRange, key, info.line, info.shift)
  rvRange = { key, line: info.line }
  rvComment({
    type: 'lines',
    start: r.start,
    ...(r.end > r.start ? { end: r.end } : {}),
    ...(info.file !== undefined ? { file: info.file, side: info.side ?? 'new' } : {}),
  })
}

function rvSelection(): void {
  const sel = window.getSelection()
  if (rvTarget() === null || sel === null || sel.isCollapsed || sel.rangeCount === 0) {
    anHideButton()
    return
  }
  const range = sel.getRangeAt(0)
  const md = rvBody?.querySelector('.sb-md')
  if (!md || !md.contains(range.commonAncestorContainer)) {
    anHideButton()
    return
  }
  const block = (n: Node): Element | null | undefined => (n instanceof Element ? n : n.parentElement)?.closest('[data-line]')
  const ranges = [block(range.startContainer), block(range.endContainer)]
    .filter((b): b is Element => !!b && md.contains(b))
    .map((b) => ({ line: Number(b.getAttribute('data-line')), end: Number(b.getAttribute('data-end')) }))
  const anchor = anSelectionAnchor(ranges, sel.toString())
  if (anchor === null) {
    anHideButton()
    return
  }
  const box = range.getBoundingClientRect()
  const at = { x: box.left, y: box.bottom }
  anShowButton(at, () => rvComment(anchor, at))
}

// ---------------------------------------------------------------------------------------------
// Content by kind (built once per artifact version and view)
// ---------------------------------------------------------------------------------------------

function rvBuild(): void {
  const d = rvDetail
  const r = rvState?.review
  const body = rvBody
  if (d === null || !r || body === null) return
  const view = rvViewOf(r)
  rvBuiltView = view
  rvBuilt = false
  rvMarkSig = ''
  anClose()
  anHideButton()
  imUnmount()
  rvFrame = rvPins = null
  rvFrameReady = false
  rvModeSent = null
  rvMedia = null
  rvRange = null
  rvHits = []
  clearEl(body)
  body.dataset.kind = d.artifact.kind
  body.dataset.view = view
  body.appendChild(rvNote('Loading the artifact.'))
  const seq = rvSeq
  rvContent(d, view)
    .then((node) => {
      if (seq !== rvSeq || rvBuiltView !== view) return
      clearEl(body)
      if (d.content?.truncated && view === 'source') body.appendChild(rvNote('Showing the first 400,000 characters of this file.'))
      body.appendChild(node)
      rvBuilt = true
      rvFrameSize()
      if (rvState?.review) rvUpdate(rvState, rvState.review)
    })
    .catch((err: unknown) => {
      if (seq !== rvSeq || rvBuiltView !== view) return
      clearEl(body)
      body.appendChild(rvNote(`This artifact could not be shown: ${err instanceof Error ? err.message : 'request failed'}.`))
    })
}

async function rvText(d: UiArtifactDetail): Promise<string> {
  if (d.content !== undefined && d.content.rendered !== true) return d.content.text
  const res = await fetch(rvRaw(), { credentials: 'same-origin' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.text()
}

function rvSource(text: string, comments: boolean): HTMLElement {
  return mdRenderSource(text, comments ? { onLineClick: (i) => rvLineClick('src', i) } : {})
}

function rvLineOpts(): { onLineClick: (i: { readonly file: string; readonly side: 'old' | 'new'; readonly line: number; readonly shift: boolean }) => void } {
  return { onLineClick: (i) => rvLineClick(`${i.file}\u0000${i.side}`, i) }
}

async function rvContent(d: UiArtifactDetail, view: string): Promise<Node> {
  const kind = d.artifact.kind
  const name = d.artifact.name
  if (kind === 'html' && view === 'rendered') return rvHtml(name)
  if (kind === 'image') {
    const wrap = el('div', { className: 'sb-rv-imgwrap' }, el('img', { className: 'sb-rv-img', src: rvRaw(), alt: name, draggable: 'false' }))
    imMount(wrap, (anchor, at) => rvComment(anchor, at))
    imSetTool(rvTarget() === null ? null : rvTool)
    return wrap
  }
  if (kind === 'video' || kind === 'audio') return rvMediaView(kind)
  if (kind === 'pdf' || kind === 'file') {
    return el(
      'div',
      { className: 'sb-rv-file' },
      el('p', { className: 'sb-rv-fname' }, name),
      rvNote(`${d.version.mediaType}, ${rvSize(d.version.size)}`),
      el('a', { className: 'sb-rv-btn sb-rv-primary', href: rvRaw(), download: name, rel: 'noopener noreferrer' }, 'Download'),
    )
  }
  const text = await rvText(d)
  if (kind === 'review' && view === 'rendered') {
    const guide = gdParse(text)
    if (guide === null) return el('div', {}, rvNote('This guided review could not be read; showing its source.'), rvSource(text, false))
    return gdRender(guide, {
      artifactId: d.artifact.id,
      version: d.version.version,
      ...(rvTarget() !== null ? { onLine: rvLineOpts().onLineClick, onSection: (index: number, title: string, at: { readonly x: number; readonly y: number }) => rvComment({ type: 'section', index, title }, at) } : {}),
    })
  }
  if (kind === 'diff' && view === 'rendered') {
    const files = dfParse(text)
    if (files.length > 0) return el('div', { className: 'sb-rv-diff' }, ...files.map((f) => dfRenderFile(f, rvLineOpts())))
    return el('div', {}, rvNote('No changes could be read from this patch; showing its source.'), rvSource(text, false))
  }
  if (kind === 'markdown' && view === 'rendered') {
    const root = mdRender(text, {
      renderFence: (lang, code, line, end) => {
        const dk = lang === 'mermaid' ? 'mermaid' : lang === 'dot' || lang === 'graphviz' ? 'graphviz' : null
        if (dk === null) return null
        // Nodes become comment buttons only when there is a draft to add the comment to.
        return dgRender(
          dk,
          code,
          rvTarget() === null ? {} : { onNodeClick: (n) => rvComment({ type: 'lines', start: line, ...(end > line ? { end } : {}), quote: (n.label || n.id).slice(0, 500) }) },
        )
      },
      imageUrl: anArtifactImageUrl,
    })
    root.addEventListener('mouseup', () => setTimeout(rvSelection, 0))
    root.addEventListener('keyup', () => setTimeout(rvSelection, 0))
    return root
  }
  if ((kind === 'mermaid' || kind === 'graphviz') && view === 'rendered') {
    const svg = dgRender(
      kind,
      text,
      rvTarget() === null ? {} : { onNodeClick: (n) => rvComment({ type: 'node', id: n.id.slice(0, 200), ...(n.label ? { label: n.label.slice(0, 200) } : {}) }) },
    )
    if (svg !== null) return el('div', { className: 'sb-rv-dg' }, svg)
    if (d.version.rendition !== null) {
      return el('div', {}, rvNote('Showing the stored image of this diagram.'), el('img', { className: 'sb-rv-img', src: rvRaw({ rendition: true }), alt: name }))
    }
    return el('div', {}, rvNote('This diagram type cannot be drawn here; showing its source.'), rvSource(text, true))
  }
  return rvSource(text, kind !== 'diff' && kind !== 'review')
}

function rvMediaView(kind: 'video' | 'audio'): HTMLElement {
  const media = document.createElement(kind)
  media.controls = true
  media.preload = 'metadata'
  media.className = 'sb-rv-media'
  media.src = rvRaw()
  rvMedia = media
  const btn = el('button', { type: 'button', className: 'sb-rv-btn' }, 'Comment at 0:00')
  media.addEventListener('timeupdate', () => {
    btn.textContent = `Comment at ${anClock(media.currentTime)}`
  })
  btn.addEventListener('click', (ev) => rvComment({ type: 'time', at: Math.round(media.currentTime * 10) / 10 }, { x: ev.clientX, y: ev.clientY }))
  return el('div', { className: 'sb-rv-mediawrap' }, media, rvTarget() !== null ? btn : null)
}

// ---------------------------------------------------------------------------------------------
// HTML artifacts: sandboxed frame and the untrusted bridge (contract section 8)
// ---------------------------------------------------------------------------------------------

function rvHtml(name: string): HTMLElement {
  const frame = document.createElement('iframe')
  // The sandbox must be in place before the source is set.
  frame.setAttribute('sandbox', 'allow-scripts')
  frame.setAttribute('referrerpolicy', 'no-referrer')
  frame.setAttribute('title', name)
  frame.className = 'sb-rv-frame'
  const pins = el('div', { className: 'sb-rv-pins' })
  const wrap = el('div', { className: 'sb-rv-framewrap' }, frame, pins)
  rvFrame = frame
  rvPins = pins
  rvFrameLoads = 0
  rvFrameH = 0
  frame.addEventListener('load', () => {
    rvFrameLoads += 1
    if (rvFrameLoads < 2 || rvFrame !== frame) return
    // A second load means the document navigated itself: drop it and stop talking to it.
    rvFrame = rvPins = null
    rvFrameReady = false
    clearEl(wrap)
    wrap.append(
      rvNote('This artifact navigated away. Reload to view it.'),
      rvButton('', 'Reload', () => {
        rvBuiltView = ''
        if (rvState !== null) rvSync(rvState)
      }, 'Reload'),
    )
  })
  frame.src = rvRaw({ bridge: true })
  return wrap
}

function rvPost(msg: Record<string, unknown>): void {
  rvFrame?.contentWindow?.postMessage(msg, '*')
}

function rvFrameSize(): void {
  const frame = rvFrame
  const body = rvBody
  if (frame === null || body === null) return
  const size = anClampSize({ height: rvFrameH, width: body.clientWidth }, { width: body.clientWidth, height: body.clientHeight })
  frame.style.height = `${size.height}px`
}

function rvLocate(): void {
  if (rvFrame === null || !rvFrameReady) return
  if (rvPins !== null && rvElemMarks.size === 0) clearEl(rvPins)
  const items = [...rvElemMarks].slice(0, 200).map(([id, m]) => ({ id, selector: m.selector, point: m.point ?? null }))
  if (items.length > 0) rvPost({ sb: 1, type: 'locate', items })
}

function rvOnMessage(ev: MessageEvent): void {
  const frame = rvFrame
  if (frame === null || ev.source !== frame.contentWindow) return
  const msg = anBridgeMessage(ev.data)
  if (msg === null) return
  if (msg.type === 'ready' || msg.type === 'size') {
    rvFrameH = msg.height
    rvFrameSize()
    if (msg.type === 'ready') {
      rvFrameReady = true
      rvModeSent = null
      if (rvState?.review) rvUpdate(rvState, rvState.review)
    }
    rvLocate()
  } else if (msg.type === 'pick') {
    const r = rvState?.review
    const now = Date.now()
    if (!r || !r.commentMode || r.target === null || now - rvLastPick < 300) return
    rvLastPick = now
    const box = frame.getBoundingClientRect()
    const at = { x: box.left + msg.rect.x + msg.point.x * msg.rect.w, y: box.top + msg.rect.y + msg.point.y * msg.rect.h }
    const anchor: UiAnchor = { type: 'element', selector: msg.selector, ...(msg.text ? { text: msg.text } : {}), ...(msg.tag ? { tag: msg.tag } : {}), point: msg.point }
    rvComment(anchor, at, { selector: msg.selector, text: msg.text, tag: msg.tag, point: msg.point })
  } else if (msg.type === 'rects' && rvPins !== null) {
    const pins = rvPins
    clearEl(pins)
    const box = { w: frame.clientWidth, h: frame.clientHeight }
    for (const item of msg.items) {
      const mark = rvElemMarks.get(item.id)
      const pos = mark && item.rect ? anPinPos(item.rect, mark.point, box) : null
      if (!mark || pos === null) continue
      const pin = el('span', { className: 'sb-rv-pin', 'data-rv-mark': item.id }, String(mark.n))
      pin.style.left = `${Math.round(pos.x)}px`
      pin.style.top = `${Math.round(pos.y)}px`
      pins.appendChild(pin)
    }
  }
}

function rvOnKey(ev: KeyboardEvent): void {
  if (ev.key !== 'Escape' || !rvState?.review || rvState.modal !== null || rvDeps === null) return
  ev.preventDefault()
  ev.stopPropagation()
  if (anClose() || anHideButton()) return
  rvDeps.actions.closeArtifact()
}
