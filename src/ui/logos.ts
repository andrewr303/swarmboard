// Agent marks: every coding agent is shown by its logo wherever it is named.
// Marks are trademarks of their owners and only identify the tool. Path data is copied from the sources named in
// docs/architecture.md; AndrewCode's "AC" mark is original. Module-private helpers use the `lg` prefix.
import { avatarHue, avatarMonogram, el } from './dom.ts'

export type AgentBrand =
  | 'claude'
  | 'codex'
  | 'antigravity'
  | 'andrewcode'
  | 'opencode'
  | 'cursor'
  | 'copilot'
  | 'pi'
  | 'amp'
  | 'person'
  | 'unknown'

interface LgPath {
  readonly d: string
  readonly fill?: string
  readonly opacity?: number
  readonly fillRule?: 'evenodd' | 'nonzero'
}
interface LgMark {
  readonly viewBox: string
  readonly paths: readonly LgPath[]
  /** Vertical gradient stops; paths whose fill is `url(#lg-grad)` use it (id made unique per call). */
  readonly gradient?: readonly (readonly [number, string])[]
}

const LG_CUR = 'currentColor'

/** One entry per mark brand (person and unknown are monogram tiles and have none). */
export const lgMarks: Readonly<Record<Exclude<AgentBrand, 'person' | 'unknown'>, LgMark>> = {
  claude: { viewBox: '0 0 32 32', paths: [{ d: 'm6.283 21.28 6.293-3.531.106-.306-.106-.171h-.307l-1.051-.065-3.596-.097-3.118-.13-3.021-.162-.761-.161-.712-.94.073-.469.639-.429.916.08 2.023.138 3.037.209 2.203.13 3.263.339h.518l.073-.21-.177-.129-.138-.13-3.142-2.129-3.401-2.25-1.782-1.296-.963-.656-.486-.616-.21-1.343.875-.963 1.175.08.3.08 1.19.915 2.542 1.967 3.319 2.445.486.404.194-.138.024-.097-.218-.365-1.806-3.263-1.926-3.32-.857-1.375-.227-.825c-.08-.339-.138-.624-.138-.972L8.384.177 8.935 0l1.328.177.56.486.824 1.887 1.337 2.972 2.073 4.04.607 1.199.324 1.11.121.339h.21v-.194l.17-2.276.315-2.795.307-3.596.106-1.012.501-1.214.995-.657.778.372.639.916-.088.591-.381 2.471-.745 3.87-.485 2.591h.282l.324-.324 1.311-1.74 2.203-2.754.972-1.093 1.133-1.207.728-.574h1.376l1.013 1.505-.454 1.555-1.416 1.797-1.175 1.522-1.685 2.268-1.051 1.814.097.144.25-.023 3.805-.81 2.056-.372 2.454-.421 1.11.518.12.527-.436 1.078-2.624.648-3.077.615-4.582 1.084-.057.041.065.08 2.065.195.883.047h2.162l4.025.3 1.052.696.63.851-.106.647-1.619.825-2.186-.518-5.1-1.214-1.75-.436h-.242v.145l1.458 1.425 2.671 2.412 3.346 3.11.17.769-.43.607-.453-.065-2.939-2.211-1.134-.996-2.568-2.162h-.17v.227l.591.866 3.125 4.697.162 1.441-.226.468-.81.283-.89-.162-1.829-2.568-1.888-2.891-1.522-2.592-.186.106-.898 9.677-.421.495-.972.371-.81-.615-.43-.996.43-1.967.518-2.568.422-2.041.38-2.535.226-.842-.015-.056-.185.023-1.912 2.624-2.906 3.928-2.3 2.462-.551.218-.954-.494.088-.883.533-.787 3.184-4.049 1.919-2.509 1.24-1.449-.009-.21h-.073l-8.455 5.49-1.505.194-.648-.607.08-.995.307-.324 2.542-1.749-.009.008z', fill: '#d97757' }] },
  codex: { viewBox: '0 0 24 24', paths: [{ d: 'M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z', fill: LG_CUR, fillRule: 'evenodd' }] },
  antigravity: {
    viewBox: '4 4 32 32',
    paths: [{ d: 'M33.0017 34.7292C34.7884 36.1587 37.4682 35.2056 35.0115 32.5854C27.6419 24.9626 29.2053 4 20.049 4C10.8927 4 12.456 24.9626 5.08629 32.5854C2.40641 35.4438 5.3096 36.1587 7.09621 34.7292C14.0192 29.7269 13.5726 20.913 20.049 20.913C26.5253 20.913 26.0787 29.7269 33.0017 34.7292Z', fill: 'url(#lg-grad)' }],
    gradient: [[0, '#FFE432'], [0.3, '#FC413D'], [0.6, '#00B95C'], [1, '#3186FF']],
  },
  andrewcode: {
    viewBox: '0 0 32 24',
    paths: [
      { d: 'M1 20 L6.8 4 H9.2 L15 20 H12.4 L11.1 16.4 H4.9 L3.6 20 Z M5.7 14.2 H10.3 L8 7.9 Z', fill: LG_CUR, fillRule: 'evenodd' },
      { d: 'M30 8.5 C28.8 5.6 26.4 4 23.4 4 C19.6 4 17 6.8 17 12 C17 17.2 19.6 20 23.4 20 C26.4 20 28.8 18.4 30 15.5 L27.6 14.5 C26.8 16.3 25.3 17.4 23.4 17.4 C21.1 17.4 19.7 15.6 19.7 12 C19.7 8.4 21.1 6.6 23.4 6.6 C25.3 6.6 26.8 7.7 27.6 9.5 Z', fill: LG_CUR },
    ],
  },
  opencode: {
    viewBox: '0 0 32 32',
    paths: [
      { d: 'M3 32V0h26v32zM22 7H10v18h12z', fill: LG_CUR },
      { d: 'M10 13h12v12H10z', fill: LG_CUR, opacity: 0.4 },
    ],
  },
  cursor: { viewBox: '0 0 466.73 532.09', paths: [{ d: 'M457.43,125.94L244.42,2.96c-6.84-3.95-15.28-3.95-22.12,0L9.3,125.94c-5.75,3.32-9.3,9.46-9.3,16.11v247.99c0,6.65,3.55,12.79,9.3,16.11l213.01,122.98c6.84,3.95,15.28,3.95,22.12,0l213.01-122.98c5.75-3.32,9.3-9.46,9.3-16.11v-247.99c0-6.65-3.55-12.79-9.3-16.11h-.01ZM444.05,151.99l-205.63,356.16c-1.39,2.4-5.06,1.42-5.06-1.36v-233.21c0-4.66-2.49-8.97-6.53-11.31L24.87,145.67c-2.4-1.39-1.42-5.06,1.36-5.06h411.26c5.84,0,9.49,6.33,6.57,11.39h-.01Z', fill: LG_CUR }] },
  copilot: { viewBox: '0 0 256 208', paths: [{ d: 'M205.3 31.4c14 14.8 20 35.2 22.5 63.6 6.6 0 12.8 1.5 17 7.2l7.8 10.6c2.2 3 3.4 6.6 3.4 10.4v28.7a12 12 0 0 1-4.8 9.5C215.9 187.2 172.3 208 128 208c-49 0-98.2-28.3-123.2-46.6a12 12 0 0 1-4.8-9.5v-28.7c0-3.8 1.2-7.4 3.4-10.5l7.8-10.5c4.2-5.7 10.4-7.2 17-7.2 2.5-28.4 8.4-48.8 22.5-63.6C77.3 3.2 112.6 0 127.6 0h.4c14.7 0 50.4 2.9 77.3 31.4ZM128 78.7c-3 0-6.5.2-10.3.6a27.1 27.1 0 0 1-6 12.1 45 45 0 0 1-32 13c-6.8 0-13.9-1.5-19.7-5.2-5.5 1.9-10.8 4.5-11.2 11-.5 12.2-.6 24.5-.6 36.8 0 6.1 0 12.3-.2 18.5 0 3.6 2.2 6.9 5.5 8.4C79.9 185.9 105 192 128 192s48-6 74.5-18.1a9.4 9.4 0 0 0 5.5-8.4c.3-18.4 0-37-.8-55.3-.4-6.6-5.7-9.1-11.2-11-5.8 3.7-13 5.1-19.7 5.1a45 45 0 0 1-32-12.9 27.1 27.1 0 0 1-6-12.1c-3.4-.4-6.9-.5-10.3-.6Zm-27 44c5.8 0 10.5 4.6 10.5 10.4v19.2a10.4 10.4 0 0 1-20.8 0V133c0-5.8 4.6-10.4 10.4-10.4Zm53.4 0c5.8 0 10.4 4.6 10.4 10.4v19.2a10.4 10.4 0 0 1-20.8 0V133c0-5.8 4.7-10.4 10.4-10.4Zm-73-94.4c-11.2 1.1-20.6 4.8-25.4 10-10.4 11.3-8.2 40.1-2.2 46.2A31.2 31.2 0 0 0 75 91.7c6.8 0 19.6-1.5 30.1-12.2 4.7-4.5 7.5-15.7 7.2-27-.3-9.1-2.9-16.7-6.7-19.9-4.2-3.6-13.6-5.2-24.2-4.3Zm69 4.3c-3.8 3.2-6.4 10.8-6.7 19.9-.3 11.3 2.5 22.5 7.2 27a41.7 41.7 0 0 0 30 12.2c8.9 0 17-2.9 21.3-7.2 6-6.1 8.2-34.9-2.2-46.3-4.8-5-14.2-8.8-25.4-9.9-10.6-1-20 .7-24.2 4.3ZM128 56c-2.6 0-5.6.2-9 .5.4 1.7.5 3.7.7 5.7 0 1.5 0 3-.2 4.5 3.2-.3 6-.3 8.5-.3 2.6 0 5.3 0 8.5.3-.2-1.6-.2-3-.2-4.5.2-2 .3-4 .7-5.7-3.4-.3-6.4-.5-9-.5Z', fill: LG_CUR }] },
  pi: {
    viewBox: '130 130 540 540',
    paths: [
      { d: 'M165.29 165.29H517.36V400H400V282.65H165.29Z', fill: '#F09082' },
      { d: 'M165.29 282.65H282.65V400H400V517.36H282.65V634.72H165.29Z', fill: '#4D9ABF' },
      { d: 'M517.36 400H634.72V634.72H517.36Z', fill: '#F1BE58' },
    ],
  },
  amp: {
    viewBox: '0 0 24 24',
    paths: [
      { d: 'M15.087 23.18L12.03 24l-2.097-7.823-5.738 5.738-2.251-2.251 5.718-5.719-7.769-2.082.82-3.057 11.294 3.08 3.08 11.295z', fill: '#F34E3F' },
      { d: 'M19.505 18.762l-3.057.82-2.564-9.573-9.572-2.564.819-3.057 11.295 3.079 3.08 11.295z', fill: '#F34E3F' },
      { d: 'M23.893 14.374l-3.057.82-2.565-9.572L8.7 3.057 9.52 0l11.295 3.08 3.079 11.294z', fill: '#F34E3F' },
    ],
  },
}

