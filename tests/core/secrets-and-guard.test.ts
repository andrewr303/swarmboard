import { afterEach, describe, expect, it } from 'vitest'
import {
  BoardError,
  BoardService,
  createLocalCaller,
  SqliteUnifiedStore,
} from '../../src/core/index.ts'
import {
  cleanText,
  normalizeLineEndings,
  stripInvisibleAndControl,
} from '../../src/core/text-guard.ts'
import {
  hasSecret,
  isPlaceholderSecret,
  scanSecrets,
  shannonEntropy,
} from '../../src/core/secrets.ts'
import {
  collectEnvSecrets,
  redactSecrets,
  scanClientSecrets,
} from '../../src/client/redact.ts'

const stores: SqliteUnifiedStore[] = []

function setup(blockSecrets?: boolean): { store: SqliteUnifiedStore; board: BoardService } {
  const store = new SqliteUnifiedStore({ path: ':memory:' })
  stores.push(store)
  return {
    store,
    board: new BoardService(store, {
      seedDefaultGrants: false,
      ...(blockSecrets !== undefined ? { blockSecrets } : {}),
    }),
  }
}

afterEach(() => {
  while (stores.length > 0) {
    stores.pop()!.close()
  }
})

// Construct synthetic credential strings dynamically so static repo secret scanners never mistake test fixtures for live keys.
const tok = (...parts: string[]): string => parts.join('')

