import { describe, expect, it } from 'vitest'
import { agentBrandOf, agentName, lgMarks, type AgentBrand } from '../../src/ui/logos.ts'

const NUM = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?'
const ARGS: Record<string, number> = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 }

/** Strict SVG path grammar: command letters with the exact argument counts; arc flags are single 0/1 digits. */
function lgValidPath(d: string): boolean {
  let i = 0
  const ws = (): void => {
    while (i < d.length && /[\s,]/.test(d[i]!)) i += 1
  }
  const num = (): boolean => {
    const m = new RegExp(`^${NUM}`).exec(d.slice(i))
    if (!m) return false
    i += m[0].length
    return true
  }
  const flag = (): boolean => {
    if (d[i] !== '0' && d[i] !== '1') return false
    i += 1
    return true
  }
  ws()
  if (!/^[Mm]/.test(d.slice(i))) return false
  while (i < d.length) {
    ws()
    const cmd = d[i]!
    if (!/[MmLlHhVvCcSsQqTtAaZz]/.test(cmd)) return false
    i += 1
    const n = ARGS[cmd.toLowerCase()]!
    if (n === 0) continue
    let groups = 0
    for (;;) {
      ws()
      const start = i
      for (let k = 0; k < n; k += 1) {
        ws()
        const isFlag = cmd.toLowerCase() === 'a' && (k === 3 || k === 4)
        if (!(isFlag ? flag() : num())) {
          if (k === 0 && groups > 0 && start === i) return true === (i >= d.length) || !/[0-9.+-]/.test(d[i] ?? '')
          return false
        }
      }
      groups += 1
      ws()
      if (i >= d.length || /[A-Za-z]/.test(d[i]!)) break
    }
  }
  return true
}

describe('path grammar validator', () => {
  it('accepts compact arcs and rejects malformed tokens', () => {
    expect(lgValidPath('M1 2a.848.848 0 00-1.473.842z')).toBe(true)
    expect(lgValidPath('M0 0L1 1 2 2z')).toBe(true)
    expect(lgValidPath('M0 0a12 12 0 0 1-4.8 9.5')).toBe(true)
    expect(lgValidPath('M0 0L+-27 1')).toBe(false)
    expect(lgValidPath('M0 0L1')).toBe(false)
    expect(lgValidPath('L1 1')).toBe(false)
    expect(lgValidPath('M0 0X1 1')).toBe(false)
  })
})

describe('agentBrandOf', () => {
  const cases: [string | null | undefined, string | null | undefined, AgentBrand][] = [
    ['local:user:a+claude-foo-1', undefined, 'claude'],
    ['uc-collab-3', undefined, 'claude'],
    ['claude', undefined, 'claude'],
    ['codex-c1b0-1', undefined, 'codex'],
    ['andrew/codex', undefined, 'codex'],
    ['agy', undefined, 'antigravity'],
    ['antigravity', undefined, 'antigravity'],
    ['gemini-2', undefined, 'antigravity'],
    ['andrewcode', undefined, 'andrewcode'],
    ['andrewcode-x-2', undefined, 'andrewcode'],
    ['opencode', undefined, 'opencode'],
    ['cursor-1', undefined, 'cursor'],
    ['copilot', undefined, 'copilot'],
    ['pi', undefined, 'pi'],
    ['pi-run-2', undefined, 'pi'],
    ['amp', undefined, 'amp'],
    ['local:user:a+amp-1', undefined, 'amp'],
    ['local:user:andrew', undefined, 'person'],
    ['andrew', undefined, 'person'],
    ['local:user:a+mystery-bot', undefined, 'unknown'],
    ['andrew/mystery', undefined, 'unknown'],
    ['local:user:a+pie', undefined, 'unknown'],
    [null, undefined, 'unknown'],
    [undefined, undefined, 'unknown'],
    ['', undefined, 'unknown'],
    ['someone', 'codex', 'codex'],
    ['local:user:a+claude-x', 'cursor', 'cursor'],
    ['local:user:a+claude-x', 'nonsense', 'claude'],
    [undefined, 'copilot', 'copilot'],
  ]
  for (const [id, harness, want] of cases) {
    it(`${String(id)} / ${String(harness)} -> ${want}`, () => {
      expect(agentBrandOf(id, harness)).toBe(want)
    })
  }
})

describe('agentName', () => {
  it('names every agent brand', () => {
    expect(agentName('claude-1')).toBe('Claude Code')
    expect(agentName('codex')).toBe('Codex')
    expect(agentName('agy')).toBe('Antigravity')
    expect(agentName('andrewcode')).toBe('AndrewCode')
    expect(agentName('opencode')).toBe('OpenCode')
    expect(agentName('cursor')).toBe('Cursor')
    expect(agentName('copilot')).toBe('Copilot')
    expect(agentName('pi')).toBe('Pi')
    expect(agentName('amp')).toBe('Amp')
    expect(agentName('x', 'codex')).toBe('Codex')
  })
  it('gives people and unknown agents a readable handle', () => {
    expect(agentName('local:user:andrew')).toBe('andrew')
    expect(agentName('andrew')).toBe('andrew')
    expect(agentName('local:user:a+mystery-bot')).toBe('mystery-bot')
    expect(agentName('andrew/mystery')).toBe('mystery')
    expect(agentName(null)).toBe('Unknown')
  })
})

describe('mark table', () => {
  const brands = ['claude', 'codex', 'antigravity', 'andrewcode', 'opencode', 'cursor', 'copilot', 'pi', 'amp'] as const
  it('has an entry for every agent brand', () => {
    expect(Object.keys(lgMarks).sort()).toEqual([...brands].sort())
    for (const b of brands) expect(agentName(b === 'antigravity' ? 'agy' : b)).not.toBe(b)
  })
  for (const b of brands) {
    it(`${b}: viewBox and every path are valid`, () => {
      const m = lgMarks[b]
      expect(m.viewBox).toMatch(new RegExp(`^${NUM}( ${NUM}){3}$`))
      expect(m.paths.length).toBeGreaterThan(0)
      for (const p of m.paths) {
        expect(p.d).not.toContain('+-')
        expect(lgValidPath(p.d)).toBe(true)
        if (p.fill) expect(p.fill).toMatch(/^(currentColor|#[0-9a-fA-F]{6}|url\(#lg-grad\))$/)
      }
    })
  }
  it('single-colour marks use currentColor and branded marks keep their colours', () => {
    for (const b of ['codex', 'opencode', 'cursor', 'copilot'] as const) {
      expect(lgMarks[b].paths.every((p) => p.fill === 'currentColor')).toBe(true)
    }
    expect(lgMarks.claude.paths[0]!.fill).toBe('#d97757')
    expect(new Set(lgMarks.pi.paths.map((p) => p.fill)).size).toBe(3)
    expect(lgMarks.amp.paths[0]!.fill).toBe('#F34E3F')
    expect(lgMarks.antigravity.gradient?.length).toBeGreaterThan(1)
  })
})
