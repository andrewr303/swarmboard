// Resolves bare task assignee names (`codex`, `@codex`, `andrew/codex`, `codex-worker-1`)
// into full actor IDs (`<principal>+<profile>`) for CLI and MCP task commands.
// Thin module: type-only imports only (HS-01/HS-55).
import type { BoardClient } from './client.ts'
import type { CallOptions } from './types.ts'

const PROFILE_RE = /^[a-z][a-z0-9-]{0,31}$/i

export type TaskAssigneeResolver = (raw: string | null | undefined) => Promise<string | null | undefined>

/**
 * Builds a memoized assignee resolver for one CLI/MCP invocation so batch task creation
 * calls `client.me()` (and, if needed, `client.actors()`) at most once.
 */
export function createTaskAssigneeResolver(
  client: Pick<BoardClient, 'me' | 'actors'>,
  callOpts?: CallOptions,
): TaskAssigneeResolver {
  let mePromise: Promise<Awaited<ReturnType<BoardClient['me']>>> | null = null
  let actorsPromise: Promise<Awaited<ReturnType<BoardClient['actors']>>> | null = null

  const loadMe = () => {
    mePromise ??= client.me(callOpts)
    return mePromise
  }

  const loadActors = () => {
    actorsPromise ??= client.actors({}, callOpts)
    return actorsPromise
  }

  return async (raw: string | null | undefined): Promise<string | null | undefined> => {
    if (raw === undefined || raw === null) return raw
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.includes(':')) return trimmed

    const stripped = trimmed.startsWith('@') ? trimmed.slice(1) : trimmed
    if (stripped === '') return trimmed

    // Bare profile name: `codex`, `@codex`, `andrewcode-hsaudit-ds-1`
    if (PROFILE_RE.test(stripped)) {
      const me = await loadMe()
      return `${me.principal}+${stripped.toLowerCase()}`
    }

    // Qualified `<principal>/<profile>` handle: `andrew/codex`, `@andrew/codex`
    const slash = stripped.indexOf('/')
    if (slash > 0 && slash === stripped.lastIndexOf('/')) {
      const principalPart = stripped.slice(0, slash).toLowerCase()
      const profilePart = stripped.slice(slash + 1)
      if (PROFILE_RE.test(profilePart)) {
        const me = await loadMe()
        const mePrincipalHandle = me.handle.split('/')[0]?.toLowerCase()
        if (mePrincipalHandle && principalPart === mePrincipalHandle) {
          return `${me.principal}+${profilePart.toLowerCase()}`
        }
        try {
          const actors = await loadActors()
          const target = stripped.toLowerCase()
          const matches = actors.filter((a) => a.handle.toLowerCase() === target)
          if (matches.length === 1) return matches[0]!.id
        } catch {
          // Fall through and let core validate the original value.
        }
      }
    }

    return trimmed
  }
}

/** Resolves a single task assignee (`for`) value against the authenticated caller's principal/board. */
export async function resolveTaskAssignee(
  client: Pick<BoardClient, 'me' | 'actors'>,
  raw: string | null | undefined,
  callOpts?: CallOptions,
): Promise<string | null | undefined> {
  if (raw === undefined || raw === null) return raw
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.includes(':')) return trimmed
  return createTaskAssigneeResolver(client, callOpts)(trimmed)
}
