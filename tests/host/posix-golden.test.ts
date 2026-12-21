// POSIX GOLDEN BASELINE (macOS + Linux) for Swarmboard's Windows-hardening work.
//
// What this is: a byte-exact record of how today's code behaves when it is told it runs on `darwin` or `linux`.
// The snapshots in `tests/host/__golden__/` were generated from the UNMODIFIED base (main 0109d17, before any Windows
// change). A diff here means POSIX behavior changed, i.e. a Windows fix leaked onto macOS/Linux. Either fix the
// regression, or, if the POSIX change is deliberate and reviewed, regenerate on purpose:
//
//     UPDATE_GOLDEN=1 pnpm vitest run tests/host/posix-golden.test.ts      (PowerShell: $env:UPDATE_GOLDEN='1'; ...)
//
// then read `git diff tests/host/__golden__` line by line before committing. Never regenerate to "make it green".
//
// Design rules that keep this runnable on ubuntu CI, macOS and Windows alike:
//  - Everything is driven through platform seams (`runSetup({platform})`, `daemonPaths({platform,...})`,
//    `new ClaimCache({platform,...})`, injected realpath/stat/uid). Where the code reads `process.platform` directly
//    (cli/claims.ts, mcp hygiene checks) the assertion is either host-independent or gated with `skipIf(IS_WIN)` and
//    says so. Gated tests assert inline (no snapshot file), so every snapshot is regenerable on any OS.
//  - Host paths are normalized to tokens (<HOME>, <PKG>, <ROOT>, <NODE>, <TMPDIR>), separators to `/`; pids, random
//    suffixes and timestamps to placeholders. File modes are not snapshotted (meaningless on Windows).
//  - `python3` is mocked as absent and `execFileSync` is recorded, so TOML validation reports `regex-fallback` on every
//    host and no real process is spawned. `fs.renameSync` is wrapped (delegating) so failures can be injected and
//    attempts counted. The real home, ~/.claude, ~/.codex, the installed swarmboard and any live board are never touched:
//    every path lives under a temp dir.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { claimBoardKey, saveCachedClaim } from '../../src/cli/claims.ts'
import { createProcessIo, runCli, type CliHostBridge, type CliSetupReport } from '../../src/cli/index.ts'
import { resolveHookStateDir, claimRewakeWaiter, writeHookSessionState } from '../../src/client/hooks.ts'
import { boardKeyFor, daemonPaths, writeEndpointAtomic, type EndpointRecord } from '../../src/host/daemon/index.ts'
import { buildUniversalInstructionBlock, formatSetupReport, formatUninstallReport, runSetup, runUninstall } from '../../src/host/setup.ts'
import { ClaimCache, defaultClaimsDir, deriveBoardKey } from '../../src/mcp/claim-cache.ts'
import { IS_WIN } from '../platform.ts'

// ---------------------------------------------------------------------------------------------------------------------
// Module mocks: recorded + injectable `fs.renameSync`, recorded `execFileSync` with python3 absent.
// ---------------------------------------------------------------------------------------------------------------------
const hooks = vi.hoisted(() => ({
  renameCalls: [] as Array<{ from: string; to: string }>,
  failRename: null as null | ((from: string, to: string) => Error | null),
  execCalls: [] as Array<{ file: string; args: string[]; env: Record<string, string | undefined> | null }>,
  nodeExecOk: false,
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const renameSync = ((from: fs.PathLike, to: fs.PathLike): void => {
    hooks.renameCalls.push({ from: String(from), to: String(to) })
    const injected = hooks.failRename?.(String(from), String(to))
    if (injected) throw injected
    actual.renameSync(from, to)
  }) as typeof actual.renameSync
  return { ...actual, renameSync, default: { ...actual, renameSync } }
})

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const execFileSync = ((file: string, args?: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
    hooks.execCalls.push({
      file,
      args: [...(args ?? [])],
      env: options?.env ? { HOME: options.env['HOME'], SWARMBOARD_DB: options.env['SWARMBOARD_DB'] } : null,
    })
    if (file === process.execPath) {
      if (hooks.nodeExecOk) return ''
      throw Object.assign(new Error('mock: daemon not running'), { status: 1 })
    }
    throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' })
  }) as unknown as typeof actual.execFileSync
  return { ...actual, execFileSync }
})

// ---------------------------------------------------------------------------------------------------------------------
// Golden-file plumbing
// ---------------------------------------------------------------------------------------------------------------------
const GOLDEN_DIR = path.join(import.meta.dirname, '__golden__')
const UPDATE_GOLDEN = process.env['UPDATE_GOLDEN'] === '1'
const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')

/**
 * Subjects whose POSIX behavior can only be exercised on a POSIX host: cli/claims.ts runs ownership/mode hygiene
 * (uid, 0600/0700) before it writes, which a Windows filesystem cannot satisfy even with a POSIX platform value.
 * They are skipped on a Windows host and compared on ubuntu CI / macOS, where this golden is authoritative for them.
 */
const POSIX_HOST_ONLY_SUBJECTS = ['cli/claims.ts']

function dropBlocks(text: string, prefixes: readonly string[]): string {
  if (prefixes.length === 0) return text
  return text
    .split('\n\n')
    .filter((block) => !prefixes.some((p) => block.startsWith('## ' + p)))
    .join('\n\n')
}

function expectGolden(name: string, actual: string, dropPrefixes: readonly string[] = []): void {
  expect(actual, `${name}: snapshots must not contain raw CR`).not.toContain('\r')
  const file = path.join(GOLDEN_DIR, name)
  if (UPDATE_GOLDEN) {
    fs.mkdirSync(GOLDEN_DIR, { recursive: true })
    fs.writeFileSync(file, actual)
    return
  }
  if (!fs.existsSync(file)) {
    throw new Error(`missing golden file ${name}. Generate deliberately with UPDATE_GOLDEN=1 (see the header of this test).`)
  }
  // The repo pins eol=lf; tolerate a checkout that converted anyway so only real content differences fail.
  expect(actual).toBe(dropBlocks(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), dropPrefixes))
}

const tmpDirs: string[] = []
function mkTmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  tmpDirs.push(dir)
  return dir
}
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
})

function probeSymlinks(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-golden-probe-'))
  try {
    fs.mkdirSync(path.join(dir, 't'))
    fs.symlinkSync(path.join(dir, 't'), path.join(dir, 'l'))
    return fs.lstatSync(path.join(dir, 'l')).isSymbolicLink()
  } catch {
    return false
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
/** Symlinks need Developer Mode/admin on Windows. Scenarios that link bins or skills are skipped (loudly) without them. */
const CAN_SYMLINK = probeSymlinks()

// ---------------------------------------------------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------------------------------------------------
const TOKEN_TAIL = /(<(?:HOME|PKG|XDG|ROOT|TMPDIR)>)((?:\\\\|\\|\/)[^\s"'`,\])<>=;]*)/g

interface Norm {
  /** File content: roots to tokens and the separators of the path that follows a token to `/` (keeps other bytes). */
  content(s: string): string
  /** Report/summary text: as `content`, plus every remaining backslash to `/` and volatile ids to placeholders. */
  text(s: string): string
  value(v: unknown): unknown
}

function makeNorm(tokens: ReadonlyArray<readonly [string, string]>): Norm {
  const sorted = [...tokens].sort((a, b) => b[0].length - a[0].length)
  const variants = (abs: string): string[] =>
    [...new Set([abs.replaceAll('\\', '\\\\'), abs, abs.replaceAll('\\', '/')])].sort((a, b) => b.length - a.length)
  const volatile = (s: string): string =>
    s
      .replace(/\.tmp\.swarmboard\.\d+\.[0-9a-f]{8}/g, '.tmp.swarmboard.<PID>.<RAND>')
      .replace(/\.tmp\.\d+\.[0-9a-f]{8}/g, '.tmp.<PID>.<RAND>')
      .replace(/\.tmp-\d+-[0-9a-f]{8,12}/g, '.tmp-<PID>-<RAND>')
      .replace(/\.\d+\.[0-9a-f]{8}\.tmp\b/g, '.<PID>.<RAND>.tmp')
      .replace(/swarmboard-toml-check-\d+-[0-9a-f]+\.toml/g, 'swarmboard-toml-check-<PID>-<RAND>.toml')
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<ISO>')
  const content = (input: string): string => {
    let s = input
    for (const [abs, tok] of sorted) for (const v of variants(abs)) s = s.split(v).join(tok)
    s = s.replace(TOKEN_TAIL, (_m, tok: string, rest: string) => tok + rest.replace(/\\\\|\\/g, '/'))
    return s.replace(/file:\/\/\/(<[A-Z]+>)/g, 'file://$1')
  }
  const text = (s: string): string => volatile(content(s).replaceAll('\\', '/'))
  const value = (v: unknown): unknown => {
    if (typeof v === 'string') return text(v)
    if (Array.isArray(v)) return v.map(value)
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, value(x)]))
    }
    return v
  }
  return { content: (s) => volatile(content(s)), text, value }
}

