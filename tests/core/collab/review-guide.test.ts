import { describe, expect, it } from 'vitest'
import {
  parsePatchFiles,
  renderPatchText,
  renderReviewText,
  REVIEW_KIND,
  REVIEW_PATCH_MAX_BYTES,
  validateReviewGuide,
} from '../../../src/core/collab/review-guide.ts'

const PATCH = [
  'diff --git a/src/export-writer.ts b/src/export-writer.ts',
  'index 1111111..2222222 100644',
  '--- a/src/export-writer.ts',
  '+++ b/src/export-writer.ts',
  '@@ -1,5 +1,7 @@',
  ' export async function writeExport(db, out) {',
  '-  const rows = await db.all(SQL)',
  '-  await write(out, rows.join("\\n"))',
  '+  const cursor = db.query(SQL).iterate()',
  '+  let batch = []',
  '+  for (const row of cursor) batch.push(row)',
  '+  await flush(out, batch)',
  ' }',
  ' ',
  '@@ -20,3 +22,4 @@ function helper() {',
  '   return 1',
  ' }',
  '+// trailing',
  ' ',
  'diff --git a/src/new-file.ts b/src/new-file.ts',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/src/new-file.ts',
  '@@ -0,0 +1,2 @@',
  '+export const A = 1',
  '+export const B = 2',
  'diff --git a/src/old.ts b/src/renamed.ts',
  'similarity index 90%',
  'rename from src/old.ts',
  'rename to src/renamed.ts',
  '--- a/src/old.ts',
  '+++ b/src/renamed.ts',
  '@@ -3,2 +3,2 @@',
  '-const x = 1',
  '+const x = 2',
  ' const y = 3',
  'diff --git a/assets/logo.png b/assets/logo.png',
  'index 4444444..5555555 100644',
  'Binary files a/assets/logo.png and b/assets/logo.png differ',
  'diff --git a/src/gone.ts b/src/gone.ts',
  'deleted file mode 100644',
  'index 6666666..0000000',
  '--- a/src/gone.ts',
  '+++ /dev/null',
  '@@ -1,2 +0,0 @@',
  '-const gone = true',
  '-export default gone',
  '\\ No newline at end of file',
  '',
].join('\n')

function guide(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: REVIEW_KIND,
    version: 1,
    title: 'Stream ledger exports',
    intent: 'Memory stays flat.',
    sections: [
      {
        title: 'The streaming writer',
        summary: 'Replaces the in-memory array with a cursor loop.',
        files: [{ path: 'src/export-writer.ts', summary: 'cursor loop', notes: [{ start: 2, end: 5, side: 'new', text: 'the loop' }] }],
      },
      { title: 'Housekeeping', summary: 'New constants and a rename.', files: [{ path: 'src/new-file.ts' }, { path: 'src/renamed.ts' }] },
    ],
    patch: PATCH,
    ...over,
  }
}

describe('parsePatchFiles', () => {
  const files = parsePatchFiles(PATCH)
  it('finds every file with its status and counts', () => {
    expect(files.map((f) => [f.path, f.status, f.additions, f.deletions, f.binary])).toEqual([
      ['src/export-writer.ts', 'modified', 5, 2, false],
      ['src/new-file.ts', 'added', 2, 0, false],
      ['src/renamed.ts', 'renamed', 1, 1, false],
      ['assets/logo.png', 'modified', 0, 0, true],
      ['src/gone.ts', 'deleted', 0, 2, false],
    ])
    expect(files[2]!.oldPath).toBe('src/old.ts')
  })
  it('numbers hunk lines on both sides', () => {
    const first = files[0]!
    expect(first.hunks).toHaveLength(2)
    const lines = first.hunks[0]!.lines
    expect(lines[0]).toMatchObject({ kind: 'ctx', old: 1, new: 1 })
    expect(lines[1]).toMatchObject({ kind: 'del', old: 2, new: null })
    expect(lines[3]).toMatchObject({ kind: 'add', old: null, new: 2 })
    expect(first.hunks[1]!.newStart).toBe(22)
    expect(first.hunks[1]!.lines.at(-2)).toMatchObject({ kind: 'add', new: 24 })
  })
  it('ignores the no-newline marker and survives CRLF and junk', () => {
    expect(files[4]!.hunks[0]!.lines).toHaveLength(2)
    expect(parsePatchFiles(PATCH.replace(/\n/g, '\r\n')).map((f) => f.path)).toEqual(files.map((f) => f.path))
    expect(parsePatchFiles('')).toEqual([])
    expect(parsePatchFiles('not a diff at all')).toEqual([])
  })
})

