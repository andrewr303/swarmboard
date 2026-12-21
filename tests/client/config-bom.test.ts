// FS-3: JSON config files saved with a UTF-8 BOM (Windows PowerShell 5.1 `Set-Content -Encoding UTF8`, old Notepad).
// win32 ignores one leading U+FEFF; darwin/linux keep the old strict behavior (the same invalid_config error).
import { describe, expect, it } from 'vitest'
import { parseProjectConfig, parseUserConfig } from '../../src/client/config.ts'
import { isBoardError } from '../../src/client/errors.ts'
import { resolveBoard, type ResolveContext } from '../../src/client/resolve.ts'
import { FakeFs, type FakeEntry } from './fake-fs.ts'

const BOM = '\ufeff'
const POSIX: NodeJS.Platform[] = ['darwin', 'linux']
const HOME = '/home/u'

function thrown(fn: () => unknown): { code: string; message: string; details: unknown } {
  try {
    fn()
  } catch (e) {
    if (isBoardError(e)) return { code: e.code, message: e.message, details: e.details }
    throw e
  }
  throw new Error('expected a throw')
}

describe('parse*Config with a leading BOM', () => {
  it('win32 parses a BOM-prefixed project and user config', () => {
    expect(parseProjectConfig(`${BOM}{"version":1,"db":"x.db"}`, '/r/.swarmboard/config.json', 'win32').value).toEqual({ version: 1, db: 'x.db' })
    expect(parseUserConfig(`${BOM}{"version":1}`, '/c.json', HOME, 'win32').value).toMatchObject({ version: 1 })
  })
  it('win32 strips exactly one BOM and still rejects other garbage', () => {
    expect(thrown(() => parseProjectConfig(`${BOM}${BOM}{"version":1}`, '/p.json', 'win32')).code).toBe('invalid_config')
    expect(thrown(() => parseProjectConfig(`${BOM}nope`, '/p.json', 'win32')).code).toBe('invalid_config')
  })
  it('win32 leaves BOM-less configs untouched', () => {
    expect(parseProjectConfig('{"version":1,"db":"x.db"}', '/p.json', 'win32').value).toEqual({ version: 1, db: 'x.db' })
  })
  it.each(POSIX)('%s keeps the old behavior: a BOM is invalid_config with the unchanged message', (platform) => {
    const p = thrown(() => parseProjectConfig(`${BOM}{"version":1}`, '/p.json', platform))
    expect(p).toMatchObject({ code: 'invalid_config', details: { reason: 'json' } })
    expect(p.message).toMatch(/^\/p\.json: not valid JSON( \(at position 0\))?$/)
    const u = thrown(() => parseUserConfig(`${BOM}{"version":1}`, '/u.json', HOME, platform))
    expect(u.code).toBe('invalid_config')
    expect(u.message).toMatch(/^\/u\.json: not valid JSON/)
    expect(parseProjectConfig('{"version":1}', '/p.json', platform).value).toEqual({ version: 1 })
  })
})

describe('resolveBoard with BOM-prefixed config files', () => {
  const files = (): Record<string, FakeEntry> => ({
    '/r/.git': { kind: 'dir' },
    '/r/.swarmboard/config.json': `${BOM}{"version":1,"db":"b.db"}`,
    '/home/u/.config/swarmboard/config.json': `${BOM}{"version":1}`,
  })
  const ctx = (platform: NodeJS.Platform): ResolveContext => ({ env: {}, cwd: '/r', platform, home: HOME, uid: 501, fs: new FakeFs(files()) })

  it('win32 resolves through a BOM-prefixed project and user config', () => {
    const w: Record<string, FakeEntry> = {
      'C:\\r\\.git': { kind: 'dir' },
      'C:\\r\\.swarmboard\\config.json': `${BOM}{"version":1,"db":"b.db"}`,
      'C:\\A\\swarmboard\\config.json': `${BOM}{"version":1}`,
    }
    const res = resolveBoard({}, { env: { APPDATA: 'C:\\A' }, cwd: 'C:\\r', platform: 'win32', home: 'C:\\Users\\u', uid: null, fs: new FakeFs(w) })
    expect(res.configs.project).toBe('C:\\r\\.swarmboard\\config.json')
    expect(res.configs.user).toBe('C:\\A\\swarmboard\\config.json')
  })
  it.each(POSIX)('%s still fails with invalid_config', (platform) => {
    expect(thrown(() => resolveBoard({}, ctx(platform))).code).toBe('invalid_config')
  })
})
