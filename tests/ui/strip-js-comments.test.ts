// The UI build strips comments from every bundled module. These tests pin the cases where a naive
// stripper would corrupt code: comment markers inside strings, template literals and regular expressions,
// division versus regex, and comments whose removal could change automatic semicolon insertion.
import { readdirSync, readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
// @ts-expect-error -- plain .mjs build helper without type declarations
import { stripJsComments } from '../../scripts/strip-js-comments.mjs'

const strip = stripJsComments as (js: string) => string

describe('stripJsComments', () => {
  it('drops whole-line comments with their line and trailing comments after code', () => {
    expect(strip('// header\nconst a = 1 // one\n  /** doc\n   * more */\n  const b = 2\n')).toBe('const a = 1 \n  const b = 2\n')
  })

  it('keeps token boundaries and line breaks where inline block comments were', () => {
    expect(strip('a/* x */b')).toBe('a b')
    expect(strip('return /*\n*/ value')).toBe('return \n value')
    expect(strip('f(/* no args */)')).toBe('f( )')
  })

  it('leaves comment markers inside string literals alone', () => {
    const src = `const u = 'http://example.com' // c\nconst v = "/* not a comment */"\nconst w = 'it\\'s // fine'\n`
    expect(strip(src)).toBe(`const u = 'http://example.com' \nconst v = "/* not a comment */"\nconst w = 'it\\'s // fine'\n`)
  })

  it('leaves template literals, including nested substitutions, alone', () => {
    const src = 'const t = `a // b ${x /* gone */ + `/* keep ${y} */`} c` // tail\n'
    expect(strip(src)).toBe('const t = `a // b ${x   + `/* keep ${y} */`} c` \n')
    expect(strip('const o = `${ {a: 1}.a }` // x')).toBe('const o = `${ {a: 1}.a }` ')
  })

  it('tells regular expressions from division', () => {
    expect(strip('const re = /\\/\\//g // slashes')).toBe('const re = /\\/\\//g ')
    expect(strip('const cls = /[/*]+/ // class')).toBe('const cls = /[/*]+/ ')
    expect(strip('const q = a / b / c // ratio')).toBe('const q = a / b / c ')
    expect(strip('const r = (a) / 2 /* half */ + 1')).toBe('const r = (a) / 2   + 1')
    expect(strip('i++ / 2 // inc')).toBe('i++ / 2 ')
    expect(strip('return /a\\/b/.test(s) // r')).toBe('return /a\\/b/.test(s) ')
    expect(strip('x = y.split(/,/) // split')).toBe('x = y.split(/,/) ')
  })

  it('treats U+2028, U+2029 and CR as line terminators', () => {
    expect(strip('a = 1 // c b = 2')).toBe('a = 1  b = 2')
    expect(strip('a = 1 // c b = 2')).toBe('a = 1  b = 2')
    expect(strip('a = 1 // c\rb = 2')).toBe('a = 1 \rb = 2')
    expect(strip('a = 1 /*   */ ++b')).toBe('a = 1 \n ++b')
  })

  it('throws on unterminated literals instead of guessing', () => {
    expect(() => strip('const s = "open')).toThrow(/string/)
    expect(() => strip('const t = `open')).toThrow(/template/)
    expect(() => strip('/* open')).toThrow(/block comment/)
  })

  it('keeps every UI module valid, smaller and stable', () => {
    const dir = fileURLToPath(new URL('../../src/ui/', import.meta.url))
    const files: string[] = []
    const walk = (d: string): void => {
      for (const entry of readdirSync(d, { withFileTypes: true })) {
        const abs = join(d, entry.name)
        if (entry.isDirectory()) walk(abs)
        else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') && entry.name !== 'bundle.ts') files.push(abs)
      }
    }
    walk(dir)
    expect(files.length).toBeGreaterThan(10)
    for (const file of files) {
      const js = stripTypeScriptTypes(readFileSync(file, 'utf8'), { mode: 'strip' })
      const out = strip(js)
      expect(strip(out), file).toBe(out)
      expect(out.length, file).toBeLessThanOrEqual(js.length)
      const script = out.replace(/^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"][^'"]+['"]\s*;?\s*$/gm, '').replace(/^(\s*)export\s+/gm, '$1')
      expect(() => new vm.Script(script, { filename: file }), file).not.toThrow()
    }
  })
})
