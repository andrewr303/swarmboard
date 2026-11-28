// Unit tests for the pure helpers of the review surface: anchor phrases, selection and line-range anchors,
// the untrusted HTML bridge (message validation, size clamping, pin clipping), stroke fitting and the
// guided-review JSON guard. The test environment has no DOM; the DOM halves are covered by the build.
import { describe, expect, it } from 'vitest'
import {
  anAnchorPhrase,
  anArtifactImageUrl,
  anBridgeMessage,
  anClampSize,
  anClock,
  anLineRange,
  anOneLine,
  anPinPos,
  anSelectionAnchor,
} from '../../src/ui/review/annotate.ts'
import { gdParse, gdReadReviewed, gdReviewedKey } from '../../src/ui/review/guide.ts'
import { imColor, imFitStrokes, imNorm, imRegion, imSimplify } from '../../src/ui/review/imagedraw.ts'
import type { ImPoint } from '../../src/ui/review/imagedraw.ts'

const ART = 'art_ABCDEFGHIJKLMNOPQRSTUV'

describe('anchor phrases', () => {
  it.each([
    [{ type: 'global' }, 'general'],
    [{ type: 'lines', start: 12 }, 'line 12'],
    [{ type: 'lines', start: 12, end: 14, quote: 'retry\nnow' }, 'lines 12-14 "retry now"'],
    [{ type: 'lines', start: 3, end: 5, file: 'src/a.ts', side: 'new' }, 'src/a.ts lines 3-5 (new)'],
    [{ type: 'text', quote: 'hello' }, '"hello"'],
    [{ type: 'element', selector: '#retry-btn', text: 'Retry now' }, 'element #retry-btn ("Retry now")'],
    [{ type: 'point', x: 0.5, y: 0.25 }, 'image point x=50% y=25%'],
    [{ type: 'region', x: 0.45, y: 0.2, w: 0.1, h: 0.08 }, 'image region x=45% y=20% w=10% h=8%'],
    [{ type: 'drawing', strokes: [{ points: [[0.1, 0.2], [0.3, 0.6]] }] }, 'drawing over x=10%-30% y=20%-60%'],
    [{ type: 'time', at: 42 }, 'at 0:42'],
    [{ type: 'time', at: 3725, end: 3730 }, 'at 1:02:05-1:02:10'],
    [{ type: 'node', id: 'A', label: 'Start' }, 'diagram node A ("Start")'],
    [{ type: 'section', index: 0, title: 'Storage' }, 'section 1 "Storage"'],
  ] as const)('%j -> %s', (anchor, phrase) => {
    expect(anAnchorPhrase(anchor)).toBe(phrase)
  })

  it('flattens controls and bidi marks and caps length', () => {
    expect(anOneLine('a\u202eb\nc\u200bd\te')).toBe('ab cd e')
    expect(anOneLine('x'.repeat(50), 10)).toHaveLength(10)
    expect(anClock(-3)).toBe('0:00')
  })
})

describe('selection and line anchors', () => {
  it('maps the enclosing block ranges of a selection to one lines anchor', () => {
    expect(anSelectionAnchor([{ line: 4, end: 6 }, { line: 9, end: 9 }], '  some\n quoted   text ')).toEqual({ type: 'lines', start: 4, end: 9, quote: 'some quoted text' })
    expect(anSelectionAnchor([{ line: 3, end: 3 }], 'x')).toEqual({ type: 'lines', start: 3, quote: 'x' })
  })

  it('rejects empty selections and missing blocks, caps the quote at 500', () => {
    expect(anSelectionAnchor([], 'text')).toBeNull()
    expect(anSelectionAnchor([{ line: 2, end: 2 }], '  \n ')).toBeNull()
    expect(anSelectionAnchor([{ line: 0, end: 0 }, { line: Number.NaN, end: 1 }], 'text')).toBeNull()
    const a = anSelectionAnchor([{ line: 1, end: 1 }], 'q'.repeat(900))
    expect(a?.type === 'lines' && a.quote?.length).toBe(500)
  })

  it('extends a range with shift only on the same file and side', () => {
    expect(anLineRange(null, 'src', 5, true)).toEqual({ start: 5, end: 5 })
    expect(anLineRange({ key: 'src', line: 9 }, 'src', 5, true)).toEqual({ start: 5, end: 9 })
    expect(anLineRange({ key: 'a\u0000new', line: 9 }, 'a\u0000old', 5, true)).toEqual({ start: 5, end: 5 })
    expect(anLineRange({ key: 'src', line: 9 }, 'src', 5, false)).toEqual({ start: 5, end: 5 })
  })

  it('resolves only same-origin artifact image references', () => {
    expect(anArtifactImageUrl(ART)).toBe(`/api/v2/artifacts/${ART}/raw`)
    expect(anArtifactImageUrl(`${ART}@3`)).toBe(`/api/v2/artifacts/${ART}/raw?v=3`)
    expect(anArtifactImageUrl(`/api/v2/artifacts/${ART}/raw?v=2`)).toBe(`/api/v2/artifacts/${ART}/raw?v=2`)
    for (const bad of ['https://evil.example/x.png', '//evil.example/x.png', 'img.png', '/api/board/attachments/x', `${ART}x`, `/api/v2/artifacts/${ART}/raw?v=2&x=1`, 'javascript:alert(1)']) {
      expect(anArtifactImageUrl(bad)).toBeNull()
    }
  })
})

