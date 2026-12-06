export interface SecretFinding {
  readonly rule: string
  readonly description: string
  readonly index: number
  readonly length: number
}

interface SecretRule {
  readonly rule: string
  readonly description: string
  readonly pattern: RegExp
  readonly validate?: (match: RegExpExecArray) => boolean
}

/**
 * Computes Shannon entropy in bits per character.
 */
export function shannonEntropy(s: string): number {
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

const PLACEHOLDER_WRAPPERS_RE =
  /^(?:<[^>]+>|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|\{\{[^}]+\}\}|\[[^\]]+\]|%[^%]+%)$/
const PLACEHOLDER_EXACT_RE =
  /^(?:pass|password|passwd|pwd|secret|token|key|apikey|api_key|api-key|auth|auth_token|user|username|admin|root|test|demo|local|localhost|dev|none|null|undefined|empty|true|false|placeholder|changeme|change-me|change_me|example|sample|dummy|fake|mock|redacted|todo|fixme|\*+|x+)$/i
const PLACEHOLDER_WORD_RE =
  /(?:^|[^a-z0-9])(?:example|sample|dummy|fake|mock|placeholder|changeme|change[_-]?me|replace[_-]?me|your|insert[_-]?here|todo|fixme|redacted|not[_-]?a[_-]?secret|xxxx+)(?:$|[^a-z0-9])/i
const ENV_REF_RE = /^(?:process\.)?env\.[A-Za-z_][A-Za-z0-9_]*$/
const REPEATED_CHAR_RE = /^([A-Za-z0-9*._-])\1{5,}$/

/**
 * Returns true if `value` looks like a documentation placeholder, template variable,
 * redacted marker, or low-variety dummy string rather than a real credential.
 */
export function isPlaceholderSecret(value: string): boolean {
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

const PUBLIC_KEY_NAME_RE = /(?:public|publishable)/i
const PUBLIC_VALUE_PREFIX_RE = /^pk_(?:live|test)_/
const SECRET_KEY_NAME_RE = /(?:api_?key|secret|password|passwd|token|auth_?token)/i
const NON_SECRET_KEY_SUFFIX_RE =
  /(?:^|[_.-])(?:public|publishable|path|file|dir|url|uri|endpoint|header|name|field|label|budget|limit|count|len|length|size|validator|checker|parser|formatter|schema|type|kind|mode|prefix|suffix|regex|pattern|hint|help|desc|description|error|msg|message|status|state|expired|expiry|ttl|timeout|window|cache|ref|hash|fingerprint|digest)$/i
const PLAIN_IDENTIFIER_RE = /^[A-Za-z][A-Za-z_-]{11,}$/

const SECRET_RULES: readonly SecretRule[] = [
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

function overlaps(aStart: number, aLen: number, bStart: number, bLen: number): boolean {
  return aStart < bStart + bLen && bStart < aStart + aLen
}

/**
 * Scans text for known credential formats and high-entropy secret assignments.
 * Findings never expose raw secret values.
 */
export function scanSecrets(text: string): SecretFinding[] {
  if (!text) return []
  const findings: SecretFinding[] = []

  for (const rule of SECRET_RULES) {
    rule.pattern.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = rule.pattern.exec(text)) !== null) {
      if (rule.validate && !rule.validate(match)) continue
      const index = match.index
      const length = match[0].length
      if (findings.some((existing) => overlaps(existing.index, existing.length, index, length))) {
        continue
      }
      findings.push({
        rule: rule.rule,
        description: rule.description,
        index,
        length,
      })
    }
  }

  findings.sort((a, b) => a.index - b.index)
  return findings
}

/**
 * Returns the first detected secret finding in `text`, or `null` if none is found.
 */
export function hasSecret(text: string): SecretFinding | null {
  const findings = scanSecrets(text)
  return findings[0] ?? null
}
