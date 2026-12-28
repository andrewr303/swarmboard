// Instruction-file placement (marked block goes to the top, imports are de-duplicated, uninstall restores the file)
// and the win32 platform seam of `swarmboard setup` / `uninstall`. All work happens in temp HOME directories.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { buildUniversalInstructionBlock, runSetup, runUninstall } from '../../src/host/setup.ts'
import { WIN_NO_NATIVE_LAUNCHER_ENV, buildWinCmdShim, buildWinShShim } from '../../src/host/win-bins.ts'

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..')
const START = '<!-- swarmboard:universal:start -->'
const END = '<!-- swarmboard:universal:end -->'
const BLOCK = buildUniversalInstructionBlock()

const tmpDirs: string[] = []
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
})

function mkHome(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-instr-')))
  tmpDirs.push(dir)
  return dir
}

/** Instructions only: no bins, shell, skills, MCP or board init. */
function setupInstructions(home: string, extra: Partial<Parameters<typeof runSetup>[0]> = {}) {
  return runSetup({
    home,
    packageRoot: REPO_ROOT,
    skipInit: true,
    linkBins: false,
    configureShell: false,
    installSkills: false,
    configureMcp: false,
    ...extra,
  })
}

function statusOf(report: ReturnType<typeof runSetup>, file: string): string | undefined {
  return report.instructions.find((i) => path.basename(i.path) === file)?.status
}

function uninstall(home: string) {
  return runUninstall({ home, packageRoot: REPO_ROOT })
}