describe('HTML bridge messages are untrusted', () => {
  const pick = { sb: 1, type: 'pick', selector: '#go', tag: 'button', text: 'Go', point: { x: 0.5, y: 0.5 }, rect: { x: 10, y: 20, w: 100, h: 30 }, doc: { w: 800, h: 1200 } }
  it.each([
    [{ sb: 1, type: 'ready', height: 600, width: 800 }],
    [{ sb: 1, type: 'size', height: 1e9, width: 0 }],
    [pick],
    [{ ...pick, text: '', tag: '' }],
    [{ sb: 1, type: 'rects', items: [{ id: 'ann_1', rect: { x: 1, y: 2, w: 3, h: 4 } }, { id: 'd0', rect: null }] }],
  ])('accepts %j', (msg) => {
    expect(anBridgeMessage(msg)).not.toBeNull()
  })

  it.each([
    [null],
    ['{"sb":1,"type":"ready"}'],
    [[1, 2]],
    [{ type: 'ready', height: 1, width: 1 }],
    [{ sb: 2, type: 'ready', height: 1, width: 1 }],
    [{ sb: 1, type: 'mode', comment: true }],
    [{ sb: 1, type: 'ready', height: -1, width: 1 }],
    [{ sb: 1, type: 'size', height: Number.NaN, width: 1 }],
    [{ sb: 1, type: 'size', height: '100', width: 1 }],
    [{ ...pick, selector: '' }],
    [{ ...pick, selector: 's'.repeat(1025) }],
    [{ ...pick, text: 't'.repeat(401) }],
    [{ ...pick, tag: 't'.repeat(41) }],
    [{ ...pick, point: { x: 1.5, y: 0 } }],
    [{ ...pick, point: null }],
    [{ ...pick, rect: { x: 0, y: 0, w: -1, h: 1 } }],
    [{ ...pick, rect: { x: Infinity, y: 0, w: 1, h: 1 } }],
    [{ ...pick, doc: undefined }],
    [{ sb: 1, type: 'rects', items: 'x' }],
    [{ sb: 1, type: 'rects', items: [{ id: '', rect: null }] }],
    [{ sb: 1, type: 'rects', items: [{ id: 'a', rect: { x: 0 } }] }],
    [{ sb: 1, type: 'rects', items: Array.from({ length: 501 }, (_, i) => ({ id: `a${i}`, rect: null })) }],
  ])('rejects %j', (msg) => {
    expect(anBridgeMessage(msg)).toBeNull()
  })

  it('returns only the known fields', () => {
    expect(anBridgeMessage({ ...pick, extra: 'x' })).toEqual({ type: 'pick', selector: '#go', tag: 'button', text: 'Go', point: { x: 0.5, y: 0.5 }, rect: { x: 10, y: 20, w: 100, h: 30 }, doc: { w: 800, h: 1200 } })
  })

  it('clamps reported sizes and keeps the pane height as the minimum', () => {
    const pane = { width: 900, height: 700 }
    expect(anClampSize({ height: 1e9, width: 5000 }, pane)).toEqual({ height: 200000, width: 900 })
    expect(anClampSize({ height: 0, width: 0 }, pane)).toEqual({ height: 700, width: 1 })
    expect(anClampSize({ height: 1500.4, width: 640 }, pane)).toEqual({ height: 1500, width: 640 })
    expect(anClampSize({ height: Number.NaN, width: Number.NaN }, { width: 0, height: 0 })).toEqual({ height: 1, width: 1 })
  })

  it('clips pins to the frame box', () => {
    const box = { w: 800, h: 600 }
    expect(anPinPos({ x: 10, y: 20, w: 100, h: 40 }, { x: 0.5, y: 0.5 }, box)).toEqual({ x: 60, y: 40 })
    expect(anPinPos({ x: 10, y: 20, w: 100, h: 40 }, undefined, box)).toEqual({ x: 10, y: 20 })
    expect(anPinPos({ x: -50, y: 20, w: 10, h: 10 }, undefined, box)).toBeNull()
    expect(anPinPos({ x: 10, y: 5000, w: 10, h: 10 }, undefined, box)).toBeNull()
  })
})