const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex')
const ascii = (s: string): string =>
  JSON.stringify(s).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

// ---------------------------------------------------------------------------------------------------------------------
// Fixture trees and byte-hash manifests
// ---------------------------------------------------------------------------------------------------------------------
interface Fx {
  readonly root: string
  readonly home: string
  readonly pkg: string
  readonly xdg: string
  write(rel: string, content: string | Buffer): void
  mkdir(rel: string): void
  symlink(rel: string, target: string): void
}

function makeFx(prefix: string): Fx {
  const root = mkTmp(prefix)
  const home = path.join(root, 'home')
  const pkg = path.join(root, 'pkg')
  const xdg = path.join(root, 'xdg')
  for (const d of [home, pkg, xdg]) fs.mkdirSync(d, { recursive: true })
  // The package the setup links from: fixed, tiny, deterministic (the real docs/skill text is not part of this golden).
  fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"swarmboard","version":"0.0.0-golden"}\n')
  for (const name of ['swarmboard', 'swarmboard-mcp', 'swarmboard-daemon']) {
    fs.mkdirSync(path.join(pkg, 'dist', 'bin'), { recursive: true })
    fs.writeFileSync(path.join(pkg, 'dist', 'bin', `${name}.mjs`), `#!/usr/bin/env node\n// golden fixture ${name}\n`)
  }
  fs.mkdirSync(path.join(pkg, 'docs', 'skill'), { recursive: true })
  fs.writeFileSync(path.join(pkg, 'docs', 'skill', 'SKILL.md'), '# Golden skill\n\nFixture skill text.\n')
  fs.writeFileSync(path.join(pkg, 'docs', 'skill', 'JOIN.md'), '# Golden join\n\nFixture join text.\n')
  return {
    root,
    home,
    pkg,
    xdg,
    write(rel, content) {
      const file = path.join(home, ...rel.split('/'))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content)
    },
    mkdir(rel) {
      fs.mkdirSync(path.join(home, ...rel.split('/')), { recursive: true })
    },
    symlink(rel, target) {
      const link = path.join(home, ...rel.split('/'))
      fs.mkdirSync(path.dirname(link), { recursive: true })
      fs.symlinkSync(target, link)
    },
  }
}

function normFor(fx: Fx): Norm {
  return makeNorm([
    [fx.home, '<HOME>'],
    [fx.pkg, '<PKG>'],
    [fx.xdg, '<XDG>'],
    [fx.root, '<ROOT>'],
    [process.execPath, '<NODE>'],
    // macOS: os.tmpdir() is /var/folders/..., its realpath /private/var/folders/...; python3's check file uses the raw one.
    [fs.realpathSync(os.tmpdir()), '<TMPDIR>'],
    [os.tmpdir(), '<TMPDIR>'],
  ])
}

function walk(dir: string, rel = ''): string[] {
  const out: string[] = []
  for (const name of fs.readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const r = rel === '' ? name : `${rel}/${name}`
    out.push(r)
    const lst = fs.lstatSync(path.join(dir, name))
    if (lst.isDirectory() && !lst.isSymbolicLink()) out.push(...walk(path.join(dir, name), r))
  }
  return out
}

interface Tree {
  readonly lines: string[]
  /** Visible text of small non-markdown files, keyed by relative path. */
  readonly contents: Map<string, string>
}

/** Sorted manifest: relative path, kind, sha256 of the normalized bytes, size, BOM and line-ending shape. */
function treeOf(dir: string, norm: Norm): Tree {
  const lines: string[] = []
  const contents = new Map<string, string>()
  // `pkg/` is the constant fixture package the setup links from; only the home (and XDG dir) can change.
  for (const rel of walk(dir).filter((r) => r !== 'pkg' && !r.startsWith('pkg/'))) {
    const abs = path.join(dir, ...rel.split('/'))
    const lst = fs.lstatSync(abs)
    if (lst.isSymbolicLink()) {
      lines.push(`${rel}  symlink -> ${norm.text(fs.readlinkSync(abs))}`)
    } else if (lst.isDirectory()) {
      lines.push(`${rel}/  dir`)
    } else {
      const bytes = Buffer.from(norm.content(fs.readFileSync(abs).toString('latin1')), 'latin1')
      const latin = bytes.toString('latin1')
      const crlf = (latin.match(/\r\n/g) ?? []).length
      const lf = (latin.match(/\n/g) ?? []).length - crlf
      const eol = crlf === 0 && lf === 0 ? 'none' : crlf > 0 && lf > 0 ? 'mixed' : crlf > 0 ? 'crlf' : 'lf'
      const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      lines.push(`${rel}  file  sha256:${sha256(bytes)}  bytes=${bytes.length}  bom=${bom ? 1 : 0}  eol=${eol}`)
      if (!rel.endsWith('.md') && bytes.length <= 4000) {
        const shown = bytes
          .toString('utf8')
          .replace(/^\ufeff/, '<BOM>')
          .replace(/\r/g, '<CR>')
        contents.set(rel, `--- ${rel}\n${shown}${shown.endsWith('\n') ? '' : '<no trailing newline>\n'}`)
      }
    }
  }
  return { lines, contents }
}

// ---------------------------------------------------------------------------------------------------------------------
// 1. runSetup / runUninstall on fixture HOMEs
// ---------------------------------------------------------------------------------------------------------------------
const HARNESS_DIRS = [
  '.claude',
  '.codex',
  '.gemini',
  '.gemini/config',
  '.gemini/antigravity',
  '.gemini/antigravity-ide',
  '.cursor',
  '.config/opencode',
  '.copilot',
  '.pi/agent',
  '.andrewcode',
  '.commandcode',
]

const CODEX_TOML_NONE = 'model = "gpt-5"\r\n\r\n[projects."/work/app"]\r\ntrust_level = "trusted"\r\n'
const CODEX_TOML_MARKED =
  'model = "gpt-5"\n\n# swarmboard:mcp:start\n[mcp_servers.swarmboard]\ncommand = "/old/swarmboard-mcp"\nargs = []\n\n[mcp_servers.swarmboard.env]\nSWARMBOARD_DB = "/old/board.db"\nSWARMBOARD_AGENT = "codex"\n# swarmboard:mcp:end\n\n[mcp_servers.other]\ncommand = "other"\n'
const CODEX_TOML_UNMARKED =
  'model = "gpt-5"\n\n[mcp_servers.swarmboard]\ncommand = "/old/swarmboard-mcp"\n\n[mcp_servers.swarmboard.env]\nSWARMBOARD_AGENT = "codex"\n\n[mcp_servers.other]\ncommand = "other"\n'
const OLD_MANAGED_BLOCK =
  '<!-- swarmboard:universal:start -->\n## Swarmboard coordination\n\nOLD TEXT FROM A PREVIOUS RELEASE\n<!-- swarmboard:universal:end -->\n\n# Gemini notes\n'

