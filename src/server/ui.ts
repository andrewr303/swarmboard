// Static Command Center Web UI handler for Swarmboard server (HOST-12).
// Serves `/` and `/assets/*` from the pre-built self-contained bundle with strict CSP,
// security headers, ETag / If-None-Match 304 support, and HEAD support.
import { UI_ASSETS, UI_BUNDLE_STATS, type UiBundledAsset, type UiBundleStats } from '../ui/bundle.ts'
import type { ServerListenerContext, UiHandler } from './types.ts'

// `frame-src 'self'` lets the review surface frame sandboxed artifacts served by this daemon (they carry
// their own `sandbox` CSP and run in an opaque origin); `media-src` and `font-src` cover artifact video
// and the bundled fonts. Nothing here admits another origin's scripts, frames or connections.
export const UI_CSP_HEADER =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: https:; font-src 'self'; media-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"

const decodedBodies = new Map<string, Uint8Array<ArrayBuffer>>()

/** A binary asset's bytes, decoded from the bundle's base64 once per process. */
function binaryBody(pathname: string, asset: UiBundledAsset): Uint8Array<ArrayBuffer> {
  let bytes = decodedBodies.get(pathname)
  if (bytes === undefined) {
    const decoded = Buffer.from(asset.body, 'base64')
    bytes = new Uint8Array(decoded.byteLength)
    bytes.set(decoded)
    decodedBodies.set(pathname, bytes)
  }
  return bytes
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (ifNoneMatch === null) return false
  const trimmed = ifNoneMatch.trim()
  if (trimmed === '*') return true
  const normalize = (tag: string): string => tag.trim().replace(/^W\//i, '')
  const target = normalize(etag)
  return trimmed.split(',').some((candidate) => normalize(candidate) === target)
}

function lookupAsset(pathname: string): { key: string; asset: UiBundledAsset } | null {
  const key = pathname === '/favicon.ico' ? '/assets/favicon.svg' : pathname
  if (Object.prototype.hasOwnProperty.call(UI_ASSETS, key)) {
    const asset = UI_ASSETS[key]
    if (asset !== undefined) return { key, asset }
  }
  return null
}

/** Returns bundle size metadata for diagnostics and tests. */
export function getUiBundleStats(): UiBundleStats {
  return UI_BUNDLE_STATS
}

/**
 * Creates the Fetch-native static UI handler mounted on `GET/HEAD /`, `/assets/*`, and `/favicon.ico`.
 * Returns `null` for unrecognized paths so the router emits a standard `404 not_found`.
 */
export function createUiHandler(): UiHandler {
  return (req: Request, _ctx: ServerListenerContext): Response | null => {
    const method = req.method.toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') return null

    let pathname: string
    try {
      pathname = new URL(req.url).pathname
    } catch {
      return null
    }

    const found = lookupAsset(pathname)
    if (found === null) return null
    const { key, asset } = found

    const headers = new Headers({
      'content-type': asset.contentType,
      'cache-control': asset.cacheControl,
      etag: asset.etag,
      'content-security-policy': UI_CSP_HEADER,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
    })

    if (etagMatches(req.headers.get('if-none-match'), asset.etag)) {
      return new Response(null, { status: 304, headers })
    }

    headers.set('content-length', String(asset.rawBytes))
    if (method === 'HEAD') return new Response(null, { status: 200, headers })
    return new Response(asset.encoding === 'base64' ? binaryBody(key, asset) : asset.body, { status: 200, headers })
  }
}
