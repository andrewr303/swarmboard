// Pure BOM helpers for the setup integrator (F4 / FS-3). They never look at the platform: callers gate.
import { describe, expect, it } from 'vitest'
import { joinBom, parseJsonTolerant, splitBom } from '../../src/host/text-bom.ts'

describe('splitBom / joinBom', () => {
  it('splits one leading U+FEFF', () => {
    expect(splitBom('\ufeff# My claude\r\nline two\r\n')).toEqual({ bom: '\ufeff', body: '# My claude\r\nline two\r\n' })
    expect(splitBom('\ufeff\ufeffx')).toEqual({ bom: '\ufeff', body: '\ufeffx' })
    expect(splitBom('\ufeff')).toEqual({ bom: '\ufeff', body: '' })
  })
  it('returns an empty bom when there is none, and ignores a BOM that is not first', () => {
    expect(splitBom('abc')).toEqual({ bom: '', body: 'abc' })
    expect(splitBom('')).toEqual({ bom: '', body: '' })
    expect(splitBom('a\ufeffb')).toEqual({ bom: '', body: 'a\ufeffb' })
  })
  it('joinBom round-trips splitBom and puts the BOM back at offset 0', () => {
    for (const t of ['\ufeff---\r\nname: x\r\n---\r\n# h', 'plain', '', '\ufeff', 'a\ufeffb']) {
      const { bom, body } = splitBom(t)
      expect(joinBom(bom, body)).toBe(t)
    }
    expect(joinBom('\ufeff', 'block\r\n\r\n# h').charCodeAt(0)).toBe(0xfeff)
    expect(joinBom('', 'x')).toBe('x')
  })
})

describe('parseJsonTolerant', () => {
  it('parses JSON with and without a leading BOM', () => {
    expect(parseJsonTolerant('\ufeff{"mcp":{"a":1}}')).toEqual({ mcp: { a: 1 } })
    expect(parseJsonTolerant('{"a":[1,2]}')).toEqual({ a: [1, 2] })
    expect(parseJsonTolerant('\ufeff[]')).toEqual([])
  })
  it('strips only one BOM and keeps JSON.parse errors', () => {
    expect(() => parseJsonTolerant('\ufeff\ufeff{}')).toThrow(SyntaxError)
    expect(() => parseJsonTolerant('\ufeffnope')).toThrow(SyntaxError)
    expect(() => parseJsonTolerant('')).toThrow(SyntaxError)
  })
})
