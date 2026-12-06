import type { Env } from './resolve.ts'

export interface ClientSecretFinding {
  readonly rule: string
  readonly description: string
}

interface ClientSecretRule {
  readonly rule: string
  readonly description: string
  readonly pattern: RegExp
  readonly validate?: (match: RegExpExecArray) => boolean
}

const PLACEHOLDER_WRAPPERS_RE =
  /^(?:<[^>]+>|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|\{\{[^}]+\}\}|\[[^\]]+\]|%[^%]+%)$/
const PLACEHOLDER_EXACT_RE =
  /^(?:pass|password|passwd|pwd|secret|token|key|apikey|api_key|api-key|auth|auth_token|user|username|admin|root|test|demo|local|localhost|dev|none|null|undefined|empty|true|false|placeholder|changeme|change-me|change_me|example|sample|dummy|fake|mock|redacted|todo|fixme|\*+|x+)$/i
const PLACEHOLDER_WORD_RE =
  /(?:^|[^a-z0-9])(?:example|sample|dummy|fake|mock|placeholder|changeme|change[_-]?me|replace[_-]?me|your|insert[_-]?here|todo|fixme|redacted|not[_-]?a[_-]?secret|xxxx+)(?:$|[^a-z0-9])/i
const ENV_REF_RE = /^(?:process\.)?env\.[A-Za-z_][A-Za-z0-9_]*$/
const REPEATED_CHAR_RE = /^([A-Za-z0-9*._-])\1{5,}$/
const PUBLIC_KEY_NAME_RE = /(?:public|publishable)/i
const PUBLIC_VALUE_PREFIX_RE = /^pk_(?:live|test)_/
const SECRET_KEY_NAME_RE = /(?:api_?key|secret|password|passwd|token|auth_?token)/i
const NON_SECRET_KEY_SUFFIX_RE =
  /(?:^|[_.-])(?:public|publishable|path|file|dir|url|uri|endpoint|header|name|field|label|budget|limit|count|len|length|size|validator|checker|parser|formatter|schema|type|kind|mode|prefix|suffix|regex|pattern|hint|help|desc|description|error|msg|message|status|state|expired|expiry|ttl|timeout|window|cache|ref|hash|fingerprint|digest)$/i
const PLAIN_IDENTIFIER_RE = /^[A-Za-z][A-Za-z_-]{11,}$/

function shannonEntropy(s: string): number {
  if (s.length === 0) return 0
  const counts = new Map<string, number>()
  for (const ch of s) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1)
  }
  let entropy = 0
  const len = s.length
  for (const count of counts.values()) {
    const p = count / len
    entropy -= p * Math.log2(p)
  }
  return entropy
}

function isPlaceholderSecret(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed.length === 0) return true
  if (PLACEHOLDER_WRAPPERS_RE.test(trimmed)) return true
  if (PLACEHOLDER_EXACT_RE.test(trimmed)) return true
  if (PLACEHOLDER_WORD_RE.test(trimmed)) return true
  if (ENV_REF_RE.test(trimmed)) return true
  if (REPEATED_CHAR_RE.test(trimmed)) return true
  if (trimmed.length >= 8 && new Set(trimmed.toLowerCase()).size <= 2) return true
  return false
}