const LG_NAMES: Readonly<Record<string, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  andrewcode: 'AndrewCode',
  opencode: 'OpenCode',
  cursor: 'Cursor',
  copilot: 'Copilot',
  pi: 'Pi',
  amp: 'Amp',
}

/** Brand of one profile token (`claude-foo-1`, `uc-collab-3`, `pi`), or null when it is not a known agent. */
function lgToken(raw: string): Exclude<AgentBrand, 'person' | 'unknown'> | null {
  const t = raw.trim().toLowerCase()
  if (!t) return null
  if (t.startsWith('uc-') || t.startsWith('claude')) return 'claude'
  if (t.startsWith('codex')) return 'codex'
  if (t === 'agy' || t.startsWith('agy-') || t.startsWith('antigravity') || t.startsWith('gemini')) return 'antigravity'
  if (t.startsWith('andrewcode')) return 'andrewcode'
  if (t.startsWith('opencode')) return 'opencode'
  if (t.startsWith('cursor')) return 'cursor'
  if (t.startsWith('copilot')) return 'copilot'
  if (t === 'pi' || t.startsWith('pi-')) return 'pi'
  if (t.startsWith('amp')) return 'amp'
  return null
}

/**
 * Which agent an actor id, profile or handle belongs to. `harness` (from presence) wins when known.
 * Examples: `local:user:a+claude-foo-1` -> claude, `uc-collab-3` -> claude, `codex-c1b0-1` -> codex,
 * `agy` / `gemini` -> antigravity, a principal with no profile -> person.
 */