/** Every harness dir present; CRLF / BOM / front-matter instruction files; pre-existing JSON + TOML configs. */
function fullFixture(fx: Fx, toml: string, opts: { userConfig?: boolean } = {}): void {
  for (const d of HARNESS_DIRS) fx.mkdir(d)
  fx.write('AGENTS.md', '# Global rules\r\n\r\n- keep CRLF endings\r\n- second line\r\n')
  fx.write('CLAUDE.md', '---\r\ntitle: home claude\r\n---\r\n\r\n# Claude home\r\n')
  fx.write('.claude/CLAUDE.md', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# Claude user file\n\nUser notes, BOM first.\n')]))
  fx.write('.gemini/GEMINI.md', OLD_MANAGED_BLOCK)
  fx.write('.pi/agent/AGENTS.md', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# Pi rules\r\n\r\nBOM and CRLF together.\r\n')]))
  fx.write('.config/opencode/AGENTS.md', '# Opencode rules without trailing newline')
  fx.write(
    '.claude.json',
    '{\n\t"numStartups": 3,\n\t"mcpServers": {\n\t\t"swarmboard": { "type": "stdio", "command": "/old/path/swarmboard-mcp", "args": [] },\n\t\t"other": { "command": "other-mcp" }\n\t}\n}',
  )
  fx.write('.cursor/mcp.json', '{"mcpServers":{"other":{"command":"cursor-other"}}}')
  fx.write('.gemini/settings.json', '{}\n')
  fx.write('.config/opencode/opencode.json', '{"$schema":"https://opencode.ai/config.json","mcp":{"swarmboard":{"type":"local","command":["/old/swarmboard-mcp"],"enabled":true}}}\n')
  fx.write('.codex/config.toml', toml)
  fx.write('.zshenv', 'export FOO=1\n')
  if (opts.userConfig) {
    fx.write('.config/swarmboard/config.json', '{"version":1,"default":"work","boards":{"work":{"db":"/x/work.db"}},"theme":"dark"}')
  }
}

interface Scenario {
  readonly name: string
  readonly needsSymlinks: boolean
  readonly fixture: (fx: Fx) => void
  readonly setup?: Partial<Parameters<typeof runSetup>[0]>
  /** HOME env equals the fixture home (so XDG_CONFIG_HOME is honored) instead of a decoy. */
  readonly homeEnvIsFixture?: boolean
  readonly binOnPath?: boolean
  /** The `swarmboard daemon stop` child (uninstall) succeeds instead of failing. */
  readonly stopOk?: boolean
}

const LEGACY = 'oldboard'
function legacyFixture(fx: Fx): void {
  fullFixture(fx, '# oldboard:mcp:start\n[mcp_servers.oldboard]\ncommand = "/old/oldboard-mcp"\n# oldboard:mcp:end\n\n[mcp_servers.oldboard.env]\nA = "1"\n\n[mcp_servers.other]\ncommand = "other"\n')
  fx.write('.claude.json', '{"mcpServers":{"oldboard":{"command":"/old/oldboard-mcp"},"swarmboard":{"command":"/old/swarmboard-mcp"},"keep":{"command":"k"}}}\n')
  fx.write('.zshenv', '# oldboard:env:start\nexport SWARMBOARD_DB="/old/board.db"\n# oldboard:env:end\nexport KEEP=1\n')
  fx.write('AGENTS.md', '<!-- oldboard:universal:start -->\nold legacy block\n<!-- oldboard:universal:end -->\n\n# Mine\n')
  fx.write('.agents/skills/oldboard/SKILL.md', 'legacy skill\n')
  fx.symlink('.local/bin/oldboard', path.join(fx.pkg, 'dist', 'bin', 'swarmboard.mjs'))
  fx.symlink('.local/bin/oldboard-mcp', path.join(fx.pkg, 'dist', 'bin', 'swarmboard-mcp.mjs'))
  fx.symlink('.local/bin/oldboard-daemon', path.join(fx.pkg, 'dist', 'bin', 'swarmboard-daemon.mjs'))
  fx.symlink('.claude/skills/oldboard', path.join(fx.home, '.agents', 'skills', 'oldboard'))
}

const SCENARIOS: readonly Scenario[] = [
  { name: 'fresh-empty-home', needsSymlinks: true, fixture: () => {}, binOnPath: true },
  { name: 'full-mcp-off', needsSymlinks: true, fixture: (fx) => fullFixture(fx, CODEX_TOML_MARKED) },
  { name: 'full-mcp-on-toml-none', needsSymlinks: true, fixture: (fx) => fullFixture(fx, CODEX_TOML_NONE), setup: { configureMcp: true } },
  {
    name: 'full-mcp-on-toml-marked',
    needsSymlinks: true,
    fixture: (fx) => {
      fullFixture(fx, CODEX_TOML_MARKED, { userConfig: true })
      fx.write('.local/state/swarmboard/global/board.db', 'not a real database')
    },
    setup: { configureMcp: true },
    stopOk: true,
  },
  { name: 'full-mcp-on-toml-unmarked', needsSymlinks: true, fixture: (fx) => fullFixture(fx, CODEX_TOML_UNMARKED), setup: { configureMcp: true } },
  {
    name: 'imports-and-unmanaged-note',
    needsSymlinks: true,
    fixture: (fx) => {
      fx.mkdir('.codex')
      fx.write('.claude/CLAUDE.md', '@../AGENTS.md\n')
      fx.write('AGENTS.md', '# Mine\n\n## Swarmboard coordination\n\nHand-written copy.\n')
      fx.write('.codex/AGENTS.md', '@~/AGENTS.md\n')
    },
  },
  {
    name: 'xdg-config-home-env',
    needsSymlinks: true,
    fixture: (fx) => {
      fx.mkdir('.codex')
      fx.write('.codex/config.toml', CODEX_TOML_NONE)
    },
    setup: { configureMcp: true },
    homeEnvIsFixture: true,
  },
  {
    name: 'no-links-custom-mcp-bin',
    needsSymlinks: false,
    fixture: (fx) => fullFixture(fx, CODEX_TOML_NONE),
    setup: { linkBins: false, installSkills: false, configureShell: false, configureInstructions: false, configureMcp: true, mcpBin: '/custom/bin/swarmboard-mcp' },
  },
  {
    name: 'existing-bins-and-skills',
    needsSymlinks: true,
    fixture: (fx) => {
      for (const d of ['.claude', '.codex', '.cursor']) fx.mkdir(d)
      fx.write('.local/bin/swarmboard', '#!/bin/sh\necho old regular file\n')
      fx.symlink('.local/bin/swarmboard-mcp', path.join(fx.root, 'missing-target'))
      fx.symlink('.local/bin/swarmboard-daemon', path.join(fx.pkg, 'dist', 'bin', 'swarmboard-daemon.mjs'))
      fx.write('.agents/skills/swarmboard/SKILL.md', 'old canonical skill\n')
      fx.write('.claude/skills/swarmboard/SKILL.md', 'a real directory where the link goes\n')
      fx.write('.claude/skills/swarmboard.bak.swarmboard/OLD.md', 'a backup that already exists\n')
      fx.symlink('.codex/skills/swarmboard', path.join(fx.root, 'missing-target'))
      fx.symlink('.cursor/skills/swarmboard', path.join(fx.home, '.agents', 'skills', 'swarmboard'))
    },
  },
  { name: 'legacy-slug-mcp-off', needsSymlinks: true, fixture: legacyFixture, setup: { legacySlug: LEGACY } },
  { name: 'legacy-slug-mcp-on', needsSymlinks: true, fixture: legacyFixture, setup: { legacySlug: LEGACY, configureMcp: true } },
]

const ENV_KEYS = ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'APPDATA', 'LOCALAPPDATA', 'PATH'] as const

function withEnv<T>(patch: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>, run: () => T): T {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) process.env[k] = v
    return run()
  } finally {
    for (const k of ENV_KEYS) {
      const v = saved[k]
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

function execTrace(norm: Norm): string[] {
  const short = (a: string): string => {
    const n = norm.text(a)
    return n.length > 60 ? `<${n.length} chars sha256:${sha256(n).slice(0, 12)}>` : n
  }
  return hooks.execCalls.map(
    (c) =>
      `${norm.text(c.file)} ${c.args.map(short).join(' ')}${c.env ? ` env{HOME=${norm.text(c.env['HOME'] ?? '')} SWARMBOARD_DB=${norm.text(c.env['SWARMBOARD_DB'] ?? '')}}` : ''}`,
  )
}

/** One line per scalar/object key and one line per array item: readable diffs without 200-line pretty-printed reports. */
function compactJson(v: unknown, indent = '  '): string[] {
  if (v === null || typeof v !== 'object') return [`${indent}${JSON.stringify(v)}`]
  const lines: string[] = []
  const entries: Array<[string, unknown]> = Array.isArray(v) ? [] : Object.entries(v as Record<string, unknown>)
  for (const [k, x] of entries) {
    if (Array.isArray(x)) {
      lines.push(`${indent}${k}: [${x.length}]`, ...x.map((i) => `${indent}  ${JSON.stringify(i)}`))
    } else if (x !== null && typeof x === 'object' && Object.values(x).some((y) => y !== null && typeof y === 'object')) {
      lines.push(`${indent}${k}:`, ...compactJson(x, `${indent}  `))
    } else lines.push(`${indent}${k}: ${JSON.stringify(x)}`)
  }
  return lines
}

/** `mode`: 'full' prints the whole manifest (and file texts); 'diff' prints only what changed since the previous stage. */
function stageText(title: string, report: unknown, summary: string, norm: Norm, tree: Tree, prev: Tree | null, withContents: boolean): string {
  const out = [`## ${title}`, 'report:', ...compactJson(norm.value(report)), 'summary:']
  for (const l of norm.text(summary).split('\n')) if (l !== '') out.push(`  | ${l}`)
  const trace = execTrace(norm)
  out.push(`exec calls: ${trace.length}`, ...trace.map((t) => `  - ${t}`))
  if (prev === null) {
    out.push('tree:', ...tree.lines.map((l) => `  ${l}`))
    if (withContents) out.push('files:', ...[...tree.contents.values()].flatMap((c) => c.trimEnd().split('\n').map((l) => `  ${l}`)))
  } else {
    const before = new Set(prev.lines)
    const after = new Set(tree.lines)
    const removed = prev.lines.filter((l) => !after.has(l))
    const added = tree.lines.filter((l) => !before.has(l))
    out.push(`tree changes since previous stage: -${removed.length} +${added.length}`, ...removed.map((l) => `  - ${l}`), ...added.map((l) => `  + ${l}`))
    if (withContents) {
      const changed = added.map((l) => l.split('  ')[0]!).filter((rel) => tree.contents.has(rel))
      out.push('changed file texts:', ...changed.flatMap((rel) => tree.contents.get(rel)!.trimEnd().split('\n').map((l) => `  ${l}`)))
    }
  }
  out.push('')
  return out.join('\n')
}

/** One scenario, one injected platform: dry-run, setup, repeat, uninstall dry-run, uninstall, uninstall --purge-data. */
function runScenario(sc: Scenario, platform: NodeJS.Platform): string {
  const fx = makeFx(`sb-golden-${sc.name}-`)
  sc.fixture(fx)
  const norm = normFor(fx)
  const binDir = path.join(fx.home, '.local', 'bin')
  const env = {
    HOME: sc.homeEnvIsFixture ? fx.home : path.join(fx.root, 'decoy-home'),
    ...(sc.homeEnvIsFixture ? { XDG_CONFIG_HOME: fx.xdg } : {}),
    PATH: sc.binOnPath ? `${binDir}${path.delimiter}${path.join(fx.root, 'nowhere')}` : path.join(fx.root, 'nowhere'),
  }
  hooks.nodeExecOk = sc.stopOk === true
  const common = { home: fx.home, packageRoot: fx.pkg, skipInit: true, platform, ...sc.setup }
  const sections: string[] = [`# scenario ${sc.name}`, '']

  return withEnv(env, () => {
    const initial = treeOf(fx.root, norm)
    let prev = initial
    const stage = (title: string, run: () => { report: unknown; summary: string }, opts: { contents?: boolean; dryRun?: boolean; repeat?: boolean } = {}): void => {
      hooks.execCalls.length = 0
      const { report, summary } = run()
      const tree = treeOf(fx.root, norm)
      if (opts.dryRun) expect(tree.lines, `${sc.name}/${platform}/${title}: dry-run must not touch the tree`).toEqual(prev.lines)
      if (opts.repeat) expect(tree.lines, `${sc.name}/${platform}/${title}: a repeated run must not change the tree`).toEqual(prev.lines)
      sections.push(stageText(title, report, summary, norm, tree, title === 'setup' ? null : prev, opts.contents === true))
      prev = tree
    }
    const setup = (extra: Partial<Parameters<typeof runSetup>[0]>) => () => {
      const r = runSetup({ ...common, ...extra })
      return { report: r, summary: formatSetupReport(r) }
    }
    const uninstall = (extra: Partial<Parameters<typeof runUninstall>[0]>) => () => {
      const r = runUninstall({ home: fx.home, packageRoot: fx.pkg, platform, ...extra })
      return { report: r, summary: formatUninstallReport(r) }
    }
    hooks.execCalls.length = 0
    sections.push(stageText('initial fixture', {}, '', norm, initial, null, true))
    stage('setup --dry-run', setup({ dryRun: true }), { dryRun: true })
    stage('setup', setup({}), { contents: true })
    stage('setup (second run, idempotent)', setup({}), { repeat: true })
    stage('uninstall --dry-run', uninstall({ dryRun: true }), { dryRun: true })
    stage('uninstall', uninstall({}), { contents: true })
    stage('uninstall --purge-data', uninstall({ purgeData: true }), { contents: true })
    return sections.join('\n')
  })
}

describe('1. setup / uninstall on fixture HOMEs (platform injected: darwin and linux)', () => {
  for (const sc of SCENARIOS) {
    it.skipIf(sc.needsSymlinks && !CAN_SYMLINK)(`${sc.name}: reports, summaries and byte manifest are the golden, identically for darwin and linux`, () => {
      const darwin = runScenario(sc, 'darwin')
      const linux = runScenario(sc, 'linux')
      expect(linux, 'darwin and linux must behave identically today').toBe(darwin)
      expectGolden(`setup-${sc.name}.txt`, darwin)
    })
  }

  it('the managed instruction block text is the golden', () => {
    expectGolden('instruction-block.txt', `${buildUniversalInstructionBlock()}\n`)
  })

  it.skipIf(IS_WIN)('POSIX modes: config.json is 0600, new instruction files 0644, bins are executable (gated: Windows has no modes)', () => {
    const fx = makeFx('sb-golden-modes-')
    fx.mkdir('.codex')
    withEnv({ HOME: path.join(fx.root, 'decoy'), PATH: '' }, () => {
      runSetup({ home: fx.home, packageRoot: fx.pkg, skipInit: true, platform: 'linux' })
    })
    const mode = (rel: string): number => fs.statSync(path.join(fx.home, ...rel.split('/'))).mode & 0o777
    expect(mode('.config/swarmboard/config.json')).toBe(0o600)
    expect(mode('.codex/AGENTS.md')).toBe(0o644)
    expect(mode('.zshenv')).toBe(0o644)
    expect(fs.statSync(path.join(fx.pkg, 'dist', 'bin', 'swarmboard.mjs')).mode & 0o777).toBe(0o755)
    expect(fs.lstatSync(path.join(fx.home, '.local', 'bin', 'swarmboard')).isSymbolicLink()).toBe(true)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// 2. `swarmboard setup --dry-run` text and `swarmboard hook snippet ... --as claude`
// ---------------------------------------------------------------------------------------------------------------------
interface CapturedRun {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

async function cli(argv: readonly string[], bridge: Partial<CliHostBridge>, env: Record<string, string> = {}, realStdin = false): Promise<CapturedRun> {
  let stdout = ''
  let stderr = ''
  const out = {
    stdout: (t: string) => {
      stdout += t
    },
    stderr: (t: string) => {
      stderr += t
    },
  }
  const io = realStdin
    ? { ...createProcessIo(), ...out, stdoutIsTTY: false }
    : { ...out, readStdin: () => Promise.reject(new Error('stdin is not available in this harness')), stdinIsTTY: false, stdoutIsTTY: false }
  const code = await runCli(argv, env, bridge as CliHostBridge, { cwd: os.tmpdir(), io })
  return { code, stdout, stderr }
}

describe('2. CLI text: setup --dry-run, uninstall --dry-run, hook snippet', () => {
  it.skipIf(!CAN_SYMLINK)('`swarmboard setup --dry-run` / `uninstall --dry-run` text and JSON (default bridge shape, platform injected)', async () => {
    const outputs: string[] = []
    for (const platform of ['darwin', 'linux'] as const) {
      const fx = makeFx('sb-golden-cli-setup-')
      fullFixture(fx, CODEX_TOML_NONE)
      const norm = normFor(fx)
      // Same wiring as the default host bridge (`src/host/bin/swarmboard.ts` setup/uninstall), with the platform and the
      // package root injected: the real bridge reads process.platform and the real package root.
      const bridge: Partial<CliHostBridge> = {
        async setup(_ctx, req) {
          const report = runSetup({ ...req, packageRoot: fx.pkg, platform })
          return { ...report, summaryText: formatSetupReport(report) } as unknown as CliSetupReport
        },
        async uninstall(_ctx, req) {
          const report = runUninstall({ ...req, packageRoot: fx.pkg, platform })
          return { ...report, summaryText: formatUninstallReport(report) }
        },
      }
      const homeArgs = ['--home', fx.home, '--bin-dir', path.join(fx.home, '.local', 'bin')]
      const runs: Array<[string, readonly string[]]> = [
        ['setup --dry-run', ['setup', '--dry-run', '--skip-init', ...homeArgs]],
        ['setup --dry-run --mcp', ['setup', '--dry-run', '--skip-init', '--mcp', ...homeArgs]],
        ['setup --dry-run --no-link-bin --no-shell --no-skills --no-instructions', ['setup', '--dry-run', '--skip-init', '--no-link-bin', '--no-shell', '--no-skills', '--no-instructions', ...homeArgs]],
        ['setup --dry-run --json', ['setup', '--dry-run', '--skip-init', '--json', ...homeArgs]],
        ['uninstall --dry-run', ['uninstall', '--dry-run', ...homeArgs]],
        ['uninstall --dry-run --purge-data --json', ['uninstall', '--dry-run', '--purge-data', '--json', ...homeArgs]],
      ]
      const lines: string[] = []
      for (const [label, argv] of runs) {
        const r = await withEnvAsync({ HOME: path.join(fx.root, 'decoy'), PATH: path.join(fx.root, 'nowhere') }, () => cli(argv, bridge))
        lines.push(`## swarmboard ${label}`, `exit: ${r.code}`, 'stdout:', ...norm.text(r.stdout).split('\n').map((l) => `  | ${l}`), 'stderr:', ...norm.text(r.stderr).split('\n').map((l) => `  | ${l}`), '')
      }
      outputs.push(lines.join('\n'))
    }
    expect(outputs[1], 'darwin and linux must print the same text today').toBe(outputs[0])
    expectGolden('cli-setup-dry-run.txt', outputs[0]!)
  })

  it('`swarmboard hook snippet <harness> --as claude` text is the golden for every harness and flag shape', async () => {
    const lines: string[] = []
    const runs: Array<readonly string[]> = []
    for (const h of ['claude', 'codex', 'andrewcode', 'octopus', 'copilot']) runs.push(['hook', 'snippet', h, '--as', 'claude'])
    runs.push(
      ['hook', 'snippet', 'claude', '--as', 'claude', '--async'],
      ['hook', 'snippet', 'claude', '--as', 'claude', '--session-scoped'],
      ['hook', 'snippet', 'claude', '--as', 'claude', '--channel', 'repos/example/dev', '--timeout', '30s'],
      ['hook', 'snippet', 'codex', '--as', 'claude', '--ready-channel', 'swarms/run1/work'],
      ['hook', 'snippet', 'octopus', '--as', 'claude', '--json'],
      ['hook', 'snippet', 'copilot'],
      ['hook', 'snippet', 'nope', '--as', 'claude'],
    )
    for (const argv of runs) {
      const r = await cli(argv, {})
      lines.push(`## swarmboard ${argv.join(' ')}`, `exit: ${r.code}`, 'stdout:', ...r.stdout.split('\n').map((l) => `  | ${l}`), 'stderr:', ...r.stderr.split('\n').map((l) => `  | ${l}`), '')
    }
    expectGolden('hook-snippets.txt', lines.join('\n'))
  })
})

async function withEnvAsync<T>(patch: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>, run: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  try {
    for (const k of ENV_KEYS) delete process.env[k]
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) process.env[k] = v
    return await run()
  } finally {
    for (const k of ENV_KEYS) {
      const v = saved[k]
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 3. boardKey / daemon path / claim-cache key derivation
// ---------------------------------------------------------------------------------------------------------------------
describe('3. key and path derivation: exact strings', () => {
  it('boardKey, daemon run dir/socket paths, claim-cache file names and hook state dirs', () => {
    const out: string[] = []
    const p = (label: string, v: unknown): void => {
      out.push(`${label}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    }
    const slash = (s: string): string => s.replaceAll('\\', '/')

    out.push('# boardKeyFor = sha256(realpath \\0 dev:ino \\0 uid).slice(0, 20)')
    const keyCases: Array<[string, string, number, number, number | null]> = [
      ['mac', '/Users/alice/.local/state/swarmboard/global/board.db', 16777230, 48210511, 501],
      ['linux', '/home/alice/.local/state/swarmboard/global/board.db', 2049, 1310725, 1000],
      ['root uid 0', '/root/.local/state/swarmboard/global/board.db', 66306, 12, 0],
      ['no uid (null)', '/srv/swarm/board.db', 1, 2, null],
      ['non-ascii path', '/Users/zo\u00eb/Bo\u00e4rd/b\u00f6ard.db', 16777230, 7, 501],
    ]
    for (const [label, realpath, dev, ino, uid] of keyCases) {
      p(`boardKey ${label}`, boardKeyFor('/ignored/board.db', { realpath, stat: { dev, ino }, uid }).boardKey)
    }

    out.push('', '# daemonPaths (realpath/stat/uid injected; no filesystem access except existsSync of XDG_RUNTIME_DIR)')
    const db = '/Users/alice/.local/state/swarmboard/global/board.db'
    const base = { realpath: db, stat: { dev: 16777230, ino: 48210511 } }
    const pathCases: Array<[string, Parameters<typeof daemonPaths>[1]]> = [
      ['darwin', { ...base, platform: 'darwin', home: '/Users/alice', env: {}, uid: 501 }],
      ['linux, XDG_RUNTIME_DIR=/ (exists on every host)', { ...base, platform: 'linux', home: '/home/alice', env: { XDG_RUNTIME_DIR: '/' }, uid: 1000 }],
      ['linux, XDG_RUNTIME_DIR missing dir', { ...base, platform: 'linux', home: '/home/alice', env: { XDG_RUNTIME_DIR: '/nonexistent-xdg-runtime-dir-for-golden' }, uid: 1000 }],
      ['linux, XDG_RUNTIME_DIR relative', { ...base, platform: 'linux', home: '/home/alice', env: { XDG_RUNTIME_DIR: 'run/user/1000' }, uid: 1000 }],
      ['linux, no XDG', { ...base, platform: 'linux', home: '/home/alice', env: {}, uid: 1000 }],
      ['darwin, runDirOverride', { ...base, platform: 'darwin', home: '/Users/alice', env: {}, uid: 501, runDirOverride: '/var/run/sb-golden' }],
      ['darwin, long home (socket > 100 bytes falls back to /tmp)', { ...base, platform: 'darwin', home: `/Users/${'a'.repeat(90)}`, env: {}, uid: 987654321 }],
      ['linux, uid null', { ...base, platform: 'linux', home: '/home/alice', env: {}, uid: null }],
    ]
    for (const [label, opts] of pathCases) p(`daemonPaths ${label}`, daemonPaths(db, opts))

    out.push('', '# mcp ClaimCache: defaultClaimsDir and persisted file name (sha256(boardKey \\0 actorKey).slice(0, 32).json)')
    p('defaultClaimsDir darwin', defaultClaimsDir({ HOME: '/Users/alice' }, 'darwin'))
    p('defaultClaimsDir linux', defaultClaimsDir({ HOME: '/home/alice' }, 'linux'))
    p('defaultClaimsDir linux XDG_CONFIG_HOME', defaultClaimsDir({ HOME: '/home/alice', XDG_CONFIG_HOME: '/var/cfg/alice' }, 'linux'))
    p('defaultClaimsDir linux XDG relative ignored', defaultClaimsDir({ HOME: '/home/alice', XDG_CONFIG_HOME: 'rel/cfg' }, 'linux'))
    p('defaultClaimsDir home arg beats env', defaultClaimsDir({ HOME: '/ignored' }, 'darwin', '/Users/bob'))
    const cacheCases: Array<[string, string, string]> = [
      ['file board', 'file:///Users/alice/.local/state/swarmboard/global/board.db', 'andrew+claude'],
      ['url board', 'https://board.example.com:4180', 'andrew+codex'],
      ['non-ascii actor', 'file:///srv/swarm/board.db', 'andrew+zo\u00eb'],
      ['memory board (disk disabled)', 'memory://bd_1', 'andrew+claude'],
      ['blank actor (disk disabled)', 'https://board.example.com:4180', '  '],
    ]
    for (const [label, boardKey, actorKey] of cacheCases) {
      const c = new ClaimCache({ boardKey, actorKey, env: { HOME: '/home/alice' }, platform: 'linux', uid: 1000 })
      p(`ClaimCache.filePath ${label}`, c.filePath === null ? null : slash(c.filePath))
    }
    const fixed = new ClaimCache({ boardKey: 'https://board.example.com:4180', actorKey: 'andrew+claude', claimsDir: '/fixed/claims', platform: 'darwin', uid: 501 })
    p('ClaimCache.filePath claimsDir override', slash(fixed.filePath ?? 'null'))
    const noDisk = new ClaimCache({ boardKey: 'https://x', actorKey: 'a', claimsDir: null, platform: 'darwin' })
    p('ClaimCache.filePath claimsDir null', noDisk.filePath)

    out.push('', '# claim board keys (CLI claims.ts claimBoardKey, mcp deriveBoardKey) for non-file targets')
    const fake = (resolution: unknown, boardId: string | null): never => ({ resolution, caps: { boardId } }) as never
    p('claimBoardKey url', claimBoardKey(fake({ target: { kind: 'url', url: 'https://board.example.com:4180' } }, 'bd_9')))
    p('claimBoardKey boardId only', claimBoardKey(fake(undefined, 'bd_9')))
    p('claimBoardKey nothing', claimBoardKey(fake(undefined, null)))
    p('deriveBoardKey url', deriveBoardKey(fake({ target: { kind: 'url', url: 'https://board.example.com:4180' } }, 'bd_9')))
    p('deriveBoardKey boardId only', deriveBoardKey(fake(undefined, 'bd_9')))
    p('deriveBoardKey nothing', deriveBoardKey(fake(undefined, null)))

    out.push('', '# hook state dir')
    p('resolveHookStateDir HOME', slash(resolveHookStateDir({ HOME: '/home/alice' })))
    p('resolveHookStateDir XDG_CACHE_HOME', slash(resolveHookStateDir({ HOME: '/home/alice', XDG_CACHE_HOME: '/var/cache/alice' })))
    p('resolveHookStateDir XDG_CACHE_HOME relative ignored', slash(resolveHookStateDir({ HOME: '/home/alice', XDG_CACHE_HOME: 'rel/cache' })))
    out.push('')
    expectGolden('key-derivation.txt', out.join('\n'))
  })

  it.skipIf(IS_WIN)('file-board keys: file://<realpath> (gated: path.resolve and pathToFileURL read the host path rules)', () => {
    const file = (db: string): never => ({ resolution: { target: { kind: 'file', db } }, caps: { boardId: 'bd_9' } }) as never
    expect(claimBoardKey(file('/srv/swarm/board.db'))).toBe('file:///srv/swarm/board.db')
    expect(deriveBoardKey(file('/srv/swarm/board.db'))).toBe('file:///srv/swarm/board.db')
    expect(deriveBoardKey(file('/srv/swarm/with space/b\u00f6ard.db'))).toBe('file:///srv/swarm/with%20space/b%C3%B6ard.db')
  })

  it('cli claims.ts persists claims under <dir>/swarmboard/claims/<sha256(boardKey \\0 actor).slice(0,32)>.json', () => {
    const fx = makeFx('sb-golden-claims-')
    const norm = normFor(fx)
    // process.platform picks APPDATA (win32) or XDG_CONFIG_HOME (POSIX); the file name does not depend on either.
    const env = { XDG_CONFIG_HOME: fx.xdg, APPDATA: fx.xdg, HOME: fx.home }
    const keys: Array<[string, string]> = [
      ['https://board.example.com:4180', 'andrew+claude'],
      ['board://bd_9', 'andrew+codex'],
    ]
    const out: string[] = []
    for (const [boardKey, actor] of keys) {
      const expected = `${createHash('sha256').update(`${boardKey}\0${actor}`, 'utf8').digest('hex').slice(0, 32)}.json`
      saveCachedClaim(boardKey, actor, '#12', { epoch: 3, token: 'tok_golden', until: '2030-01-01T00:00:00.000Z', thread: 'thr_12' }, env)
      const found = walk(fx.xdg).filter((r) => r.endsWith(expected))
      expect(found, `claim file ${expected}`).toHaveLength(1)
      const rel = found[0]!
      out.push(`${boardKey}  ${actor}`, `  file: ${rel.split('/').slice(1).join('/')}`, `  content: ${norm.text(fs.readFileSync(path.join(fx.xdg, ...rel.split('/')), 'utf8')).replace(/\n\s*/g, ' ')}`)
    }
    out.push('')
    expectGolden('claims-persisted.txt', out.join('\n'))
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// 4. CLI text input: stdin and --file (UTF-8, BOM, CRLF, UTF-16LE)
// ---------------------------------------------------------------------------------------------------------------------
const BOM = Buffer.from([0xef, 0xbb, 0xbf])
const INPUTS: Array<[string, Buffer]> = [
  ['plain utf-8', Buffer.from('h\u00e9llo \u2713 \u65e5\u672c\nsecond line\n', 'utf8')],
  ['utf-8 with BOM', Buffer.concat([BOM, Buffer.from('bom text\n', 'utf8')])],
  ['crlf text', Buffer.from('line one\r\nline two\r\n', 'utf8')],
  ['utf-16le with BOM', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hi \u00e9\n', 'utf16le')])],
  ['bom only', BOM],
]
const JSON_INPUTS: Array<[string, Buffer]> = [
  ['json utf-8', Buffer.from('[{"text":"task one"}]\n', 'utf8')],
  ['json utf-8 with BOM', Buffer.concat([BOM, Buffer.from('[{"text":"task one"}]\n', 'utf8')])],
  ['json utf-16le with BOM', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('[{"text":"task one"}]\n', 'utf16le')])],
]

/** Harness shared (as source text) by the in-process and child-process runs: a fake board client that records inputs. */
const FAKE_CLIENT_SOURCE = `
const calls = []
const msg = (channel, text) => ({ id: 1, channel, text, by: { actor: 'a' }, labels: {}, createdAt: 'T', deleted: false })
const client = {
  async post(channel, body) { calls.push({ kind: 'post', channel, text: body.text }); return msg(channel, body.text) },
  tasks: { async createMany(channel, list) { calls.push({ kind: 'createMany', channel, list }); return [] } },
  async close() {},
}
const bridge = { connect: async () => client }
`

function recordCalls(calls: unknown[]): string[] {
  return calls.map((c) => {
    const call = c as { kind: string; channel: string; text?: string; list?: unknown }
    if (call.kind === 'post') {
      const text = call.text ?? ''
      return `post ${call.channel} text=${ascii(text)} utf8hex=${Buffer.from(text, 'utf8').toString('hex')}`
    }
    return `createMany ${call.channel} list=${JSON.stringify(call.list)}`
  })
}

/** Runs the CLI against a fake board client; with `stdin`, the real `createProcessIo().readStdin` reads those bytes. */
async function runInProcess(argv: readonly string[], stdin?: { bytes: Buffer; chunk: number }): Promise<{ run: CapturedRun; calls: unknown[] }> {
  const calls: unknown[] = []
  const msg = (channel: string, text: string) => ({ id: 1, channel, text, by: { actor: 'a' }, labels: {}, createdAt: 'T', deleted: false })
  const client = {
    async post(channel: string, body: { text: string }) {
      calls.push({ kind: 'post', channel, text: body.text })
      return msg(channel, body.text)
    },
    tasks: {
      async createMany(channel: string, list: unknown) {
        calls.push({ kind: 'createMany', channel, list })
        return []
      },
    },
    async close() {},
  }
  const original = Object.getOwnPropertyDescriptor(process, 'stdin')
  if (stdin) {
    const chunks: Buffer[] = []
    for (let i = 0; i < stdin.bytes.length; i += stdin.chunk) chunks.push(stdin.bytes.subarray(i, i + stdin.chunk))
    Object.defineProperty(process, 'stdin', { configurable: true, get: () => Readable.from(chunks) })
  }
  try {
    const run = await cli(argv, { connect: async () => client as never }, {}, stdin !== undefined)
    return { run, calls }
  } finally {
    if (stdin && original) Object.defineProperty(process, 'stdin', original)
  }
}

/**
 * Some code under test reads `process.platform` directly (stdin decoding, claim/hook/endpoint renames). Pin a POSIX value for
 * the duration of a describe block so these goldens mean 'behavior on macOS/Linux' on every host, including a Windows dev box
 * (where the real value is win32 and the Windows-only hardening is allowed to differ).
 */
function pinPosixPlatform(): void {
  const real = Object.getOwnPropertyDescriptor(process, 'platform')!
  beforeAll(() => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
  })
  afterAll(() => {
    Object.defineProperty(process, 'platform', real)
  })
}

describe('4. CLI text input (POSIX semantics): stdin and --file', () => {
  pinPosixPlatform()
  it('--file bytes are decoded as UTF-8 and kept as-is: BOM stays, CRLF stays, UTF-16LE is garbage, never an error', async () => {
    const dir = mkTmp('sb-golden-input-')
    const out: string[] = []
    for (const [label, bytes] of [...INPUTS, ...JSON_INPUTS]) {
      const file = path.join(dir, 'in.txt')
      fs.writeFileSync(file, bytes)
      const argvs: Array<[string, string[]]> = label.startsWith('json')
        ? [['tasks create --file', ['tasks', 'create', 'dev', '--file', file, '--json']]]
        : [['post --file', ['post', 'dev', '--file', file, '--json']]]
      for (const [via, argv] of argvs) {
        const { run, calls } = await runInProcess(argv)
        out.push(`## ${label} via ${via}`, `exit: ${run.code}`, ...recordCalls(calls).map((c) => `call: ${c}`), `stderr: ${ascii(run.stderr)}`, '')
      }
    }
    const missing = await runInProcess(['post', 'dev', '--file', path.join(dir, 'does-not-exist.txt'), '--json'])
    out.push('## missing file via post --file', `exit: ${missing.run.code}`, `stderr: ${ascii(normFor({ root: dir, home: dir, pkg: dir, xdg: dir } as Fx).text(missing.run.stderr))}`, '')
    const both = await runInProcess(['post', 'dev', 'inline text', '--file', path.join(dir, 'in.txt'), '--json'])
    out.push('## inline text together with --file', `exit: ${both.run.code}`, `stderr: ${ascii(both.run.stderr)}`, '')
    expectGolden('cli-file-input.txt', out.join('\n'))
  })

  it('stdin through the real createProcessIo().readStdin (odd-sized chunks) is decoded as UTF-8 and kept as-is', async () => {
    const out: string[] = []
    const record = async (label: string, argv: string[], bytes: Buffer): Promise<string[]> => {
      const { run, calls } = await runInProcess(argv, { bytes, chunk: 5 })
      const lines = [`## ${label}`, `exit: ${run.code}`, ...recordCalls(calls).map((c) => `call: ${c}`), `stderr: ${ascii(run.stderr)}`, '']
      out.push(...lines)
      return lines
    }
    for (const [label, bytes] of INPUTS) await record(`${label} via post dev -`, ['post', 'dev', '-', '--json'], bytes)
    await record(`${INPUTS[1]![0]} via post dev --file -`, ['post', 'dev', '--file', '-', '--json'], INPUTS[1]![1])
    for (const [label, bytes] of JSON_INPUTS) await record(`${label} via tasks create --file -`, ['tasks', 'create', 'dev', '--file', '-', '--json'], bytes)
    // Multi-chunk stream with multibyte characters cut at chunk borders: the whole stream is decoded once.
    const big = '\u65e5\u672c\u8a9e'.repeat(60_000)
    const r = await runInProcess(['post', 'dev', '-', '--json'], { bytes: Buffer.from(big, 'utf8'), chunk: 65_535 })
    const text = (r.calls[0] as { text: string }).text
    out.push('## 540000-byte multibyte stream via post dev -', `exit: ${r.run.code}`, `length=${text.length} intact=${text === big} sha256=${sha256(text)}`, '')
    expectGolden('cli-stdin-input.txt', out.join('\n'))
  })

  it('a real piped stdin gives the same bytes as the in-process stream (one child process)', async () => {
    const indexUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'cli', 'index.ts')).href
    const script = `
import { runCli, createProcessIo } from ${JSON.stringify(indexUrl)}
${FAKE_CLIENT_SOURCE}
let out = '', err = ''
const base = createProcessIo(undefined, 'linux')
const io = { stdout: (t) => { out += t }, stderr: (t) => { err += t }, readStdin: base.readStdin, stdinIsTTY: base.stdinIsTTY, stdoutIsTTY: false }
const code = await runCli(['post', 'dev', '-', '--json'], {}, bridge, { io, cwd: process.cwd() })
process.stdout.write(JSON.stringify({ code, err, calls, stdinIsTTY: base.stdinIsTTY }))
`
    const bytes = INPUTS[1]![1]
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { input: bytes, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`child failed (${r.status}): ${r.stderr}`)
    const piped = JSON.parse(r.stdout) as { code: number; err: string; calls: unknown[]; stdinIsTTY: boolean }
    const local = await runInProcess(['post', 'dev', '-', '--json'], { bytes, chunk: 5 })
    expect(piped.stdinIsTTY).toBe(false)
    expect(piped.code).toBe(local.run.code)
    expect(recordCalls(piped.calls)).toEqual(recordCalls(local.calls))
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// 5. atomic write / rename on POSIX: attempts, error propagation, leftovers
// ---------------------------------------------------------------------------------------------------------------------
function injected(code: string): Error {
  return Object.assign(new Error(`injected ${code}`), { code, syscall: 'rename' })
}

function failWith(code: string): Error {
  const err = injected(code)
  hooks.failRename = () => err
  return err
}

function leftovers(dir: string, norm: Norm): string[] {
  if (!fs.existsSync(dir)) return []
  return walk(dir)
    .filter((r) => /\.tmp/.test(r))
    .map((r) => norm.text(r))
}

interface AtomicSubject {
  readonly name: string
  /** Runs the write once; returns what it threw (or null) and where the destination and tmp files live. */
  run(fx: Fx): { thrown: unknown; dest: string; scan: string }
}

const SUBJECTS: AtomicSubject[] = [
  {
    name: 'setup.ts atomicWrite (config.json via runSetup)',
    run(fx) {
      let thrown: unknown = null
      withEnv({ HOME: path.join(fx.root, 'decoy') }, () => {
        try {
          runSetup({ home: fx.home, packageRoot: fx.pkg, platform: 'linux', skipInit: true, linkBins: false, configureShell: false, installSkills: false, configureInstructions: false })
        } catch (err) {
          thrown = err
        }
      })
      return { thrown, dest: path.join(fx.home, '.config', 'swarmboard', 'config.json'), scan: fx.home }
    },
  },
  {
    name: 'cli/claims.ts saveCachedClaim',
    run(fx) {
      const boardKey = 'https://board.example.com:4180'
      const actor = 'andrew+claude'
      const file = path.join(fx.xdg, 'swarmboard', 'claims', `${createHash('sha256').update(`${boardKey}\0${actor}`, 'utf8').digest('hex').slice(0, 32)}.json`)
      let thrown: unknown = null
      try {
        saveCachedClaim(boardKey, actor, '#12', { epoch: 1, token: 't', until: '2030-01-01T00:00:00.000Z' }, { XDG_CONFIG_HOME: fx.xdg, APPDATA: fx.xdg, HOME: fx.home })
      } catch (err) {
        thrown = err
      }
      return { thrown, dest: file, scan: fx.xdg }
    },
  },
  {
    name: 'client/hooks.ts writeHookSessionState',
    run(fx) {
      const stateDir = path.join(fx.home, 'hooks-state')
      let thrown: unknown = null
      try {
        writeHookSessionState(stateDir, ['board_1', 'andrew+claude', '*', 'all', 'sess1'], { fingerprint: 'fp', cursor: 'c', updatedAt: '2030-01-01T00:00:00.000Z' })
      } catch (err) {
        thrown = err
      }
      const created = fs.existsSync(stateDir) ? walk(stateDir).find((r) => r.startsWith('brief-') && !/\.tmp/.test(r)) : undefined
      return { thrown, dest: path.join(stateDir, created ?? 'brief-<hash>.json'), scan: stateDir }
    },
  },
  {
    name: 'client/hooks.ts claimRewakeWaiter',
    run(fx) {
      const stateDir = path.join(fx.home, 'hooks-state')
      let thrown: unknown = null
      try {
        const claim = claimRewakeWaiter(stateDir, ['board_1', 'andrew+claude', '*', 'all', 'sess1'])
        expect(claim.superseded()).toBe(false)
      } catch (err) {
        thrown = err
      }
      const created = fs.existsSync(stateDir) ? walk(stateDir).find((r) => r.startsWith('waiter-') && !/\.tmp/.test(r)) : undefined
      return { thrown, dest: path.join(stateDir, created ?? 'waiter-<hash>.token'), scan: stateDir }
    },
  },
  {
    name: 'host/daemon/election.ts writeEndpointAtomic',
    run(fx) {
      const runDir = path.join(fx.home, 'run')
      fs.mkdirSync(runDir, { recursive: true })
      const paths = daemonPaths('/ignored/board.db', { platform: 'linux', home: '/home/alice', env: {}, uid: 1000, runDirOverride: runDir, realpath: '/srv/board.db', stat: { dev: 1, ino: 2 } })
      const record: EndpointRecord = {
        protocol: [1, 0],
        build: 'golden',
        pid: 4242,
        nonce: 'n',
        socket: paths.socketPath,
        boardId: 'bd_1',
        instanceId: null,
        schema: 5,
        db: { realpath: '/srv/board.db', dev: 1, ino: 2 },
        tcp: null,
        startedAt: '2030-01-01T00:00:00.000Z',
        idleExitS: 600,
      }
      let thrown: unknown = null
      try {
        writeEndpointAtomic(paths, record)
      } catch (err) {
        thrown = err
      }
      return { thrown, dest: paths.endpointFile, scan: runDir }
    },
  },
]

describe('5. atomic write / rename (POSIX behavior, recorded as it is today)', () => {
  pinPosixPlatform()
  it('success path and injected rename failures: one attempt, the same error out (or swallowed), tmp leftovers', () => {
    const out: string[] = []
    for (const subject of SUBJECTS.filter((s) => !(IS_WIN && POSIX_HOST_ONLY_SUBJECTS.some((p) => s.name.startsWith(p))))) {
      for (const code of [null, 'EXDEV', 'ENOSPC'] as const) {
        const fx = makeFx('sb-golden-atomic-')
        const norm = normFor(fx)
        hooks.renameCalls.length = 0
        hooks.failRename = null
        const err = code === null ? null : failWith(code)
        let result: ReturnType<AtomicSubject['run']>
        try {
          result = subject.run(fx)
        } finally {
          hooks.failRename = null
        }
        const label = code === null ? 'rename succeeds' : `rename fails with ${code}`
        const renames = hooks.renameCalls.filter((c) => c.to === result.dest || /\.tmp/.test(c.from))
        out.push(
          `## ${subject.name}: ${label}`,
          `threw: ${result.thrown === null ? 'nothing' : result.thrown === err ? 'the injected error object itself' : `a different error: ${String(result.thrown)}`}`,
          `rename attempts (all): ${hooks.renameCalls.length}`,
          `rename attempts onto the destination: ${renames.length}`,
          `destination exists: ${fs.existsSync(result.dest)}`,
          `tmp leftovers: ${JSON.stringify(leftovers(result.scan, norm))}`,
          '',
        )
        if (code === null) expect(result.thrown).toBeNull()
        else expect(renames.length, `${subject.name}/${code}: attempted exactly once`).toBe(1)
      }
    }
    expectGolden('atomic-write.txt', out.join('\n'), IS_WIN ? POSIX_HOST_ONLY_SUBJECTS : [])
  })

  it('a destination that is an existing directory: rename fails once, error shape is the same on every OS', () => {
    // The errno differs by OS (EISDIR on POSIX, EPERM on Windows), so only the shape is asserted here.
    const fx = makeFx('sb-golden-atomic-dir-')
    const norm = normFor(fx)
    const runDir = path.join(fx.home, 'run')
    fs.mkdirSync(path.join(runDir, 'endpoint.json'), { recursive: true })
    const paths = daemonPaths('/ignored/board.db', { platform: 'linux', home: '/home/alice', env: {}, uid: 1000, runDirOverride: runDir, realpath: '/srv/board.db', stat: { dev: 1, ino: 2 } })
    hooks.renameCalls.length = 0
    expect(() =>
      writeEndpointAtomic(paths, { protocol: [1, 0], build: 'g', pid: 1, nonce: 'n', socket: 's', boardId: null, instanceId: null, schema: 5, db: { realpath: '/srv/board.db', dev: 1, ino: 2 }, tcp: null, startedAt: 'x', idleExitS: 1 }),
    ).toThrow()
    expect(hooks.renameCalls).toHaveLength(1)
    expect(leftovers(runDir, norm), 'writeEndpointAtomic leaves its tmp file behind on failure (today)').toHaveLength(1)
    expect(fs.statSync(path.join(runDir, 'endpoint.json')).isDirectory()).toBe(true)
  })

  it.skipIf(IS_WIN)('EPERM / EBUSY / EACCES are not retried on POSIX either: one attempt, same error (gated: win32 may retry these later)', () => {
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      for (const subject of [SUBJECTS[0]!, SUBJECTS[4]!]) {
        const fx = makeFx('sb-golden-atomic-retry-')
        hooks.renameCalls.length = 0
        const err = failWith(code)
        let result: ReturnType<AtomicSubject['run']>
        try {
          result = subject.run(fx)
        } finally {
          hooks.failRename = null
        }
        expect(result.thrown, `${subject.name}/${code}`).toBe(err)
        expect(hooks.renameCalls, `${subject.name}/${code}`).toHaveLength(1)
        expect(fs.existsSync(result.dest)).toBe(false)
      }
    }
  })

  it.skipIf(IS_WIN)('mcp ClaimCache persists atomically, and on rename failure warns, keeps the in-memory proof and leaves the tmp file (gated: needs POSIX ownership/mode hygiene)', () => {
    const dir = mkTmp('sb-golden-mcpcache-')
    const claimsDir = path.join(dir, 'claims')
    const logs: string[] = []
    const mk = (): ClaimCache => new ClaimCache({ boardKey: 'https://board.example.com:4180', actorKey: 'andrew+claude', claimsDir, platform: 'linux', log: (l) => logs.push(l) })

    const ok = mk()
    ok.set(12, { epoch: 2, token: 'tok', until: '2999-01-01T00:00:00.000Z' })
    expect(fs.readdirSync(claimsDir)).toEqual([path.basename(ok.filePath!)])
    expect(mk().get(12)?.token).toBe('tok')
    expect(fs.statSync(ok.filePath!).mode & 0o777).toBe(0o600)

    hooks.renameCalls.length = 0
    failWith('EXDEV')
    const failing = new ClaimCache({ boardKey: 'https://board.example.com:4180', actorKey: 'andrew+codex', claimsDir, platform: 'linux', log: (l) => logs.push(l) })
    failing.set(13, { epoch: 1, token: 'tok13' })
    hooks.failRename = null
    expect(hooks.renameCalls).toHaveLength(1)
    expect(failing.get(13)?.token).toBe('tok13')
    expect(logs).toEqual(['[swarmboard-mcp] claim-cache: persist failed (EXDEV)'])
    const names = fs.readdirSync(claimsDir)
    expect(names.filter((n) => /\.tmp-\d+-[0-9a-f]{12}$/.test(n))).toHaveLength(1)
    expect(names).toHaveLength(2)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// 6. shell installers are untouched
// ---------------------------------------------------------------------------------------------------------------------
describe('6. POSIX installers are byte-identical to the base', () => {
  const EXPECTED: Record<string, string> = {
    'install.sh': '11f467f13e28d3c0743b8e826d5cd57d04b10ab7b7cde2fcd0f603e9e6a77ca9',
    'install.command': '1fed85c20090d6192171e5b279a6e8a93028b70c2695b0af9d784dbd9bfa28f1',
    'swarmboard-install-update.command': '6d9fade720ab25134dc814cf016efed1998ac28cbb18a96639c9482b7f10f3f9',
  }
  for (const [file, expected] of Object.entries(EXPECTED)) {
    it(`${file} sha256 equals the committed base value`, () => {
      const bytes = fs.readFileSync(path.join(REPO_ROOT, file))
      expect(bytes.includes(0x0d), `${file} must keep LF endings (see .gitattributes)`).toBe(false)
      expect(sha256(bytes)).toBe(expected)
    })
  }
})

beforeAll(() => {
  if (!CAN_SYMLINK) {
    console.warn('[posix-golden] symlinks are not permitted on this host: scenarios that link bins/skills are SKIPPED (enable Developer Mode or run elevated).')
  }
})