describe('instruction block is placed at the beginning of each file', () => {
  it('keeps installed instructions, the skill and worker card aligned on two-way handoffs', () => {
    const home = mkHome()
    fs.mkdirSync(path.join(home, '.codex'))
    fs.mkdirSync(path.join(home, '.claude'))
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '@../AGENTS.md\n')
    setupInstructions(home, { installSkills: true })

    const installed = (file: string) => fs.readFileSync(path.join(home, file), 'utf8')
    expect(installed('.claude/CLAUDE.md')).toBe('@../AGENTS.md\n')
    expect(fs.existsSync(path.join(home, 'CLAUDE.md'))).toBe(false)
    for (const file of ['AGENTS.md', '.codex/AGENTS.md']) {
      expect(installed(file)).toBe(`${BLOCK}\n`)
    }
    for (const file of ['AGENTS.md', '.agents/skills/swarmboard/SKILL.md', '.agents/skills/swarmboard/JOIN.md']) {
      const text = installed(file)
      expect(text, file).toContain('--channel repos/example/')
      expect(text, file).toContain('[TODO] @peer need=verify')
      expect(text, file).toContain('--handoff')
      expect(text, file).toContain('--json')
      expect(text, file).toMatch(/swarmboard ask --re [^`]+--to [^`]+--kind brainstorm/)
      expect(text, file).toContain('swarmboard respond')
      expect(text, file).toMatch(/swarmboard wait --inbox [^`]*--re [^`]+--by /)
      expect(text, file).toContain('--verdict')
      expect(text, file).toContain('--text ')
      expect(text, file).toContain('swarmboard tasks complete')
    }
  })

  it('creates a new file holding only the block, and uninstall empties it', () => {
    const home = mkHome()
    fs.mkdirSync(path.join(home, '.codex'))
    const r = setupInstructions(home)
    const file = path.join(home, '.codex', 'AGENTS.md')
    expect(r.instructions.find((i) => i.path === file)?.status).toBe('created')
    expect(fs.readFileSync(file, 'utf8')).toBe(`${BLOCK}\n`)
    uninstall(home)
    expect(fs.readFileSync(file, 'utf8')).toBe('')
  })

  it('does not add a managed block next to a copy of the note that was pasted without markers', () => {
    const home = mkHome()
    const original = '# Mine\n\n## Swarmboard coordination\n\nHand-written copy.\n'
    fs.writeFileSync(path.join(home, 'AGENTS.md'), original)
    const report = setupInstructions(home)
    expect(statusOf(report, 'AGENTS.md')).toBe('present-unmanaged')
    expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')).toBe(original)
    expect(report.backups).toEqual([])
    expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8').split('## Swarmboard coordination').length - 1).toBe(1)
  })

  it('win32 uninstall with an isolated --home never targets the real %LOCALAPPDATA% or %APPDATA%', () => {
    const home = mkHome()
    const decoy = mkHome()
    fs.mkdirSync(path.join(decoy, 'swarmboard'), { recursive: true })
    const saved = { LOCALAPPDATA: process.env['LOCALAPPDATA'], APPDATA: process.env['APPDATA'] }
    process.env['LOCALAPPDATA'] = decoy
    process.env['APPDATA'] = decoy
    try {
      const report = runUninstall({ home, packageRoot: REPO_ROOT, platform: 'win32', purgeData: true, dryRun: true })
      const touched = [...report.removed.map((r) => r.target), ...report.preservedData]
      expect(touched.filter((p) => p.startsWith(decoy))).toEqual([])
      expect(fs.existsSync(path.join(decoy, 'swarmboard'))).toBe(true)
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it('keeps exactly one block across repeated installs and updates', () => {
    const home = mkHome()
    fs.writeFileSync(path.join(home, 'AGENTS.md'), '# Rules\n')
    for (let i = 0; i < 3; i++) setupInstructions(home)
    const text = fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')
    expect(text.split(START).length - 1).toBe(1)
    expect(text.split('## Swarmboard coordination').length - 1).toBe(1)
  })

  it('puts the block first, then one blank line, then the original bytes; second run is unchanged', () => {
    const home = mkHome()
    const original = '# Rules\n\nKeep me.\n'
    fs.writeFileSync(path.join(home, 'AGENTS.md'), original)
    const r1 = setupInstructions(home)
    expect(statusOf(r1, 'AGENTS.md')).toBe('prepended')
    const text = fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')
    expect(text).toBe(`${BLOCK}\n\n${original}`)
    expect(text.startsWith(START)).toBe(true)
    expect(fs.readFileSync(path.join(home, 'AGENTS.md.bak.swarmboard'), 'utf8')).toBe(original)

    const r2 = setupInstructions(home)
    expect(statusOf(r2, 'AGENTS.md')).toBe('unchanged')
    expect(r2.backups).toEqual([])
    expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')).toBe(text)
  })

  it('places the block after YAML front matter', () => {
    const home = mkHome()
    const original = '---\nname: rules\n---\n# Body\n'
    fs.writeFileSync(path.join(home, 'AGENTS.md'), original)
    setupInstructions(home)
    const text = fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')
    expect(text).toBe(`---\nname: rules\n---\n${BLOCK}\n\n# Body\n`)
    expect(statusOf(setupInstructions(home), 'AGENTS.md')).toBe('unchanged')
    uninstall(home)
    expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')).toBe(original)
  })

  it('leaves a block that is already at the top unchanged', () => {
    const home = mkHome()
    fs.writeFileSync(path.join(home, 'AGENTS.md'), `${BLOCK}\n\n# Mine\n`)
    const r = setupInstructions(home)
    expect(statusOf(r, 'AGENTS.md')).toBe('unchanged')
    expect(r.backups).toEqual([])
  })

  it('moves a block that an older install appended at the end', () => {
    const home = mkHome()
    fs.writeFileSync(path.join(home, 'AGENTS.md'), `# Mine\n\n${BLOCK}\n`)
    const r = setupInstructions(home)
    expect(statusOf(r, 'AGENTS.md')).toBe('moved')
    expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')).toBe(`${BLOCK}\n\n# Mine\n`)
    uninstall(home)
    expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')).toBe('# Mine\n')
  })

  it('replaces an outdated block text and reports it as updated', () => {
    const home = mkHome()
    fs.writeFileSync(path.join(home, 'AGENTS.md'), `${START}\nold text\n${END}\n\n# Mine\n`)
    expect(statusOf(setupInstructions(home), 'AGENTS.md')).toBe('updated')
    const text = fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')
    expect(text).toBe(`${BLOCK}\n\n# Mine\n`)
    expect(text).not.toContain('old text')
  })

  it('migrates a legacy-slug block to the top', () => {
    const home = mkHome()
    const legacy = ['corp', 'board'].join('')
    fs.writeFileSync(
      path.join(home, 'AGENTS.md'),
      `# Mine\n\n<!-- ${legacy}:universal:start -->\nold\n<!-- ${legacy}:universal:end -->\n`,
    )
    const r = setupInstructions(home, { legacySlug: legacy })
    expect(statusOf(r, 'AGENTS.md')).toBe('migrated')
    const text = fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')
    expect(text.startsWith(START)).toBe(true)
    expect(text).not.toContain(legacy)
    expect(text.endsWith('# Mine\n')).toBe(true)
  })

  it('keeps CRLF content byte for byte and uses CRLF around the block', () => {
    const home = mkHome()
    const original = '# Rules\r\n\r\nKeep me.\r\n'
    fs.writeFileSync(path.join(home, 'AGENTS.md'), original)
    setupInstructions(home)
    const text = fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')
    expect(text.endsWith(`\r\n\r\n${original}`)).toBe(true)
    expect(text.replace(/\r\n/g, '')).not.toContain('\n')
    expect(statusOf(setupInstructions(home), 'AGENTS.md')).toBe('unchanged')
    uninstall(home)
    expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')).toBe(original)
  })

  it('uninstall restores the exact original bytes (no trailing newline, blank first line)', () => {
    for (const original of ['no newline', '\n\nstarts blank\n', '']) {
      const home = mkHome()
      fs.writeFileSync(path.join(home, 'AGENTS.md'), original)
      setupInstructions(home)
      expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8').startsWith(START)).toBe(true)
      uninstall(home)
      expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8'), JSON.stringify(original)).toBe(original)
    }
  })

  it('writes through a symlinked instruction file', () => {
    const home = mkHome()
    fs.mkdirSync(path.join(home, 'dotfiles'))
    fs.mkdirSync(path.join(home, '.claude'))
    fs.writeFileSync(path.join(home, 'dotfiles', 'claude.md'), '# Claude\n')
    fs.symlinkSync('../dotfiles/claude.md', path.join(home, '.claude', 'CLAUDE.md'))
    setupInstructions(home)
    expect(fs.lstatSync(path.join(home, '.claude', 'CLAUDE.md')).isSymbolicLink()).toBe(true)
    expect(fs.readFileSync(path.join(home, 'dotfiles', 'claude.md'), 'utf8')).toBe(`${BLOCK}\n\n# Claude\n`)
  })
})

describe('instruction block is not duplicated through @imports', () => {
  it('skips a CLAUDE.md that imports AGENTS.md and removes its existing block', () => {
    const home = mkHome()
    fs.mkdirSync(path.join(home, '.claude'))
    fs.writeFileSync(path.join(home, 'AGENTS.md'), '# Agents\n')
    fs.writeFileSync(path.join(home, 'CLAUDE.md'), '@AGENTS.md\n\nClaude only.\n')
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), `${BLOCK}\n\n@../AGENTS.md\n\n# Mine\n`)
    const r = setupInstructions(home)
    expect(statusOf(r, 'AGENTS.md')).toBe('prepended')
    const claudeRoot = r.instructions.find((i) => i.path === path.join(home, 'CLAUDE.md'))
    expect(claudeRoot?.status).toBe('skipped-imported')
    expect(r.instructions.find((i) => i.path === path.join(home, '.claude', 'CLAUDE.md'))?.status).toBe(
      'skipped-imported',
    )
    expect(fs.readFileSync(path.join(home, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n\nClaude only.\n')
    expect(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8')).toBe('@../AGENTS.md\n\n# Mine\n')
    // Exactly one copy is loaded in total.
    const copies = ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md']
      .map((f) => fs.readFileSync(path.join(home, f), 'utf8').split(START).length - 1)
      .reduce((a, b) => a + b, 0)
    expect(copies).toBe(1)
    expect(statusOf(setupInstructions(home), 'AGENTS.md')).toBe('unchanged')
  })

  it('resolves ~/ imports and ignores imports of files that are not candidates', () => {
    const home = mkHome()
    fs.writeFileSync(path.join(home, 'AGENTS.md'), '# Agents\n')
    fs.writeFileSync(path.join(home, 'CLAUDE.md'), '@~/AGENTS.md\n')
    fs.writeFileSync(path.join(home, 'other.md'), 'x\n')
    fs.mkdirSync(path.join(home, '.codex'))
    fs.writeFileSync(path.join(home, '.codex', 'AGENTS.md'), '@../other.md\n')
    const r = setupInstructions(home)
    expect(r.instructions.find((i) => i.path === path.join(home, 'CLAUDE.md'))?.status).toBe('skipped-imported')
    expect(r.instructions.find((i) => i.path === path.join(home, '.codex', 'AGENTS.md'))?.status).toBe('prepended')
  })

  it('two files importing each other still keep one copy', () => {
    const home = mkHome()
    fs.writeFileSync(path.join(home, 'AGENTS.md'), '@CLAUDE.md\n')
    fs.writeFileSync(path.join(home, 'CLAUDE.md'), '@AGENTS.md\n')
    const r = setupInstructions(home)
    expect(statusOf(r, 'AGENTS.md')).toBe('skipped-imported')
    expect(statusOf(r, 'CLAUDE.md')).toBe('prepended')
  })

  it('keeps one copy for Claude, which loads ~/.claude/CLAUDE.md and ~/CLAUDE.md together', () => {
    const home = mkHome()
    fs.mkdirSync(path.join(home, '.claude'))
    fs.writeFileSync(path.join(home, 'CLAUDE.md'), `${BLOCK}\n\n# Home\n`)
    fs.writeFileSync(path.join(home, '.claude', 'CLAUDE.md'), '# User\n')
    const r = setupInstructions(home)
    expect(statusOf(r, 'CLAUDE.md')).toBe('skipped-imported')
    expect(fs.readFileSync(path.join(home, 'CLAUDE.md'), 'utf8')).toBe('# Home\n')
    expect(fs.readFileSync(path.join(home, '.claude', 'CLAUDE.md'), 'utf8')).toBe(`${BLOCK}\n\n# User\n`)

    // A user file that imports ~/CLAUDE.md gets its copy from there instead.
    const home2 = mkHome()
    fs.mkdirSync(path.join(home2, '.claude'))
    fs.writeFileSync(path.join(home2, 'CLAUDE.md'), '# Home\n')
    fs.writeFileSync(path.join(home2, '.claude', 'CLAUDE.md'), '@~/CLAUDE.md\n')
    const r2 = setupInstructions(home2)
    expect(r2.instructions.find((i) => i.path === path.join(home2, 'CLAUDE.md'))?.status).toBe('prepended')
    expect(r2.instructions.find((i) => i.path === path.join(home2, '.claude', 'CLAUDE.md'))?.status).toBe(
      'skipped-imported',
    )

    // ...also when it reaches ~/CLAUDE.md through another file's import.
    const home3 = mkHome()
    fs.mkdirSync(path.join(home3, '.claude'))
    fs.mkdirSync(path.join(home3, '.codex'))
    fs.writeFileSync(path.join(home3, 'CLAUDE.md'), '# Home\n')
    fs.writeFileSync(path.join(home3, '.codex', 'AGENTS.md'), '@~/CLAUDE.md\n')
    fs.writeFileSync(path.join(home3, '.claude', 'CLAUDE.md'), '@~/.codex/AGENTS.md\n')
    const r3 = setupInstructions(home3)
    expect(r3.instructions.find((i) => i.path === path.join(home3, 'CLAUDE.md'))?.status).toBe('prepended')

    // ...and keeps ~/CLAUDE.md's copy when another harness file imports it, so that harness never gets zero.
    const home4 = mkHome()
    fs.mkdirSync(path.join(home4, '.claude'))
    fs.writeFileSync(path.join(home4, 'CLAUDE.md'), '# Home\n')
    fs.writeFileSync(path.join(home4, 'AGENTS.md'), '@CLAUDE.md\n')
    fs.writeFileSync(path.join(home4, '.claude', 'CLAUDE.md'), '# User\n')
    const r4 = setupInstructions(home4)
    expect(r4.instructions.find((i) => i.path === path.join(home4, 'AGENTS.md'))?.status).toBe('skipped-imported')
    expect(r4.instructions.find((i) => i.path === path.join(home4, 'CLAUDE.md'))?.status).toBe('prepended')
  })

  it('writes Command Code global instructions when ~/.commandcode exists', () => {
    const home = mkHome()
    fs.mkdirSync(path.join(home, '.commandcode'))
    const r = setupInstructions(home)
    expect(r.instructions.find((i) => i.path === path.join(home, '.commandcode', 'AGENTS.md'))?.status).toBe('created')
    expect(fs.readFileSync(path.join(home, '.commandcode', 'AGENTS.md'), 'utf8')).toBe(`${BLOCK}\n`)
  })

  it('--dry-run writes nothing', () => {
    const home = mkHome()
    fs.writeFileSync(path.join(home, 'AGENTS.md'), '# Agents\n')
    const r = setupInstructions(home, { dryRun: true })
    expect(statusOf(r, 'AGENTS.md')).toBe('prepended')
    expect(fs.readFileSync(path.join(home, 'AGENTS.md'), 'utf8')).toBe('# Agents\n')
    expect(fs.existsSync(path.join(home, 'AGENTS.md.bak.swarmboard'))).toBe(false)
  })
})

describe('win32 platform seam', () => {
  // Script-shim layout (the native launcher is opted out so no csc/exe runs; setup-win32.test.ts covers native mode).
  const scriptMode = { env: { [WIN_NO_NATIVE_LAUNCHER_ENV]: '1' } }

  it('writes .cmd + sh shims, registers node + args for MCP, skips zshenv, and uninstall removes the shims', () => {
    const home = mkHome()
    const binDir = path.join(home, '.local', 'bin')
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { keep: { command: 'echo' } } }))
    fs.mkdirSync(path.join(home, '.codex'))
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "x"\n')
    const mcpMjs = path.join(REPO_ROOT, 'dist', 'bin', 'swarmboard-mcp.mjs')

    const r = runSetup({ home, binDir, packageRoot: REPO_ROOT, skipInit: true, installSkills: false, configureMcp: true, platform: 'win32', winLauncher: scriptMode })
    expect(r.bins.map((b) => b.status)).toEqual(['linked', 'linked', 'linked'])
    expect(r.winLauncher).toEqual({ mode: 'script', fallbackReason: 'opt-out', warnings: [], pendingDelete: [] })
    for (const name of ['swarmboard', 'swarmboard-mcp', 'swarmboard-daemon']) {
      const target = path.join(REPO_ROOT, 'dist', 'bin', `${name}.mjs`)
      const shim = path.join(binDir, `${name}.cmd`)
      expect(fs.lstatSync(shim).isSymbolicLink()).toBe(false)
      expect(fs.readFileSync(shim, 'utf8')).toBe(buildWinCmdShim(target, { binDir }))
      expect(fs.readFileSync(path.join(binDir, name), 'utf8')).toBe(buildWinShShim(target))
      expect(fs.existsSync(path.join(binDir, `${name}.exe`))).toBe(false)
    }
    expect(r.zshenv?.status).toBe('skipped')
    expect(fs.existsSync(path.join(home, '.zshenv'))).toBe(false)
    // config goes where the client reads it on win32 (%APPDATA%\swarmboard)
    expect(fs.existsSync(path.join(home, 'AppData', 'Roaming', 'swarmboard', 'config.json'))).toBe(true)
    expect(fs.existsSync(path.join(home, '.config', 'swarmboard'))).toBe(false)

    const claude = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[] }>
    }
    expect(claude.mcpServers['keep']).toEqual({ command: 'echo' })
    expect(claude.mcpServers['swarmboard']?.command).toBe(process.execPath)
    expect(claude.mcpServers['swarmboard']?.args).toEqual([mcpMjs])
    const toml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')
    expect(toml).toContain(`command = ${JSON.stringify(process.execPath)}`)
    expect(toml).toContain(`args = ${JSON.stringify([mcpMjs])}`)

    expect(runSetup({ home, binDir, packageRoot: REPO_ROOT, skipInit: true, installSkills: false, configureMcp: true, platform: 'win32', winLauncher: scriptMode }).bins.map((b) => b.status)).toEqual(['unchanged', 'unchanged', 'unchanged'])

    const u = runUninstall({ home, binDir, packageRoot: REPO_ROOT, platform: 'win32' })
    expect(u.removed.filter((e) => e.kind === 'bin')).toHaveLength(6)
    expect(u.winLauncher).toEqual({ warnings: [], pendingDelete: [], deferred: false })
    expect(fs.readdirSync(binDir)).toEqual([])
    expect(u.preservedData).toContain(path.join(home, 'AppData', 'Roaming', 'swarmboard'))
    const after = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>
    }
    expect(after.mcpServers['swarmboard']).toBeUndefined()
  })

  it('POSIX setup still links symlinks and registers the symlink path', () => {
    const home = mkHome()
    const binDir = path.join(home, '.local', 'bin')
    fs.writeFileSync(path.join(home, '.claude.json'), '{}')
    const r = runSetup({ home, binDir, packageRoot: REPO_ROOT, skipInit: true, installSkills: false, configureMcp: true, configureShell: false, platform: 'linux' })
    expect(Object.hasOwn(r, 'winLauncher')).toBe(false)
    expect(fs.lstatSync(path.join(binDir, 'swarmboard')).isSymbolicLink()).toBe(true)
    expect(fs.existsSync(path.join(binDir, 'swarmboard.cmd'))).toBe(false)
    const claude = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')) as {
      mcpServers: { swarmboard: { command: string; args: string[] } }
    }
    expect(claude.mcpServers.swarmboard.command).toBe(path.join(binDir, 'swarmboard-mcp'))
    expect(claude.mcpServers.swarmboard.args).toEqual([])
  })
})