export function agentBrandOf(id: string | null | undefined, harness?: string | null): AgentBrand {
  if (harness) {
    const h = lgToken(harness)
    if (h) return h
  }
  if (!id) return 'unknown'
  const s = id.trim()
  if (!s) return 'unknown'
  if (s.includes('+')) {
    const profile = s.slice(s.lastIndexOf('+') + 1)
    return lgToken(profile) ?? 'unknown'
  }
  if (s.includes('/')) {
    const profile = s.slice(s.lastIndexOf('/') + 1)
    return lgToken(profile) ?? 'unknown'
  }
  if (s.startsWith('local:')) return 'person'
  return lgToken(s) ?? 'person'
}

/** Display name: 'Claude Code', 'Codex', 'Antigravity', 'AndrewCode', 'OpenCode', 'Cursor', 'Copilot', 'Pi', 'Amp'. */
export function agentName(id: string | null | undefined, harness?: string | null): string {
  const brand = agentBrandOf(id, harness)
  const named = LG_NAMES[brand]
  if (named) return named
  const s = (id ?? '').trim()
  const last = s.split(/[+/:]/).filter(Boolean).pop()
  return last ?? 'Unknown'
}

const LG_SVG_NS = 'http://www.w3.org/2000/svg'
let lgSeq = 0

