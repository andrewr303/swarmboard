// Unit tests for the pure half of the Markdown renderer: block parsing with source line ranges and the inline tokenizer.
// The test environment has no DOM, so mdRender / mdRenderSource are covered by the build and the browser smoke tests.
import { describe, expect, it } from 'vitest'
import { mdInline, mdParse } from '../../src/ui/review/markdown.ts'
import type { MdBlock, MdInline } from '../../src/ui/review/markdown.ts'

function ranges(blocks: readonly MdBlock[]): string[] {
  return blocks.map((b) => `${b.kind}:${b.line}-${b.end}`)
}

function plain(tokens: readonly MdInline[]): string {
  let out = ''
  for (const t of tokens) {
    if (t.t === 'text' || t.t === 'code') out += t.v
    else if (t.t === 'br') out += '\n'
    else if (t.t === 'image') out += t.alt
    else out += plain(t.c)
  }
  return out
}

describe('mdParse: block line ranges', () => {
  it('returns no blocks for empty or blank input', () => {
    expect(mdParse('')).toEqual([])
    expect(mdParse('\n  \n\t\n')).toEqual([])
  })

  it('numbers headings, paragraphs and rules from 1', () => {
    const src = ['# Title', '', 'First line', 'second line', '', '---', '', '## Sub ##'].join('\n')
    const blocks = mdParse(src)
    expect(ranges(blocks)).toEqual(['heading:1-1', 'paragraph:3-4', 'hr:6-6', 'heading:8-8'])
    expect(blocks[0]).toMatchObject({ level: 1, text: 'Title' })
    expect(blocks[1]!.text).toBe('First line\nsecond line')
    expect(blocks[3]).toMatchObject({ level: 2, text: 'Sub' })
  })

  it('does not treat a hash without a space as a heading', () => {
    const blocks = mdParse('#hashtag is text')
    expect(blocks).toHaveLength(1)
    expect(blocks[0]!.kind).toBe('paragraph')
  })

  it('parses setext headings over both of their lines', () => {
    const blocks = mdParse('Title\n=====\n\nSub\n---\ntext')
    expect(ranges(blocks)).toEqual(['heading:1-2', 'heading:4-5', 'paragraph:6-6'])
    expect(blocks[0]).toMatchObject({ level: 1, text: 'Title' })
    expect(blocks[1]).toMatchObject({ level: 2, text: 'Sub' })
  })

  it('handles CRLF line endings and a leading BOM', () => {
    const blocks = mdParse('﻿# One\r\n\r\ntext\r\nmore\r\n')
    expect(ranges(blocks)).toEqual(['heading:1-1', 'paragraph:3-4'])
    expect(blocks[1]!.text).toBe('text\nmore')
  })

  it('keeps fenced code with its info string and real source line ranges', () => {
    const src = ['intro', '', '```ts title="x"', 'const a = 1', '', '# not a heading', '```', 'after'].join('\n')
    const blocks = mdParse(src)
    expect(ranges(blocks)).toEqual(['paragraph:1-1', 'code:3-7', 'paragraph:8-8'])
    const code = blocks[1]!
    expect(code.lang).toBe('ts')
    expect(code.text).toBe('const a = 1\n\n# not a heading')
    expect(code.lines).toEqual(['const a = 1', '', '# not a heading'])
  })

  it('supports tilde fences, longer closing fences and fences without a language', () => {
    const blocks = mdParse('~~~\nplain\n~~~~~\n\n````md\n```\ninner\n```\n````')
    expect(ranges(blocks)).toEqual(['code:1-3', 'code:5-9'])
    expect(blocks[0]!.lang).toBeUndefined()
    expect(blocks[1]).toMatchObject({ lang: 'md', text: '```\ninner\n```' })
  })

  it('runs an unclosed fence to the end of the document', () => {
    const blocks = mdParse('text\n\n```mermaid\ngraph TD\nA-->B')
    expect(ranges(blocks)).toEqual(['paragraph:1-1', 'code:3-5'])
    expect(blocks[1]!.lang).toBe('mermaid')
    expect(blocks[1]!.lines).toEqual(['graph TD', 'A-->B'])
  })

  it('does not open a backtick fence whose info string contains a backtick', () => {
    const blocks = mdParse('```a`b\ntext')
    expect(blocks[0]!.kind).toBe('paragraph')
  })

  it('parses block quotes with nested blocks at absolute line numbers', () => {
    const src = ['> # Quoted', '> body', '> - item', 'lazy', '', 'after'].join('\n')
    const blocks = mdParse(src)
    expect(ranges(blocks)).toEqual(['quote:1-4', 'paragraph:6-6'])
    const inner = blocks[0]!.children!
    expect(ranges(inner)).toEqual(['heading:1-1', 'paragraph:2-2', 'list:3-4'])
  })

  it('nests quotes inside quotes', () => {
    const blocks = mdParse('> a\n>\n> > b')
    expect(blocks).toHaveLength(1)
    const inner = blocks[0]!.children!
    expect(ranges(inner)).toEqual(['paragraph:1-1', 'quote:3-3'])
    expect(inner[1]!.children![0]).toMatchObject({ kind: 'paragraph', text: 'b', line: 3 })
  })

  it('parses a table with alignment, escaped pipes and short rows', () => {
    const src = ['| Name | Qty | Note |', '| :--- | ---: | :---: |', '| a | 1 | x \\| y |', '| b | 2 |', '', 'after'].join('\n')
    const blocks = mdParse(src)
    expect(ranges(blocks)).toEqual(['table:1-4', 'paragraph:6-6'])
    const table = blocks[0]!.table!
    expect(table.head).toEqual(['Name', 'Qty', 'Note'])
    expect(table.align).toEqual(['left', 'right', 'center'])
    expect(table.rows).toEqual([
      { line: 3, cells: ['a', '1', 'x | y'] },
      { line: 4, cells: ['b', '2', ''] },
    ])
  })

  it('needs a delimiter row with the same number of cells to start a table', () => {
    expect(mdParse('| a | b |\n| - |')[0]!.kind).toBe('paragraph')
    expect(mdParse('a | b')[0]!.kind).toBe('paragraph')
  })

  it('splits a paragraph when a table header follows its text', () => {
    const blocks = mdParse('intro\n| a | b |\n|---|---|\n| 1 | 2 |')
    expect(ranges(blocks)).toEqual(['paragraph:1-1', 'table:2-4'])
  })

  it('ends a paragraph at a heading, fence, rule, quote or list (a line after a quote is lazy)', () => {
    const src = ['p1', '# h', 'p2', '```', 'c', '```', 'p3', '***', 'p4', '> q', 'p5', '- l'].join('\n')
    expect(ranges(mdParse(src))).toEqual([
      'paragraph:1-1',
      'heading:2-2',
      'paragraph:3-3',
      'code:4-6',
      'paragraph:7-7',
      'hr:8-8',
      'paragraph:9-9',
      'quote:10-11',
      'list:12-12',
    ])
  })
})