const CLIENT_SECRET_RULES: readonly ClientSecretRule[] = [
  {
    rule: 'private_key',
    description: 'PEM private key',
    pattern: /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----/g,
  },
  {
    rule: 'swarmboard_token',
    description: 'Swarmboard API token',
    pattern: /(?<![A-Za-z0-9_-])sb_[a-z2-7]{12}_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
  },
  {
    rule: 'prattle_token',
    description: 'Prattle/Swarmboard token',
    pattern: /(?<![A-Za-z0-9_-])(?:prattle|swr)_[A-Za-z0-9_-]{30,}(?![A-Za-z0-9_-])/g,
  },
  {
    rule: 'anthropic_key',
    description: 'Anthropic API key',
    pattern: /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
  },
  {
    rule: 'openai_key',
    description: 'OpenAI/AI API key',
    pattern: /(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
  },
  {
    rule: 'aws_access_key',
    description: 'AWS access key ID',
    pattern: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g,
  },
  {
    rule: 'github_pat',
    description: 'GitHub fine-grained personal access token',
    pattern: /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9_])/g,
  },
  {
    rule: 'github_token',
    description: 'GitHub token',
    pattern: /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9_])/g,
  },
  {
    rule: 'slack_token',
    description: 'Slack token',
    pattern: /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{16,}(?![A-Za-z0-9_-])/g,
  },
  {
    rule: 'stripe_key',
    description: 'Stripe live API key',
    pattern: /(?<![A-Za-z0-9_])(?:sk|rk)_live_[A-Za-z0-9]{16,}(?![A-Za-z0-9_])/g,
  },
  {
    rule: 'stripe_webhook',
    description: 'Stripe webhook secret',
    pattern: /(?<![A-Za-z0-9_])whsec_[A-Za-z0-9_]{16,}(?![A-Za-z0-9_])/g,
  },
  {
    rule: 'google_api_key',
    description: 'Google API key',
    pattern: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}(?![A-Za-z0-9_-])/g,
  },
  {
    rule: 'npm_token',
    description: 'npm access token',
    pattern: /(?<![A-Za-z0-9_])npm_[A-Za-z0-9]{20,}(?![A-Za-z0-9_])/g,
  },
  {
    rule: 'pypi_token',
    description: 'PyPI API token',
    pattern: /(?<![A-Za-z0-9_-])pypi-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
  },
  {
    rule: 'huggingface_token',
    description: 'HuggingFace token',
    pattern: /(?<![A-Za-z0-9_])hf_[A-Za-z0-9]{20,}(?![A-Za-z0-9_])/g,
  },
  {
    rule: 'linear_api_key',
    description: 'Linear API key',
    pattern: /(?<![A-Za-z0-9_])lin_api_[A-Za-z0-9]{20,}(?![A-Za-z0-9_])/g,
  },
  {
    rule: 'xai_api_key',
    description: 'xAI API key',
    pattern: /(?<![A-Za-z0-9_-])xai-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
  },
  {
    rule: 'sendgrid_key',
    description: 'SendGrid API key',
    pattern: /(?<![A-Za-z0-9_.-])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
  },
  {
    rule: 'gitlab_pat',
    description: 'GitLab personal access token',
    pattern: /(?<![A-Za-z0-9_-])glpat-[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
  },
  {
    rule: 'jwt',
    description: 'JSON Web Token (JWT)',
    pattern: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g,
  },
  {
    rule: 'url_password',
    description: 'URL with embedded password',
    pattern: /\b[a-z][a-z0-9+.-]{1,15}:\/\/([^:@/\s]{1,64}):([^@/\s]{1,256})@[^\s/@]+/gi,
    validate: (match) => {
      const password = match[2] ?? ''
      return password.length > 0 && !isPlaceholderSecret(password)
    },
  },
  {
    rule: 'generic_secret_assignment',
    description: 'high-entropy credential assignment',
    pattern:
      /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]{1,64})['"`]?\s*[:=]\s*['"`]?([^\s'"`,;)}\]]{12,256})/g,
    validate: (match) => {
      const keyName = match[1] ?? ''
      const value = match[2] ?? ''
      if (!SECRET_KEY_NAME_RE.test(keyName)) return false
      if (PUBLIC_KEY_NAME_RE.test(keyName)) return false
      if (NON_SECRET_KEY_SUFFIX_RE.test(keyName)) return false
      if (PUBLIC_VALUE_PREFIX_RE.test(value)) return false
      if (value.startsWith('/') || value.startsWith('./') || value.startsWith('../')) return false
      if (/^https?:\/\//i.test(value)) return false
      if (PLAIN_IDENTIFIER_RE.test(value)) return false
      if (isPlaceholderSecret(value)) return false
      return shannonEntropy(value) > 3.5
    },
  },
]

/** Collect only credential values used by the configured board and session transports. */
export function collectEnvSecrets(env: Env): string[] {
  return ['SWARMBOARD_TOKEN', 'BOARD_TOKEN', 'CLAUDE_CODE_MESSAGING_TOKEN']
    .map(key => env[key]?.trim())
    .filter((value): value is string => value !== undefined && value.length >= 8)
}

/** Mask known credential formats in exported text and diagnostics. */
export function redactSecrets(text: string, extraSecrets: readonly string[] = []): string {
  let out = text
    .replace(/-----BEGIN ([A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/g, '[redacted-private-key]')
    .replace(/(?<![A-Za-z0-9_-])(sb_[a-z2-7]{12})_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, '$1_[redacted]')
    .replace(
      /\b([a-z][a-z0-9+.-]{1,15}:\/\/[^:@/\s]{1,64}):([^@/\s]{1,256})@/gi,
      (full, prefix: string, password: string) =>
        isPlaceholderSecret(password) ? full : `${prefix}:[redacted]@`,
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[redacted]')
    .replace(/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/g, '[redacted-jwt]')
    .replace(
      /\b(?:sk-(?:proj-|svcacct-|admin-|ant-)?[A-Za-z0-9_-]{16,}|(?:sk|rk)_live_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,}|lin_api_[A-Za-z0-9]{20,}|xai-[A-Za-z0-9_-]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/g,
      '[redacted-key]',
    )
    .replace(
      /\b(?:github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|(?:prattle|swr)_[A-Za-z0-9_-]{30,})/g,
      '[redacted-token]',
    )
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[redacted-aws-key]')
  for (const secret of extraSecrets) {
    if (secret.length >= 8) out = out.split(secret).join('[redacted]')
  }
  return out
}

/**
 * Thin client-side secret scanner for CLI/MCP pre-post warnings without importing `src/core`.
 */
export function scanClientSecrets(text: string): ReadonlyArray<ClientSecretFinding> {
  if (!text) return []
  const spans: Array<{ index: number; length: number; rule: string; description: string }> = []
  for (const rule of CLIENT_SECRET_RULES) {
    rule.pattern.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = rule.pattern.exec(text)) !== null) {
      if (rule.validate && !rule.validate(match)) continue
      const index = match.index
      const length = match[0].length
      if (spans.some((s) => s.index < index + length && index < s.index + s.length)) continue
      spans.push({ index, length, rule: rule.rule, description: rule.description })
    }
  }
  spans.sort((a, b) => a.index - b.index)
  return spans.map(({ rule, description }) => ({ rule, description }))
}

/**
 * True Damerau-Levenshtein edit distance where an adjacent transposition counts as 1 edit.
 */
export function damerauLevenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  if (a === b) return 0

  const maxDist = m + n
  const d: number[][] = Array.from({ length: m + 2 }, () => new Array<number>(n + 2).fill(0))
  d[0]![0] = maxDist
  for (let i = 0; i <= m; i++) {
    d[i + 1]![0] = maxDist
    d[i + 1]![1] = i
  }
  for (let j = 0; j <= n; j++) {
    d[0]![j + 1] = maxDist
    d[1]![j + 1] = j
  }

  const da = new Map<string, number>()
  for (let i = 1; i <= m; i++) {
    let db = 0
    for (let j = 1; j <= n; j++) {
      const i1 = da.get(b[j - 1]!) ?? 0
      const j1 = db
      let cost = 1
      if (a[i - 1] === b[j - 1]) {
        cost = 0
        db = j
      }
      d[i + 1]![j + 1] = Math.min(
        d[i]![j]! + cost,
        d[i + 1]![j]! + 1,
        d[i]![j + 1]! + 1,
        d[i1]![j1]! + (i - i1 - 1) + 1 + (j - j1 - 1),
      )
    }
    da.set(a[i - 1]!, i)
  }

  return d[m + 1]![n + 1]!
}

function maxChannelEditDistance(a: string, b: string): number {
  const minLen = Math.min(a.length, b.length)
  if (minLen <= 2) return 0
  if (minLen <= 5) return 1
  return 2
}

/**
 * Finds the closest existing channel name to `target` for CLI/MCP typo warnings without importing `src/core`.
 */
export function findSimilarChannel(target: string, existing: readonly string[]): string | null {
  const normTarget = (target.startsWith('#') ? target.slice(1) : target).trim().toLowerCase()
  if (!normTarget) return null

  const normalized = existing.map((raw) => ({
    raw,
    norm: (raw.startsWith('#') ? raw.slice(1) : raw).trim().toLowerCase(),
  }))

  if (normalized.some((c) => c.norm === normTarget)) return null

  const pickBest = (
    candidates: ReadonlyArray<{ raw: string; key: string }>,
    ref: string,
  ): string | null => {
    let best: { raw: string; dist: number; lenDiff: number } | null = null
    for (const cand of candidates) {
      const limit = maxChannelEditDistance(ref, cand.key)
      if (limit === 0) continue
      const dist = damerauLevenshtein(ref, cand.key)
      if (dist === 0 || dist > limit) continue
      const lenDiff = Math.abs(ref.length - cand.key.length)
      if (
        best === null ||
        dist < best.dist ||
        (dist === best.dist && lenDiff < best.lenDiff) ||
        (dist === best.dist && lenDiff === best.lenDiff && cand.raw.localeCompare(best.raw) < 0)
      ) {
        best = { raw: cand.raw, dist, lenDiff }
      }
    }
    return best?.raw ?? null
  }

  const lastSlash = normTarget.lastIndexOf('/')
  if (lastSlash !== -1) {
    const parentPrefix = normTarget.slice(0, lastSlash + 1)
    const targetLeaf = normTarget.slice(lastSlash + 1)
    const siblings = normalized
      .filter((c) => {
        if (!c.norm.startsWith(parentPrefix)) return false
        const rest = c.norm.slice(parentPrefix.length)
        return rest.length > 0 && !rest.includes('/')
      })
      .map((c) => ({ raw: c.raw, key: c.norm.slice(parentPrefix.length) }))

    const siblingMatch = pickBest(siblings, targetLeaf)
    if (siblingMatch !== null) return siblingMatch
  }

  return pickBest(
    normalized.map((c) => ({ raw: c.raw, key: c.norm })),
    normTarget,
  )
}