function lgSvg(mark: LgMark): SVGSVGElement {
  const svg = document.createElementNS(LG_SVG_NS, 'svg')
  svg.setAttribute('viewBox', mark.viewBox)
  svg.setAttribute('width', '70%')
  svg.setAttribute('height', '70%')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('focusable', 'false')
  const gid = mark.gradient ? `lg-grad-${(lgSeq += 1)}` : ''
  if (mark.gradient) {
    const defs = document.createElementNS(LG_SVG_NS, 'defs')
    const grad = document.createElementNS(LG_SVG_NS, 'linearGradient')
    grad.setAttribute('id', gid)
    grad.setAttribute('x1', '0')
    grad.setAttribute('y1', '0')
    grad.setAttribute('x2', '0')
    grad.setAttribute('y2', '1')
    for (const [offset, color] of mark.gradient) {
      const stop = document.createElementNS(LG_SVG_NS, 'stop')
      stop.setAttribute('offset', String(offset))
      stop.setAttribute('stop-color', color)
      grad.appendChild(stop)
    }
    defs.appendChild(grad)
    svg.appendChild(defs)
  }
  for (const p of mark.paths) {
    const path = document.createElementNS(LG_SVG_NS, 'path')
    path.setAttribute('d', p.d)
    if (p.fill) path.setAttribute('fill', p.fill === 'url(#lg-grad)' ? `url(#${gid})` : p.fill)
    if (p.opacity !== undefined) path.setAttribute('opacity', String(p.opacity))
    if (p.fillRule) path.setAttribute('fill-rule', p.fillRule)
    svg.appendChild(path)
  }
  return svg
}

/** A square tile holding the agent's mark, `size` px wide; people and unknown agents get a monogram tile. */
export function agentLogo(
  id: string | null | undefined,
  opts: { readonly size?: number; readonly harness?: string | null; readonly label?: string } = {},
): HTMLElement {
  const size = opts.size ?? 16
  const brand = agentBrandOf(id, opts.harness)
  const name = opts.label ?? agentName(id, opts.harness)
  const tile = el('span', { className: 'sb-mk', title: name, 'aria-label': name, 'data-brand': brand })
  tile.style.width = `${size}px`
  tile.style.height = `${size}px`
  if (brand === 'person' || brand === 'unknown') {
    tile.style.background = `hsl(${avatarHue(id ?? name)}, 55%, 42%)`
    tile.style.color = '#fff'
    tile.style.fontSize = `${Math.max(7, Math.round(size * 0.42))}px`
    tile.textContent = avatarMonogram(id ?? name)
    return tile
  }
  tile.appendChild(lgSvg(lgMarks[brand]))
  return tile
}