describe('MCP registration is opt-in (setup --mcp)', () => {
  const seed = (home: string) => {
    const claude = `${JSON.stringify({ numStartups: 3, mcpServers: { keep: { command: 'echo' } }, theme: 'dark' }, null, 2)}\n`
    fs.writeFileSync(path.join(home, '.claude.json'), claude)
    fs.mkdirSync(path.join(home, '.codex'))
    const toml = 'model = "x"\n\n[mcp_servers.deja]\ncommand = "deja"\n'
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), toml)
    return { claude, toml }
  }
  const read = (home: string, rel: string) => fs.readFileSync(path.join(home, rel), 'utf8')
  const mcpSetup = (home: string, extra: Partial<Parameters<typeof runSetup>[0]> = {}) =>
    setupInstructions(home, { configureInstructions: false, ...extra })

  it('default setup writes no MCP entry and leaves the config files untouched', () => {
    const home = mkHome()
    const { claude, toml } = seed(home)
    const r = mcpSetup(home, { configureMcp: undefined })
    expect(r.mcp).toEqual([])
    expect(r.backups).toEqual([])
    expect(read(home, '.claude.json')).toBe(claude)
    expect(read(home, '.codex/config.toml')).toBe(toml)
  })

  it('--mcp keeps registering swarmboard-mcp with identity env, as before', () => {
    const home = mkHome()
    seed(home)
    const r = mcpSetup(home, { configureMcp: true, mcpBin: '/opt/sb/swarmboard-mcp', platform: 'linux' })
    expect(r.mcp.find((m) => m.harness === 'claude-code')?.status).toBe('added')
    expect(r.mcp.find((m) => m.harness === 'codex')?.status).toBe('added')
    const claude = JSON.parse(read(home, '.claude.json')) as { mcpServers: Record<string, { command: string; env: Record<string, string> }> }
    expect(claude.mcpServers['swarmboard']?.command).toBe('/opt/sb/swarmboard-mcp')
    expect(claude.mcpServers['swarmboard']?.env['SWARMBOARD_AGENT']).toBe('claude')
    expect(read(home, '.codex/config.toml')).toContain('# swarmboard:mcp:start\n[mcp_servers.swarmboard]')
    expect(mcpSetup(home, { configureMcp: true, mcpBin: '/opt/sb/swarmboard-mcp', platform: 'linux' }).mcp.every((m) => m.status === 'unchanged' || m.status === 'skipped-absent')).toBe(true)
  })

  it('default setup removes the entries an earlier --mcp setup wrote and restores the other content', () => {
    const home = mkHome()
    const { claude, toml } = seed(home)
    mcpSetup(home, { configureMcp: true })

    const dry = mcpSetup(home, { dryRun: true })
    expect(dry.mcp.map((m) => `${m.harness}:${m.status}`).sort()).toEqual(['claude-code:would-remove', 'codex:would-remove'])
    expect(read(home, '.claude.json')).toContain('"swarmboard"')

    const r = mcpSetup(home)
    expect(r.mcp.map((m) => `${m.harness}:${m.status}`).sort()).toEqual(['claude-code:removed', 'codex:removed'])
    expect(read(home, '.claude.json')).toBe(claude)
    expect(read(home, '.codex/config.toml')).toBe(toml)
    expect(fs.existsSync(path.join(home, '.claude.json.bak.swarmboard'))).toBe(true)
    expect(mcpSetup(home).mcp).toEqual([])
  })

  it('default setup also removes a pre-marker [mcp_servers.swarmboard] section and legacy-slug entries', () => {
    const home = mkHome()
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      `${JSON.stringify({ mcpServers: { keep: { command: 'echo' }, swarmboard: { command: 'x' }, oldboard: { command: 'y' } } }, null, 2)}\n`,
    )
    fs.mkdirSync(path.join(home, '.codex'))
    fs.writeFileSync(
      path.join(home, '.codex', 'config.toml'),
      'model = "x"\n\n[mcp_servers.swarmboard]\ncommand = "x"\n\n[mcp_servers.swarmboard.env]\nA = "1"\n\n# oldboard:mcp:start\n[mcp_servers.oldboard]\ncommand = "y"\n# oldboard:mcp:end\n',
    )
    const r = mcpSetup(home, { legacySlug: 'oldboard' })
    expect(r.mcp.map((m) => `${m.harness}:${m.status}`).sort()).toEqual(['claude-code:removed', 'codex:removed'])
    expect(r.legacyCleanup.map((e) => e.kind).sort()).toEqual(['mcp-key', 'mcp-toml'])
    expect(JSON.parse(read(home, '.claude.json'))).toEqual({ mcpServers: { keep: { command: 'echo' } } })
    expect(read(home, '.codex/config.toml')).toBe('model = "x"\n')
  })
})