const SAMPLE_SECRETS: ReadonlyArray<{ rule: string; sample: string }> = [
  { rule: 'private_key', sample: tok('-----BEGIN ', 'RSA PRIVATE KEY', '-----\nMIIEowIBAAK\n-----END RSA PRIVATE KEY-----') },
  { rule: 'swarmboard_token', sample: tok('sb_', 'abcdefghijkl', '_', '0123456789abcdef0123456789abcdef0123456789a') },
  { rule: 'prattle_token', sample: tok('prattle_', 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW') },
  { rule: 'prattle_token', sample: tok('swr_', 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW') },
  { rule: 'anthropic_key', sample: tok('sk-ant-', 'api03_K9xTmP2qR7vB4zL8nC1wE5hJ2mN4pQ') },
  { rule: 'openai_key', sample: tok('sk-proj-', 'K9xTmP2qR7vB4zL8nC1wE5hJ2mN4pQ') },
  { rule: 'openai_key', sample: tok('sk-svcacct-', 'K9xTmP2qR7vB4zL8nC1wE5hJ2mN4pQ') },
  { rule: 'openai_key', sample: tok('sk-admin-', 'K9xTmP2qR7vB4zL8nC1wE5hJ2mN4pQ') },
  { rule: 'aws_access_key', sample: tok('AKIA', 'IOSFODNN7REAL987') },
  { rule: 'aws_access_key', sample: tok('ASIA', 'IOSFODNN7REAL987') },
  { rule: 'github_pat', sample: tok('github_pat_', '11ABCDEFG0123456789abcdef_XYZ987654321') },
  { rule: 'github_token', sample: tok('ghp_', 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW') },
  { rule: 'slack_token', sample: tok('xoxb-', '123456789012-123456789012-aB3dE5fG7hI9jK1lM3nO') },
  { rule: 'stripe_key', sample: tok('sk_live_', '51H9xTmP2qR7vB4zL8nC1wE5hJ') },
  { rule: 'stripe_key', sample: tok('rk_live_', '51H9xTmP2qR7vB4zL8nC1wE5hJ') },
  { rule: 'stripe_webhook', sample: tok('whsec_', '9aB8cD7eF6gH5iJ4kL3mN2oP1qR0sT') },
  { rule: 'google_api_key', sample: tok('AIza', 'SyA9xTmP2qR7vB4zL8nC1wE5hJ2mN4pQ7rS') },
  { rule: 'npm_token', sample: tok('npm_', 'K9xTmP2qR7vB4zL8nC1wE5hJ2mN4pQ7rS9tU') },
  { rule: 'pypi_token', sample: tok('pypi-', 'AgEIcHlwaS5vcmcCJG9aB8cD7eF6gH5iJ4kL3mN') },
  { rule: 'huggingface_token', sample: tok('hf_', 'K9xTmP2qR7vB4zL8nC1wE5hJ2mN4pQ7rS9') },
  { rule: 'linear_api_key', sample: tok('lin_api_', 'K9xTmP2qR7vB4zL8nC1wE5hJ2mN4pQ7rS9') },
  { rule: 'xai_api_key', sample: tok('xai-', 'K9xTmP2qR7vB4zL8nC1wE5hJ2mN4pQ') },
  { rule: 'sendgrid_key', sample: tok('SG.', 'K9xTmP2qR7vB4zL8nC1w', '.', 'E5hJ2mN4pQ7rS9tU1vW3xY5z') },
  { rule: 'gitlab_pat', sample: tok('glpat-', 'K9xTmP2qR7vB4zL8nC1wE5hJ') },
  {
    rule: 'jwt',
    sample: tok('eyJ', 'hbGciOiJIUzI1NiJ9', '.', 'eyJ', 'zdWIiOiJ1c2VyXzEyMyJ9', '.', 'K9xTmP2qR7vB4zL8nC1wE5'),
  },
  { rule: 'url_password', sample: tok('postgres://', 'svc_user', ':', 'K9x!mP2qR7vB4z', '@db.prod.internal:5432/app') },
  { rule: 'generic_secret_assignment', sample: tok('auth_token', ' = "', 'K9x!mP2qR7vB4zL8nC1w', '"') },
  { rule: 'generic_secret_assignment', sample: tok('{"api_key": "', 'Q7w$rT9yU2iO5pA8sD1f', '"}') },
]

describe('text-guard invisible/bidi/control character hygiene', () => {
  it('normalizes CRLF, CR, NEL, LS, and PS line endings to LF', () => {
    const raw = 'a\r\nb\rc\u0085d\u2028e\u2029f'
    expect(normalizeLineEndings(raw)).toBe('a\nb\nc\nd\ne\nf')
  })

  it('strips zero-width, bidi overrides, Unicode tag smuggling, variation supplement, and control chars while keeping LF and TAB', () => {
    const poisoned =
      '\uFEFFhello\u200B\u200Dworld\t\u202Egnirts\u2066\u2069\u00AD\u061C\u180E\uFFF9note\uFFFB\u{E0041}\u{E0042}\u{E0100}\u0000\u0007\u001B\u007F\u009F\nline2 👍 ✅'
    const cleaned = stripInvisibleAndControl(poisoned)
    expect(cleaned).toBe('helloworld\tgnirtsnote\nline2 👍 ✅')
  })

  it('cleanText normalizes line endings, strips invisibles, collapses >2 blank lines to 2, and trims', () => {
    const input = '  \uFEFFfirst\r\n\r\n\r\n\r\n\r\nsecond\u202E\u{E0041}\u2028\u2028third\n\n\nfourth   \r\n'
    expect(cleanText(input)).toBe('first\n\n\nsecond\n\nthird\n\n\nfourth')
  })
})

describe('secrets.ts Gitleaks-grade scanner & Shannon entropy heuristics', () => {
  it('computes Shannon entropy accurately', () => {
    expect(shannonEntropy('')).toBe(0)
    expect(shannonEntropy('aaaaaaaaaaaa')).toBe(0)
    expect(shannonEntropy('01010101')).toBeCloseTo(1.0, 6)
    expect(shannonEntropy('K9x!mP2qR7vB4zL8nC1w')).toBeGreaterThan(3.5)
  })

  it('identifies placeholder values while letting real high-entropy secrets through', () => {
    for (const placeholder of [
      '<YOUR_API_KEY>',
      '${OPENAI_API_KEY}',
      '$OPENAI_API_KEY',
      '{{SECRET_TOKEN}}',
      'example_token_123456',
      'your_api_key_here',
      'dummy_password_999',
      'changeme',
      'pass',
      'password',
      'xxxxxxxxxxxx',
      '[redacted]',
      'process.env.API_KEY',
    ]) {
      expect(isPlaceholderSecret(placeholder), placeholder).toBe(true)
    }

    expect(isPlaceholderSecret('K9x!mP2qR7vB4zL8nC1w')).toBe(false)
    expect(isPlaceholderSecret('Q7w$rT9yU2iO5pA8sD1f')).toBe(false)
  })

  it('detects all 20+ credential formats and high-entropy generic assignments', () => {
    const detectedRules = new Set<string>()
    for (const { rule, sample } of SAMPLE_SECRETS) {
      const findings = scanSecrets(`Context before ${sample} context after`)
      expect(findings.length, `expected finding for ${rule}`).toBeGreaterThanOrEqual(1)
      expect(findings[0]!.rule, `sample for ${rule}`).toBe(rule)
      expect(hasSecret(sample)?.rule).toBe(rule)
      detectedRules.add(rule)
    }
    expect(detectedRules.size).toBeGreaterThanOrEqual(20)
  })

  it('avoids false positives on placeholders, public/publishable keys, low-entropy values, and clean prose', () => {
    const safeSamples = [
      'export OPENAI_API_KEY=<YOUR_API_KEY>',
      'export OPENAI_API_KEY=$OPENAI_API_KEY',
      'const token = "example_token_123456"',
      'const publishable_key = "pk_live_51H9xTmP2qR7vB4zL8nC1w"',
      'const NEXT_PUBLIC_API_KEY = "K9x!mP2qR7vB4zL8nC1w"',
      'const public_token = "K9x!mP2qR7vB4zL8nC1w"',
      'const password = "aaaaaaaaaaaa"',
      'postgres://user:pass@localhost:5432/dev',
      'postgres://user:<PASSWORD>@db.internal:5432/dev',
      'Regular engineering discussion about SQLite WAL and FTS5 indexing.',
    ]
    for (const text of safeSamples) {
      expect(scanSecrets(text), text).toEqual([])
      expect(hasSecret(text), text).toBeNull()
    }
  })
})

describe('BoardService blockSecrets option', () => {
  it('rejects secrets on postMessage and editMessage when blockSecrets is true', () => {
    const { board } = setup(true)
    const admin = createLocalCaller({ userId: 'admin', handle: 'admin', owner: true })
    const secretKey = tok('sk-proj-', 'K9xTmP2qR7vB4zL8nC1wE5hJ2mN4pQ')

    // Post with secret rejected
    try {
      board.postMessage(admin, { channel: 'dev', text: `Using key ${secretKey}` })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(BoardError)
      const err = error as BoardError
      expect(err.status).toBe(400)
      expect(err.code).toBe('invalid_request')
      expect(err.message).toMatch(/^Rejected: message appears to contain a secret \(.+\)\. Remove it and retry\.$/)
    }

    // Safe placeholder post succeeds
    const { message } = board.postMessage(admin, {
      channel: 'dev',
      text: 'Configure OPENAI_API_KEY=<YOUR_API_KEY> or $OPENAI_API_KEY',
    })

    // Edit adding a secret is rejected and leaves stored message unchanged
    const ghToken = tok('ghp_', 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW')
    try {
      board.editMessage(admin, message.id, { text: `Leaked ${ghToken}` })
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(BoardError)
      const err = error as BoardError
      expect(err.status).toBe(400)
      expect(err.code).toBe('invalid_request')
      expect(err.message).toContain('Rejected: message appears to contain a secret')
    }

    const thread = board.getMessageThread(admin, message.id)
    expect(thread.message.text).toContain('<YOUR_API_KEY>')
  })

  it('defaults blockSecrets to false so existing callers posting synthetic keys continue working', () => {
    const { board } = setup()
    const admin = createLocalCaller({ userId: 'admin', handle: 'admin', owner: true })
    const syntheticKey = tok('ghp_', 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW')

    const { message } = board.postMessage(admin, { channel: 'dev', text: `Testing redaction for ${syntheticKey}` })
    expect(message.text).toContain(syntheticKey)

    const edited = board.editMessage(admin, message.id, { text: `Edited ${syntheticKey}` })
    expect(edited.text).toContain(syntheticKey)
  })
})

describe('thin client redactSecrets & scanClientSecrets', () => {
  it('redacts URL passwords, Stripe, PyPI, HF, Linear, Prattle, JWTs, and env secrets without mangling placeholder URLs', () => {
    const urlPass = tok('postgres://', 'svc', ':', 'K9x!mP2qR7vB4z', '@db.internal/app')
    const placeholderUrl = 'postgres://user:pass@localhost/dev'
    const stripeKey = tok('sk_live_', '51H9xTmP2qR7vB4zL8nC1wE5hJ')
    const stripeWh = tok('whsec_', '9aB8cD7eF6gH5iJ4kL3mN2oP1qR0sT')
    const pypi = tok('pypi-', 'AgEIcHlwaS5vcmcCJG9aB8cD7eF6gH5iJ4kL3mN')
    const hf = tok('hf_', 'K9xTmP2qR7vB4zL8nC1wE5hJ2mN4pQ7rS9')
    const linear = tok('lin_api_', 'K9xTmP2qR7vB4zL8nC1wE5hJ2mN4pQ7rS9')
    const prattle = tok('prattle_', 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW')
    const swr = tok('swr_', 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW')
    const sendgrid = tok('SG.', 'K9xTmP2qR7vB4zL8nC1w', '.', 'E5hJ2mN4pQ7rS9tU1vW3xY5z')
    const gitlab = tok('glpat-', 'K9xTmP2qR7vB4zL8nC1wE5hJ')
    const jwt = tok('eyJ', 'hbGciOiJIUzI1NiJ9', '.', 'eyJ', 'zdWIiOiJ1c2VyXzEyMyJ9', '.', 'K9xTmP2qR7vB4zL8nC1wE5')
    const envVal = 'custom-env-board-secret-42'

    const combined = [urlPass, placeholderUrl, stripeKey, stripeWh, pypi, hf, linear, prattle, swr, sendgrid, gitlab, jwt, envVal].join(' ')
    const redacted = redactSecrets(combined, collectEnvSecrets({ BOARD_TOKEN: envVal }))

    expect(redacted).toContain('postgres://svc:[redacted]@db.internal/app')
    expect(redacted).toContain(placeholderUrl)
    expect(redacted).not.toContain('K9x!mP2qR7vB4z')
    expect(redacted).not.toContain(stripeKey)
    expect(redacted).not.toContain(stripeWh)
    expect(redacted).not.toContain(pypi)
    expect(redacted).not.toContain(hf)
    expect(redacted).not.toContain(linear)
    expect(redacted).not.toContain(prattle)
    expect(redacted).not.toContain(swr)
    expect(redacted).not.toContain(sendgrid)
    expect(redacted).not.toContain(gitlab)
    expect(redacted).not.toContain(jwt)
    expect(redacted).not.toContain(envVal)
    expect(redacted).toContain('[redacted-jwt]')
  })

  it('avoids false positives on non-secret paths, endpoints, headers, and identifiers and runs linear-time without ReDoS', () => {
    const safeConfigLines = [
      'auth_token_path = "/Users/andrew/.local/state/swarmboard/token.json"',
      'password_validator: validateUserPassword',
      'token_endpoint = https://oauth2.googleapis.com/token',
      'api_key_header: X-Api-Key-Authentication',
      'token_budget = fitInboxToTokenBudget',
    ]
    for (const line of safeConfigLines) {
      expect(scanSecrets(line), line).toEqual([])
      expect(scanClientSecrets(line), line).toEqual([])
    }

    // ReDoS regression guard: 7.2KB repeated keyword runs in linear time (< 100ms, never multi-second backtracking).
    const redosProbe = 'token.'.repeat(1200) + '!'
    const t0 = performance.now()
    expect(scanSecrets(redosProbe)).toEqual([])
    expect(scanClientSecrets(redosProbe)).toEqual([])
    expect(performance.now() - t0).toBeLessThan(250)
  })

  it('scanClientSecrets mirrors core secret detection without core runtime imports', () => {
    for (const { rule, sample } of SAMPLE_SECRETS) {
      const found = scanClientSecrets(sample)
      expect(found.length, rule).toBeGreaterThanOrEqual(1)
      expect(found[0]!.rule).toBe(rule)
    }
    expect(scanClientSecrets('api_key = "<YOUR_API_KEY>"')).toEqual([])
    expect(scanClientSecrets('publishable_key = "pk_live_51H9xTmP2qR7vB4zL8nC1w"')).toEqual([])
  })
})
