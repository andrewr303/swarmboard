import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { BoardClient } from './client.ts'
import { clientError } from './errors.ts'
import type { OpInput } from './ops.ts'
import type { CallOptions } from './types.ts'

const MAX_FILE_BYTES = 4 * 1024 * 1024
const SECRET_NAMES = /^\.env|\.pem$|\.key$|^id_(?:rsa|ed25519)|\.p12$|\.keystore$/i
const SECRET_DIRECTORIES = new Set(['.ssh', '.aws', '.gnupg', '.git', '.config'])

function assertPublishablePath(path: string): void {
  const secret = SECRET_NAMES.test(basename(path)) || path.split(sep).some((part) => SECRET_DIRECTORIES.has(part.toLowerCase()))
  if (secret) throw clientError('invalid_request', 'Artifact path matches a protected credential or configuration path')
}

export interface ArtifactFile {
  readonly name: string
  readonly type: string
  readonly data: Uint8Array
}

function artifactMediaType(name: string): string {
  if (name.toLowerCase().endsWith('.review.json')) return 'application/vnd.swarmboard.review+json'
  const extension = extname(name).toLowerCase()
  const types: Readonly<Record<string, string>> = {
    '.md': 'text/markdown', '.markdown': 'text/markdown', '.html': 'text/html', '.htm': 'text/html',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
    '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
    '.txt': 'text/plain', '.log': 'text/plain', '.csv': 'text/csv', '.json': 'application/json',
    '.diff': 'text/plain', '.patch': 'text/plain', '.dot': 'text/plain', '.gv': 'text/plain',
    '.mmd': 'text/plain', '.mermaid': 'text/plain',
  }
  return types[extension] ?? 'application/octet-stream'
}

export function inlineArtifact(name: string, text: string): ArtifactFile {
  const data = new TextEncoder().encode(text)
  if (data.length > MAX_FILE_BYTES) throw clientError('invalid_request', 'An artifact file may be up to 4 MiB')
  return { name, type: artifactMediaType(name), data }
}

export function readArtifactFile(path: string, cwd: string, roots?: readonly string[]): ArtifactFile {
  const requested = resolve(cwd, path)
  if (roots) assertPublishablePath(requested)
  let file: string
  try {
    file = realpathSync(requested)
  } catch {
    throw clientError('invalid_request', 'Artifact path does not resolve to a readable file')
  }
  if (roots) {
    assertPublishablePath(file)
    const allowed = roots.some((root) => {
      try {
        const child = relative(realpathSync(resolve(cwd, root)), file)
        return child !== '' && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
      } catch {
        return false
      }
    })
    if (!allowed) {
      throw clientError('invalid_request', 'Artifact path is outside the project and SWARMBOARD_ARTIFACT_ROOTS')
    }
  }
  const stat = statSync(file)
  if (!stat.isFile()) throw clientError('invalid_request', 'Artifact path must be a regular file')
  if (stat.size > MAX_FILE_BYTES) throw clientError('invalid_request', 'An artifact file may be up to 4 MiB')
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw clientError('invalid_request', 'Artifact file changed while it was being opened')
    }
    const data = new Uint8Array(Math.min(opened.size + 1, MAX_FILE_BYTES + 1))
    let length = 0
    while (length < data.length) {
      const count = readSync(fd, data, length, data.length - length, null)
      if (count === 0) break
      length += count
    }
    if (length !== opened.size || length > MAX_FILE_BYTES || fstatSync(fd).size !== opened.size) {
      throw clientError('invalid_request', 'Artifact file changed while it was being read')
    }
    const name = basename(requested)
    return { name, type: artifactMediaType(name), data: data.subarray(0, length) }
  } finally {
    closeSync(fd)
  }
}

export function reviewArtifact(name: string, guide: unknown, patch: string): ArtifactFile {
  if (!guide || typeof guide !== 'object' || Array.isArray(guide)) {
    throw clientError('invalid_request', 'A review guide must be a JSON object')
  }
  if (Buffer.byteLength(patch) > 2 * 1024 * 1024) throw clientError('invalid_request', 'A guided review patch may be up to 2 MiB')
  const file = inlineArtifact(name, JSON.stringify({ ...guide, kind: 'swarmboard-review', version: 1, patch }))
  return { ...file, type: 'application/vnd.swarmboard.review+json' }
}

export async function publishArtifactFile(
  client: BoardClient,
  file: ArtifactFile,
  input: Omit<OpInput<'publishArtifact'>, 'attachment' | 'rendition'>,
  rendition?: ArtifactFile,
  opts?: Pick<CallOptions, 'signal'>,
) {
  const attachment = await client.upload({ ...file, name: input.name ?? file.name }, opts)
  const image = rendition ? await client.upload(rendition, opts) : undefined
  return client.collab.publishArtifact({
    ...input, attachment: attachment.id, ...(image ? { rendition: image.id } : {}),
  }, opts)
}

export function artifactReference(value: string): { artifact: string; version?: number } {
  const match = /^(art_[A-Za-z0-9_-]{22})(?:@v?([1-9]\d{0,5}))?$/.exec(value)
  if (!match) throw clientError('invalid_request', 'Expected an artifact ID with an optional @vN version')
  return { artifact: match[1]!, ...(match[2] ? { version: Number(match[2]) } : {}) }
}
