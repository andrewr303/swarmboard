import { describe, expect, it } from 'vitest'
import {
  atEditedNote,
  atHeading,
  atKindGlyph,
  atKindLabel,
  atReviewStatsLine,
  atTargetFor,
  atTileMeta,
  atTileName,
} from '../../src/ui/components/attachments.ts'
import type { ArtifactKind } from '../../src/ui/types.ts'

describe('attachment helpers', () => {
  it('labels every kind', () => {
    const kinds: ArtifactKind[] = ['markdown', 'html', 'mermaid', 'graphviz', 'image', 'video', 'audio', 'code', 'text', 'diff', 'review', 'pdf', 'file']
    for (const k of kinds) {
      expect(atKindLabel(k)).not.toBe(k)
      expect(atKindGlyph(k).length).toBeGreaterThan(0)
    }
    expect(atKindLabel('review')).toBe('Guided review')
    expect(atKindLabel('markdown')).toBe('Markdown')
    expect(atKindLabel('html')).toBe('HTML')
  })

  it('writes the tile meta and name', () => {
    expect(atTileMeta({ kind: 'markdown', annotations: 2 })).toBe('Markdown, 2 annotations')
    expect(atTileMeta({ kind: 'markdown', annotations: 1 })).toBe('Markdown, 1 annotation')
    expect(atTileMeta({ kind: 'image', annotations: 0 })).toBe('Image')
    expect(atTileName({ kind: 'review', name: 'x.review.json', title: 'Retry rework' })).toBe('review: Retry rework')
    expect(atTileName({ kind: 'review', name: 'x.review.json', title: null })).toBe('review: x.review.json')
    expect(atTileName({ kind: 'html', name: 'proto.html', title: 'Proto' })).toBe('proto.html')
  })

  it('writes review stats with a real minus sign', () => {
    expect(atReviewStatsLine({ sections: 4, files: 6, additions: 212, deletions: 38 })).toBe('4 sections, 6 files, +212 −38')
    expect(atReviewStatsLine({ sections: 1, files: 1, additions: 0, deletions: 0 })).toBe('1 section, 1 file, +0 −0')
  })

  it('counts attachments and notes edits since sent', () => {
    expect(atHeading(1)).toBe('1 attachment')
    expect(atHeading(2)).toBe('2 attachments')
    expect(atEditedNote({ editedSinceSent: false, version: 1, headVersion: 1 })).toBeNull()
    expect(atEditedNote({ editedSinceSent: true, version: 2, headVersion: 4 })).toBe('Edited since sent: v2 sent, v4 is latest')
  })

  it('targets the draft for the message that carries the artifact', () => {
    expect(atTargetFor({ id: '40', thread: '30', channel: 'repos/x/dev' })).toEqual({ re: '40', root: '30', channel: 'repos/x/dev' })
    expect(atTargetFor({ id: '40', thread: '', channel: 'c' }).root).toBe('40')
  })
})