describe('mdParse: lists', () => {
  it('parses a flat bullet list with a range per item', () => {
    const blocks = mdParse('- one\n- two\n- three\n\npara')
    expect(ranges(blocks)).toEqual(['list:1-3', 'paragraph:5-5'])
    const list = blocks[0]!.list!
    expect(list.ordered).toBe(false)
    expect(list.loose).toBe(false)
    expect(list.items.map((i) => `${i.line}-${i.end}`)).toEqual(['1-1', '2-2', '3-3'])
    expect(list.items[1]!.blocks[0]).toMatchObject({ kind: 'paragraph', text: 'two', line: 2 })
  })

  it('parses nested lists with absolute line ranges', () => {
    const src = ['- a', '  - a1', '  - a2', '    - a2x', '- b'].join('\n')
    const blocks = mdParse(src)
    expect(ranges(blocks)).toEqual(['list:1-5'])
    const top = blocks[0]!.list!
    expect(top.items.map((i) => `${i.line}-${i.end}`)).toEqual(['1-4', '5-5'])
    const nested = top.items[0]!.blocks[1]!
    expect(nested).toMatchObject({ kind: 'list', line: 2, end: 4 })
    expect(nested.list!.items.map((i) => `${i.line}-${i.end}`)).toEqual(['2-2', '3-4'])
    const deep = nested.list!.items[1]!.blocks[1]!
    expect(deep).toMatchObject({ kind: 'list', line: 4, end: 4 })
    expect(deep.list!.items[0]!.blocks[0]!.text).toBe('a2x')
  })

  it('numbers ordered lists from their first number and nests under them', () => {
    const blocks = mdParse('3. three\n4. four\n   - sub\n5. five')
    const list = blocks[0]!.list!
    expect(list.ordered).toBe(true)
    expect(list.start).toBe(3)
    expect(list.items).toHaveLength(3)
    expect(list.items[1]!.blocks[1]!.kind).toBe('list')
  })

  it('treats under-indented nested markers as nested', () => {
    const blocks = mdParse('1. a\n  - b\n2. c')
    const list = blocks[0]!.list!
    expect(list.items).toHaveLength(2)
    expect(list.items[0]!.blocks[1]!.kind).toBe('list')
  })

  it('reads task list markers', () => {
    const blocks = mdParse('- [ ] todo\n- [x] done\n- [X] DONE\n- plain [x] not a task')
    const items = blocks[0]!.list!.items
    expect(items.map((i) => i.checked)).toEqual([false, true, true, null])
    expect(items[0]!.blocks[0]!.text).toBe('todo')
  })

  it('marks lists with blank lines between items as loose', () => {
    const blocks = mdParse('- a\n\n- b')
    expect(blocks[0]!.list!.loose).toBe(true)
    expect(blocks[0]!.list!.items).toHaveLength(2)
  })

  it('keeps a fenced block inside an item with real line numbers', () => {
    const src = ['- step', '  ```sh', '  npm test', '  ```', '- next'].join('\n')
    const item = mdParse(src)[0]!.list!.items[0]!
    expect(item.end).toBe(4)
    const code = item.blocks[1]!
    expect(code).toMatchObject({ kind: 'code', line: 2, end: 4, lang: 'sh', text: 'npm test' })
  })

  it('treats lazy continuation lines as part of the item paragraph', () => {
    const blocks = mdParse('- one\ncontinued\n- two')
    const items = blocks[0]!.list!.items
    expect(items[0]!.blocks[0]!.text).toBe('one\ncontinued')
    expect(items[0]!.end).toBe(2)
  })

  it('starts a new list when the marker type changes and ends it at other blocks', () => {
    expect(ranges(mdParse('- a\n1. b'))).toEqual(['list:1-1', 'list:2-2'])
    expect(ranges(mdParse('- a\n\ntext'))).toEqual(['list:1-1', 'paragraph:3-3'])
  })

  it('does not read a rule as a list item', () => {
    expect(ranges(mdParse('* * *\n- - -'))).toEqual(['hr:1-1', 'hr:2-2'])
  })

  it('does not let a mid-paragraph number start an ordered list', () => {
    expect(ranges(mdParse('text\n2. not a list'))).toEqual(['paragraph:1-2'])
  })

  it('stops nesting at a bounded depth instead of recursing forever', () => {
    const deep = `${'> '.repeat(40)}deep`
    const blocks = mdParse(deep)
    expect(blocks).toHaveLength(1)
    let depth = 0
    let cur: MdBlock | undefined = blocks[0]
    while (cur !== undefined && cur.kind === 'quote') {
      depth += 1
      cur = cur.children?.[0]
    }
    expect(depth).toBeLessThanOrEqual(13)
  })
})

