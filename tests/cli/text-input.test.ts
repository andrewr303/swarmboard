// CLIIO-1 / CLIIO-2: stdin and --file text input. On win32 a UTF-8 BOM is dropped and UTF-16 (BOM) input is decoded; on
// darwin/linux the bytes decode exactly as before (BOM kept, UTF-16 bytes left as UTF-8 text).
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Readable } from 'node:stream'
import { afterAll, describe, expect, it } from 'vitest'
import { createProcessIo, runCli, type CliIo } from '../../src/cli/index.ts'
import { decodeTextInput, readTextInputFile } from '../../src/cli/text-input.ts'
import { createDefaultHostBridge } from '../../src/host/bin/swarmboard.ts'
import { IS_WIN } from '../platform.ts'

const POSIX: NodeJS.Platform[] = ['darwin', 'linux']
const utf8Bom = (s: string): Buffer => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(s, 'utf8')])
const utf16le = (s: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')])
const utf16be = (s: string): Buffer => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(s, 'utf16le').swap16()])

describe('decodeTextInput on win32', () => {
  it('drops a leading UTF-8 BOM, once', () => {
    expect(decodeTextInput(utf8Bom('hello\r\n'), 'win32')).toBe('hello\r\n')
    expect(decodeTextInput(utf8Bom('\ufeffx'), 'win32')).toBe('\ufeffx')
    expect(decodeTextInput(Buffer.from([0xef, 0xbb, 0xbf]), 'win32')).toBe('')
  })
  it('leaves BOM-less UTF-8 and the empty input alone', () => {
    expect(decodeTextInput(Buffer.from('héllo ✓', 'utf8'), 'win32')).toBe('héllo ✓')
    expect(decodeTextInput(Buffer.alloc(0), 'win32')).toBe('')
  })
  it('decodes UTF-16LE and UTF-16BE with a BOM, including astral characters', () => {
    expect(decodeTextInput(utf16le('plain message ok\r\n'), 'win32')).toBe('plain message ok\r\n')
    expect(decodeTextInput(utf16be('plain message ok'), 'win32')).toBe('plain message ok')
    expect(decodeTextInput(utf16le('a😀é'), 'win32')).toBe('a😀é')
    expect(decodeTextInput(utf16be('a😀é'), 'win32')).toBe('a😀é')
    expect(decodeTextInput(Buffer.from([0xff, 0xfe]), 'win32')).toBe('')
  })
  it('decodes a UTF-16 JSON document so it can be parsed', () => {
    expect(JSON.parse(decodeTextInput(utf16le('[{"title":"x","text":"y"}]'), 'win32'))).toEqual([{ title: 'x', text: 'y' }])
  })
  it('reports undecodable UTF-16 with a clear error (not the NUL-character one)', () => {
    const odd = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('ab', 'utf16le'), Buffer.from([0x41])])
    expect(() => decodeTextInput(odd, 'win32')).toThrow(/UTF-16LE byte order mark but is not valid UTF-16LE \(odd byte count\)/)
    const lone = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from([0x00, 0xd8])])
    expect(() => decodeTextInput(lone, 'win32')).toThrow(/not valid UTF-16LE \(unpaired surrogate\)/)
    expect(() => decodeTextInput(Buffer.from([0xfe, 0xff, 0x00]), 'win32')).toThrow(/UTF-16BE/)
  })
})

describe.each(POSIX)('decodeTextInput on %s keeps the old behavior byte for byte', (platform) => {
  it('keeps a UTF-8 BOM', () => {
    expect(decodeTextInput(utf8Bom('hello'), platform)).toBe('\ufeffhello')
  })
  it('does not interpret a UTF-16 BOM: bytes decode as UTF-8 exactly like Buffer.toString', () => {
    const le = utf16le('hi')
    expect(decodeTextInput(le, platform)).toBe(le.toString('utf8'))
    expect(decodeTextInput(le, platform)).toContain('\u0000')
    const be = utf16be('hi')
    expect(decodeTextInput(be, platform)).toBe(be.toString('utf8'))
  })
  it('matches Buffer.toString for plain, invalid and empty input and never throws on odd UTF-16-looking bytes', () => {
    for (const b of [Buffer.from('héllo ✓', 'utf8'), Buffer.from([0xc3, 0x28, 0xff]), Buffer.alloc(0), Buffer.from([0xff, 0xfe, 0x41])]) {
      expect(decodeTextInput(b, platform)).toBe(b.toString('utf8'))
    }
  })
  it('accepts a Uint8Array view with a byte offset', () => {
    const outer = Buffer.concat([Buffer.from('xx'), utf8Bom('ok')])
    expect(decodeTextInput(new Uint8Array(outer.buffer, outer.byteOffset + 2, outer.length - 2), platform)).toBe('\ufeffok')
  })
})