describe('validateReviewGuide', () => {
  it('accepts a good guide and reports stats with unplaced files', () => {
    const res = validateReviewGuide(guide())
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.stats).toEqual({ sections: 2, files: 5, additions: 8, deletions: 5, unplaced: ['assets/logo.png', 'src/gone.ts'] })
    expect(res.guide.sections[0]!.files[0]!.path).toBe('src/export-writer.ts')
  })
  it('never throws on junk', () => {
    for (const junk of [null, undefined, 3, 'x', [], {}, { kind: REVIEW_KIND }]) {
      const res = validateReviewGuide(junk)
      expect(res.ok).toBe(false)
    }
  })
  it('names a file that is not in the patch and lists the files that are', () => {
    const res = validateReviewGuide(guide({ sections: [{ title: 'A', summary: 's', files: [{ path: 'src/missing.ts' }] }] }))
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.problems.join('\n')).toContain('src/missing.ts')
    expect(res.problems.join('\n')).toContain('src/export-writer.ts')
  })
  it('refuses a file placed twice', () => {
    const res = validateReviewGuide(
      guide({
        sections: [
          { title: 'A', summary: 's', files: [{ path: 'src/new-file.ts' }] },
          { title: 'B', summary: 's', files: [{ path: 'src/new-file.ts' }] },
        ],
      }),
    )
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.problems.join('\n')).toMatch(/src\/new-file\.ts is placed twice/)
  })
  it('refuses an empty section, zero sections and too many sections', () => {
    expect(validateReviewGuide(guide({ sections: [] })).ok).toBe(false)
    expect(validateReviewGuide(guide({ sections: [{ title: 'A', summary: 's', files: [] }] })).ok).toBe(false)
    const many = Array.from({ length: 13 }, (_, i) => ({ title: `S${i}`, summary: 's', files: [{ path: 'src/new-file.ts' }] }))
    expect(validateReviewGuide(guide({ sections: many })).ok).toBe(false)
  })
  it('refuses a note whose range is not inside one hunk on its side', () => {
    const bad = guide({
      sections: [{ title: 'A', summary: 's', files: [{ path: 'src/export-writer.ts', notes: [{ start: 5, end: 23, side: 'new', text: 'spans two hunks' }] }] }],
    })
    const res = validateReviewGuide(bad)
    expect(res.ok).toBe(false)
    const oldSide = guide({
      sections: [{ title: 'A', summary: 's', files: [{ path: 'src/export-writer.ts', notes: [{ start: 2, end: 3, side: 'old', text: 'the removed lines' }] }] }],
    })
    expect(validateReviewGuide(oldSide).ok).toBe(true)
  })
  it('refuses an oversize patch and names the limit', () => {
    const res = validateReviewGuide(guide({ patch: PATCH + '\n' + '+x\n'.repeat(REVIEW_PATCH_MAX_BYTES / 3 + 10) }))
    expect(res.ok).toBe(false)
    if (res.ok) return
    expect(res.problems.join('\n')).toMatch(/2 MiB|2097152|limit/i)
  })
})

describe('rendered text for agents', () => {
  it('renders a patch with old|new gutters', () => {
    const text = renderPatchText(parsePatchFiles(PATCH), 100_000)
    expect(text).toContain('src/export-writer.ts')
    expect(text).toMatch(/2\s*\|\s*\s-\s+const rows = await db\.all\(SQL\)|2\s*\|\s+\|?\s*-/)
    expect(text).toContain('const cursor = db.query(SQL).iterate()')
    expect(text.length).toBeLessThanOrEqual(100_000)
  })
  it('renders a guide section by section and always fits the cap', () => {
    const res = validateReviewGuide(guide())
    expect(res.ok).toBe(true)
    if (!res.ok) return
    const text = renderReviewText(res.guide, 100_000)
    expect(text).toContain('Stream ledger exports')
    expect(text.indexOf('## 1. The streaming writer')).toBeLessThan(text.indexOf('## 2. Housekeeping'))
    expect(text).toContain('## Everything else')
    expect(text).toContain('note (new 2-5): the loop')
    for (const cap of [2000, 600, 200]) expect(renderReviewText(res.guide, cap).length).toBeLessThanOrEqual(cap)
  })
})