describe('mdInline: tokens', () => {
  it('returns plain text as one token', () => {
    expect(mdInline('hello world')).toEqual([{ t: 'text', v: 'hello world' }])
    expect(mdInline('')).toEqual([])
  })

  it('parses strong, emphasis and strikethrough', () => {
    expect(mdInline('a **b** *c* _d_ __e__ ~~f~~')).toEqual([
      { t: 'text', v: 'a ' },
      { t: 'strong', c: [{ t: 'text', v: 'b' }] },
      { t: 'text', v: ' ' },
      { t: 'em', c: [{ t: 'text', v: 'c' }] },
      { t: 'text', v: ' ' },
      { t: 'em', c: [{ t: 'text', v: 'd' }] },
      { t: 'text', v: ' ' },
      { t: 'strong', c: [{ t: 'text', v: 'e' }] },
      { t: 'text', v: ' ' },
      { t: 'del', c: [{ t: 'text', v: 'f' }] },
    ])
  })

  it('nests strong inside emphasis for triple markers', () => {
    expect(mdInline('***both***')).toEqual([{ t: 'em', c: [{ t: 'strong', c: [{ t: 'text', v: 'both' }] }] }])
  })

  it('does not emphasise inside words for underscores or around spaces', () => {
    expect(plain(mdInline('snake_case_name'))).toBe('snake_case_name')
    expect(mdInline('snake_case_name')).toEqual([{ t: 'text', v: 'snake_case_name' }])
    expect(mdInline('2 * 3 * 4')).toEqual([{ t: 'text', v: '2 * 3 * 4' }])
    expect(mdInline('**unclosed')).toEqual([{ t: 'text', v: '**unclosed' }])
  })

  it('parses inline code and keeps its content literal', () => {
    expect(mdInline('use `a **b** <i>` now')).toEqual([
      { t: 'text', v: 'use ' },
      { t: 'code', v: 'a **b** <i>' },
      { t: 'text', v: ' now' },
    ])
    expect(mdInline('`` a ` b ``')).toEqual([{ t: 'code', v: 'a ` b' }])
    expect(mdInline('lone ` tick')).toEqual([{ t: 'text', v: 'lone ` tick' }])
  })

  it('parses http and https links with titles and formatted labels', () => {
    expect(mdInline('[docs](https://example.com/a "Title")')).toEqual([
      { t: 'link', href: 'https://example.com/a', title: 'Title', c: [{ t: 'text', v: 'docs' }] },
    ])
    expect(mdInline('[**bold** link](http://example.com)')).toEqual([
      { t: 'link', href: 'http://example.com', title: null, c: [{ t: 'strong', c: [{ t: 'text', v: 'bold' }] }, { t: 'text', v: ' link' }] },
    ])
    expect(mdInline('[a](<https://example.com/x y>)')[0]).toMatchObject({ t: 'link', href: 'https://example.com/x y' })
    expect(mdInline('[wiki](https://en.wikipedia.org/wiki/A_(b))')[0]).toMatchObject({ href: 'https://en.wikipedia.org/wiki/A_(b)' })
  })

  it('drops unsafe and non-http links but keeps the label', () => {
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<b>x</b>', 'vbscript:x', 'file:///etc/passwd', '/relative/path', '#anchor', 'mailto:a@b.c', '']) {
      const tokens = mdInline(`[click](${bad})`)
      expect(tokens.some((t) => t.t === 'link')).toBe(false)
      expect(plain(tokens)).toBe('click')
    }
  })

  it('keeps unsafe autolinks as literal text', () => {
    const tokens = mdInline('see <javascript:alert(1)> here')
    expect(tokens.some((t) => t.t === 'link')).toBe(false)
    expect(plain(tokens)).toBe('see <javascript:alert(1)> here')
  })

  it('parses autolinks and bare URLs, trimming trailing punctuation', () => {
    expect(mdInline('<https://example.com/a>')).toEqual([
      { t: 'link', href: 'https://example.com/a', title: null, c: [{ t: 'text', v: 'https://example.com/a' }] },
    ])
    const bare = mdInline('go to https://example.com/x, then (see https://example.com/y).')
    const links = bare.filter((t) => t.t === 'link')
    expect(links.map((l) => (l.t === 'link' ? l.href : ''))).toEqual(['https://example.com/x', 'https://example.com/y'])
    expect(plain(bare)).toBe('go to https://example.com/x, then (see https://example.com/y).')
  })

  it('does not link inside link labels or inside code', () => {
    const tokens = mdInline('[see https://inner.example](https://outer.example)')
    expect(tokens).toHaveLength(1)
    const link = tokens[0]!
    expect(link.t === 'link' && link.href).toBe('https://outer.example')
    expect(link.t === 'link' && link.c.some((c) => c.t === 'link')).toBe(false)
    expect(mdInline('`https://example.com`')).toEqual([{ t: 'code', v: 'https://example.com' }])
  })

  it('tokenizes images and leaves the reference for the renderer to resolve', () => {
    expect(mdInline('![a **cat**](cat.png "Cat")')).toEqual([{ t: 'image', ref: 'cat.png', alt: 'a cat', title: 'Cat' }])
    expect(mdInline('![remote](https://tracker.example/p.png)')).toEqual([
      { t: 'image', ref: 'https://tracker.example/p.png', alt: 'remote', title: null },
    ])
    expect(plain(mdInline('literal ![ not an image'))).toBe('literal ![ not an image')
  })

  it('produces hard breaks from two trailing spaces or a backslash', () => {
    expect(mdInline('a  \nb')).toEqual([{ t: 'text', v: 'a' }, { t: 'br' }, { t: 'text', v: 'b' }])
    expect(mdInline('a\\\nb')).toEqual([{ t: 'text', v: 'a' }, { t: 'br' }, { t: 'text', v: 'b' }])
    expect(mdInline('a\nb')).toEqual([{ t: 'text', v: 'a\nb' }])
  })

  it('honours backslash escapes', () => {
    expect(mdInline('\\*not em\\* \\[x\\]\\(y\\)')).toEqual([{ t: 'text', v: '*not em* [x](y)' }])
    expect(mdInline('back\\slash')).toEqual([{ t: 'text', v: 'back\\slash' }])
  })

  it('keeps raw HTML as literal text', () => {
    const tokens = mdInline('<script>alert(1)</script> <img src=x onerror=y> <b>bold</b>')
    expect(tokens.every((t) => t.t === 'text')).toBe(true)
    expect(plain(tokens)).toBe('<script>alert(1)</script> <img src=x onerror=y> <b>bold</b>')
  })

  it('does not blow up on adversarial input', () => {
    const started = Date.now()
    expect(plain(mdInline('['.repeat(5000)))).toBe('['.repeat(5000))
    expect(mdInline('`'.repeat(3000) + ' `a'.repeat(3000)).length).toBeGreaterThan(0)
    expect(plain(mdInline('*a '.repeat(5000))).length).toBeGreaterThan(0)
    expect(mdInline('x'.repeat(100000))).toEqual([{ t: 'text', v: 'x'.repeat(100000) }])
    expect(Date.now() - started).toBeLessThan(5000)
  })
})