describe('readTextInputFile', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-text-input-'))
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = (name: string, data: Buffer): string => {
    const p = path.join(dir, name)
    fs.writeFileSync(p, data)
    return p
  }

  it('strips the BOM and decodes UTF-16 files on win32', () => {
    expect(readTextInputFile(file('a.txt', utf8Bom('bom file\r\n')), 'win32')).toBe('bom file\r\n')
    expect(readTextInputFile(file('b.txt', utf16le('plain message ok\r\n')), 'win32')).toBe('plain message ok\r\n')
  })
  it.each(POSIX)('is identical to readFileSync(path, "utf8") on %s', (platform) => {
    for (const [name, data] of [['c.txt', utf8Bom('x')], ['d.txt', utf16le('x')], ['e.txt', Buffer.from('plain')]] as const) {
      const p = file(name, data)
      expect(readTextInputFile(p, platform)).toBe(fs.readFileSync(p, 'utf8'))
    }
  })
  it('lets file-system errors through', () => {
    expect(() => readTextInputFile(path.join(dir, 'missing.txt'), 'win32')).toThrow(/ENOENT/)
  })
})

describe('createProcessIo().readStdin', () => {
  async function readWith(platform: NodeJS.Platform, data: Buffer): Promise<string> {
    const original = Object.getOwnPropertyDescriptor(process, 'stdin')
    Object.defineProperty(process, 'stdin', { value: Readable.from([data.subarray(0, 2), data.subarray(2)]), configurable: true })
    try {
      return await createProcessIo(undefined, platform).readStdin()
    } finally {
      if (original) Object.defineProperty(process, 'stdin', original)
    }
  }
  it('win32: strips the BOM a Windows PowerShell 5.1 pipe prepends (chunk-split input)', async () => {
    expect(await readWith('win32', utf8Bom('hello\r\n'))).toBe('hello\r\n')
    expect(await readWith('win32', utf16le('hello'))).toBe('hello')
  })
  it.each(POSIX)('%s: keeps the BOM as before', async (platform) => {
    expect(await readWith(platform, utf8Bom('hello\r\n'))).toBe('\ufeffhello\r\n')
  })
})

// Command level, through the real fs and the real `--file` code paths. The host platform decides which branch runs.
describe('CLI commands with BOM input files', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-text-cli-')))
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))
  const db = path.join(dir, 'board.db')
  const xdg = path.join(dir, 'xdg')
  fs.mkdirSync(xdg, { recursive: true })
  async function exec(args: string[], stdin = ''): Promise<{ code: number; stdout: string; stderr: string }> {
    let stdout = ''
    let stderr = ''
    const io: CliIo = {
      stdout: (s) => void (stdout += s),
      stderr: (s) => void (stderr += s),
      readStdin: async () => stdin,
      stdinIsTTY: false,
      stdoutIsTTY: false,
    }
    const env = { HOME: dir, XDG_CONFIG_HOME: xdg, APPDATA: xdg, USER: 'tester' }
    const code = await runCli(['--db', db, '--mode', 'file', '--as', 'claude', ...args], env, createDefaultHostBridge(), { cwd: dir, io })
    return { code, stdout, stderr }
  }
  const write = (name: string, data: Buffer): string => {
    const p = path.join(dir, name)
    fs.writeFileSync(p, data)
    return p
  }
  const posted = async (file: string): Promise<string> => {
    const r = await exec(['post', 'repos/t/dev', '--file', file, '--json'])
    expect(r.code, r.stderr).toBe(0)
    return (JSON.parse(r.stdout) as { text: string }).text
  }

  it.skipIf(!IS_WIN)('win32: post --file stores BOM-free text for UTF-8 BOM and UTF-16LE files', async () => {
    expect(await posted(write('bom.txt', utf8Bom('bom file')))).toBe('bom file')
    expect(await posted(write('u16.txt', utf16le('plain message ok')))).toBe('plain message ok')
  })
  it.skipIf(!IS_WIN)('win32: tasks create --file accepts a BOM-prefixed JSON batch', async () => {
    const f = write('batch.json', utf8Bom('[{"title":"t1","text":"y"}]'))
    const r = await exec(['tasks', 'create', 'repos/t/work', '--file', f, '--json'])
    expect(r.stderr).not.toMatch(/valid JSON/)
    expect(r.code, r.stderr).toBe(0)
  })
  it.skipIf(IS_WIN)('posix: post --file keeps the BOM exactly as before', async () => {
    expect(await posted(write('bom.txt', utf8Bom('bom file')))).toBe('\ufeffbom file')
  })
})