describe('image strokes and regions', () => {
  it('normalizes and clamps coordinates', () => {
    expect(imNorm(50, 25, { w: 200, h: 100 })).toEqual([0.25, 0.25])
    expect(imNorm(-5, 500, { w: 200, h: 100 })).toEqual([0, 1])
    expect(imNorm(5, 5, { w: 0, h: 0 })).toEqual([0, 0])
    expect(imRegion([0.6, 0.2], [0.1, 0.5])).toEqual({ x: 0.1, y: 0.2, w: 0.5, h: 0.3 })
  })

  it('accepts only #rrggbb colours', () => {
    expect(imColor('#12abEF')).toBe('#12abEF')
    for (const bad of ['red', 'red;background:url(https://e.co)', '#fff', 'var(--x)', 12, null]) expect(imColor(bad)).toBe('#ef4444')
  })

  it('simplifies straight runs and keeps corners', () => {
    const line: ImPoint[] = Array.from({ length: 50 }, (_, i) => [i / 49, 0.5])
    expect(imSimplify(line, 0.001)).toEqual([[0, 0.5], [1, 0.5]])
    const corner: ImPoint[] = [[0, 0], [0.25, 0], [0.5, 0], [0.5, 0.25], [0.5, 0.5]]
    expect(imSimplify(corner, 0.01)).toEqual([[0, 0], [0.5, 0], [0.5, 0.5]])
  })

  it('fits many dense strokes under the anchor caps', () => {
    const wiggle = (k: number): ImPoint[] => Array.from({ length: 3000 }, (_, i) => [i / 2999, 0.5 + 0.4 * Math.sin((i + k) / 3)])
    const strokes = Array.from({ length: 60 }, (_, k) => wiggle(k))
    const fit = imFitStrokes(strokes)
    expect(fit.length).toBe(40)
    expect(fit.reduce((n, s) => n + s.points.length, 0)).toBeLessThanOrEqual(2000)
    expect(JSON.stringify({ type: 'drawing', strokes: fit, color: '#ef4444' }).length).toBeLessThan(16 * 1024)
    for (const s of fit) {
      expect(s.points.length).toBeGreaterThanOrEqual(2)
      for (const [x, y] of s.points) expect(x >= 0 && x <= 1 && y >= 0 && y <= 1).toBe(true)
    }
  })

  it('keeps a single tap as a two-point stroke and drops empty strokes', () => {
    expect(imFitStrokes([[[0.2, 0.3]], []])).toEqual([{ points: [[0.2, 0.3], [0.2, 0.3]] }])
  })
})

describe('guided review JSON guard', () => {
  const patch = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y\n'
  const good = {
    kind: 'swarmboard-review',
    version: 1,
    title: 'Retry plan',
    intent: 'Why',
    sections: [{ title: 'Core', summary: '**bold**', files: [{ path: 'a.ts', summary: 'one', notes: [{ start: 1, text: 'n' }, { start: 0, text: 'bad' }, { start: 2, text: 5 }] }, { nope: 1 }] }],
    patch,
  }

  it('parses a valid guide and skips malformed files and notes', () => {
    const g = gdParse(JSON.stringify(good))
    expect(g?.title).toBe('Retry plan')
    expect(g?.sections[0]?.files).toEqual([{ path: 'a.ts', summary: 'one', notes: [{ start: 1, text: 'n' }] }])
    expect(g?.patch).toBe(patch)
  })

  it.each([
    ['not json'],
    ['null'],
    ['[]'],
    [JSON.stringify({ ...good, kind: 'other' })],
    [JSON.stringify({ ...good, version: 2 })],
    [JSON.stringify({ ...good, sections: [] })],
    [JSON.stringify({ ...good, sections: 'x' })],
    [JSON.stringify({ ...good, sections: [{ summary: 'no title' }] })],
    [JSON.stringify({ ...good, patch: 42 })],
  ])('rejects %s', (raw) => {
    expect(gdParse(raw)).toBeNull()
  })

  it('reads stored Reviewed flags defensively', () => {
    expect(gdReviewedKey(ART, 2)).toBe(`sb-reviewed:${ART}:v2`)
    expect(gdReadReviewed('[true,false,"yes",true]', 3)).toEqual([true, false, false])
    expect(gdReadReviewed('{bad', 2)).toEqual([false, false])
    expect(gdReadReviewed(null, 1)).toEqual([false])
    expect(gdReadReviewed('{"0":true}', 1)).toEqual([false])
  })
})
