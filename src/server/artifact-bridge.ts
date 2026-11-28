import type { OpOutput } from '../client/ops.ts'

const SANDBOX = "sandbox; default-src 'none'; style-src 'unsafe-inline'"
const SCRIPT_SANDBOX = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; webrtc 'block'"
const ACTIVE_TYPES = new Set(['text/html', 'image/svg+xml', 'application/xhtml+xml', 'text/xml', 'application/xml'])

// The preview is an opaque-origin frame. Its messages are untrusted by the parent.
const ARTIFACT_BRIDGE_SCRIPT = '<script>(' + function () {
  let comment = false
  let hovered: Element | null = null
  let timer = 0
  const send = (type: string, data: object) => parent.postMessage({ sb: 1, type, ...data }, '*')
  const size = () => ({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight })
  const rect = (node: Element) => {
    const bounds = node.getBoundingClientRect()
    return { x: bounds.x + scrollX, y: bounds.y + scrollY, w: bounds.width, h: bounds.height }
  }
  function selectorFor(node: Element): string | null {
    const unique = (selector: string) => document.querySelectorAll(selector).length === 1
    if (node.id) {
      const selector = '#' + CSS.escape(node.id)
      if (unique(selector)) return selector
    }
    const part = CSS.escape(node.localName)
    const classes = [...Array.from(node.classList)].filter((name) => /^[a-z][a-z_-]{1,40}$/i.test(name)).slice(0, 2)
    const named = part + classes.map((name) => '.' + CSS.escape(name)).join('')
    if (classes.length && unique(named)) return named
    const path: string[] = []
    let current: Element | null = node
    while (current && current !== document.body && path.length < 40) {
      let index = 1
      for (let previous = current.previousElementSibling; previous; previous = previous.previousElementSibling) {
        if (previous.localName === current.localName) index += 1
      }
      path.unshift(CSS.escape(current.localName) + ':nth-of-type(' + index + ')')
      current = current.parentElement
    }
    if (current !== document.body) return null
    const selector = ['body', ...path].join(' > ')
    return selector.length <= 1024 && unique(selector) ? selector : null
  }
  const setHover = (node: Element | null) => {
    hovered?.removeAttribute('data-sb-artifact-hover')
    hovered = node
    hovered?.setAttribute('data-sb-artifact-hover', '')
  }
  window.addEventListener('message', (event) => {
    const message = event.data
    if (event.source !== parent || message?.sb !== 1) return
    if (message.type === 'mode' && typeof message.comment === 'boolean') {
      comment = message.comment
      document.documentElement.toggleAttribute('data-sb-artifact-comment', comment)
      if (!comment) setHover(null)
    }
    if (message.type === 'locate' && Array.isArray(message.items)) {
      const items = message.items.slice(0, 100).flatMap((item: unknown) => {
        if (!item || typeof item !== 'object' || !('id' in item) || !('selector' in item) ||
            typeof item.id !== 'string' || typeof item.selector !== 'string' || item.selector.length > 1024) return []
        let node: Element | null = null
        try {
          node = document.querySelector(item.selector)
        } catch {
          // The selector may be invalid for this version.
        }
        return [{ id: item.id, rect: node ? rect(node) : null }]
      })
      send('rects', { items })
    }
  })
  document.addEventListener('pointerover', (event) => {
    if (comment && event.target instanceof Element) setHover(event.target)
  }, true)
  document.addEventListener('click', (event) => {
    if (!comment || !(event.target instanceof Element)) return
    event.preventDefault()
    event.stopImmediatePropagation()
    const node = event.target
    const selector = selectorFor(node)
    if (!selector) return
    const bounds = node.getBoundingClientRect()
    const fraction = (value: number, dimension: number) => dimension > 0 ? Math.max(0, Math.min(1, value / dimension)) : 0
    send('pick', {
      selector,
      tag: node.localName.slice(0, 40),
      text: (node instanceof HTMLElement ? node.innerText : node.textContent ?? '').trim().slice(0, 400),
      point: { x: fraction(event.clientX - bounds.left, bounds.width), y: fraction(event.clientY - bounds.top, bounds.height) },
      rect: rect(node),
      doc: { w: size().width, h: size().height },
    })
  }, true)
  const start = () => {
    const styles = document.createElement('style')
    styles.textContent = '[data-sb-artifact-comment], [data-sb-artifact-comment] * { cursor: crosshair !important } [data-sb-artifact-hover] { outline: 2px solid #927bff !important; outline-offset: -2px }'
    document.head.append(styles)
    send('ready', size())
    new ResizeObserver(() => {
      clearTimeout(timer)
      timer = window.setTimeout(() => send('size', size()), 75)
    }).observe(document.documentElement)
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true })
  else start()
}.toString() + ')()</script>'

export function safeFileHeader(name: string): string {
  return name.replace(/[^\x20-\x7e]|["\\]/g, '_')
}

export function hardenAttachment(headers: Headers): void {
  headers.set('content-security-policy', SANDBOX)
  headers.set('referrer-policy', 'no-referrer')
  headers.set('x-content-type-options', 'nosniff')
}

function byteRange(header: string, size: number): [number, number] | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || size < 1 || (!match[1] && !match[2])) return null
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  return Number.isSafeInteger(start) && start <= end ? [start, end] : null
}

export function serveArtifact(
  artifact: OpOutput<'artifactContent'>,
  request: Request,
  headers: Headers,
  bridge: boolean,
): Response {
  const mediaType = artifact.meta.mediaType.toLowerCase().split(';', 1)[0]!.trim()
  const safeType = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mediaType)
    ? mediaType
    : 'application/octet-stream'
  const isHtml = safeType === 'text/html'
  const active = ACTIVE_TYPES.has(safeType)
  const inFrame = request.headers.get('sec-fetch-dest') === 'iframe'
  const download = (active && !inFrame) || safeType === 'application/pdf' || safeType === 'application/octet-stream'
  hardenAttachment(headers)
  headers.set('content-security-policy', (active && inFrame ? SCRIPT_SANDBOX : SANDBOX) + "; frame-ancestors 'self'")
  headers.set('content-type', isHtml ? 'text/html; charset=utf-8' : safeType)
  headers.set('content-disposition', (download ? 'attachment' : 'inline') + '; filename="' + safeFileHeader(artifact.meta.name) + '"')
  headers.set('cache-control', 'private, no-store')

  let data = new Uint8Array(artifact.data)
  if (isHtml && inFrame && bridge) {
    const html = new TextDecoder().decode(data)
    const head = /<head(?:\s[^>]*|)>/i.exec(html)
    const offset = head ? head.index + head[0].length : 0
    data = new TextEncoder().encode(html.slice(0, offset) + ARTIFACT_BRIDGE_SCRIPT + html.slice(offset))
  }

  let status = 200
  if (safeType.startsWith('video/') || safeType.startsWith('audio/')) {
    headers.set('accept-ranges', 'bytes')
    const range = request.headers.get('range')
    if (range) {
      const bounds = byteRange(range, data.length)
      if (!bounds) {
        headers.set('content-range', 'bytes */' + data.length)
        return new Response(null, { status: 416, headers })
      }
      const [start, end] = bounds
      headers.set('content-range', 'bytes ' + start + '-' + end + '/' + data.length)
      data = data.slice(start, end + 1)
      status = 206
    }
  }
  headers.set('content-length', String(data.length))
  return new Response(data, { status, headers })
}
