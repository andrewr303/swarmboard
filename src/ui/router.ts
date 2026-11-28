// Hash routes for the Command Center.
// Routes: #/inbox, #/inbox/t/<root>?c=<channel>, #/c/<channel>, #/c/<channel>/t/<root>, #/a/<artifact>[/v/<n>],
// #/drafts, #/decisions, #/pinned, #/overview.

export type UiRoute =
  | { readonly kind: 'inbox'; readonly channel?: string; readonly root?: string }
  | { readonly kind: 'channel'; readonly channel: string; readonly root?: string; readonly mode?: 'chat' | 'forum' }
  | { readonly kind: 'artifact'; readonly artifactId: string; readonly version?: number }
  | { readonly kind: 'drafts'; readonly channel?: string; readonly root?: string }
  | { readonly kind: 'decisions' }
  | { readonly kind: 'pinned' }
  | { readonly kind: 'mentions' }
  | { readonly kind: 'overview' }

export function parseRoute(hash: string): UiRoute {
  const [path, query] = hash.replace(/^#\/?/, '').split('?', 2)
  const params = new URLSearchParams(query)
  const parts = (path ?? '').split('/')
  try {
    const [kind, ...rest] = parts.map(decodeURIComponent)
    if (kind === 'inbox' || kind === 'drafts') {
      const channel = params.get('c')
      const root = rest.length === 2 && rest[0] === 't' ? rest[1] : undefined
      return root && channel && rtChannel(channel) && rtRoot(root) ? { kind, channel, root } : { kind }
    }
    if (kind === 'channel' || kind === 'c') {
      const candidate = rest.at(-1)
      const root = rest.length >= 3 && rest.at(-2) === 't' && candidate && rtRoot(candidate) ? candidate : undefined
      const channel = (root ? rest.slice(0, -2) : rest).join('/')
      const mode = params.get('view')
      if (rtChannel(channel)) return { kind: 'channel', channel, root, ...(mode === 'chat' || mode === 'forum' ? { mode } : {}) }
    }
    if (kind === 'a' && /^art_[A-Za-z0-9_-]{22}$/.test(rest[0] ?? '')) {
      if (rest.length === 1) return { kind: 'artifact', artifactId: rest[0]! }
      const version = Number(rest[2])
      if (rest.length === 3 && rest[1] === 'v' && Number.isSafeInteger(version) && version > 0) {
        return { kind: 'artifact', artifactId: rest[0]!, version }
      }
    }
    if (!rest.length && (kind === 'decisions' || kind === 'pinned' || kind === 'mentions' || kind === 'overview')) return { kind }
  } catch {
    // Bad URL escapes are handled like unknown routes.
  }
  return { kind: 'inbox' }
}

export function formatRoute(route: UiRoute): string {
  if (route.kind === 'channel') {
    const thread = route.root ? '/t/' + encodeURIComponent(route.root) : ''
    const view = !route.root && route.mode ? '?view=' + route.mode : ''
    return '#/c/' + encodeURIComponent(route.channel) + thread + view
  }
  if (route.kind === 'artifact') {
    return '#/a/' + encodeURIComponent(route.artifactId) + (route.version ? '/v/' + route.version : '')
  }
  if ((route.kind === 'inbox' || route.kind === 'drafts') && route.root && route.channel) {
    return '#/' + route.kind + '/t/' + encodeURIComponent(route.root) + '?c=' + encodeURIComponent(route.channel)
  }
  return '#/' + route.kind
}

function rtChannel(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/.test(value)
}

function rtRoot(value: string): boolean {
  return /^[1-9]\d{0,15}$/.test(value)
}
