// Unit tests for the pure half of the diff renderer: git unified diff parsing and totals.
// The test environment has no DOM, so dfRenderFile is covered by the build and the browser smoke tests.
import { describe, expect, it } from 'vitest'
import { dfParse, dfStats } from '../../src/ui/review/diff.ts'

const MODIFIED = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 83db48f..bf2a1c3 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,4 +1,5 @@ function head()',
  ' one',
  '-two',
  '+TWO',
  '+extra',
  ' three',
  ' four',
  '@@ -20,3 +21,3 @@',
  ' x',
  '-old',
  '+new',
  ' y',
].join('\n')

describe('dfParse: modified files', () => {
  it('parses hunks with old and new line numbers', () => {
    const files = dfParse(MODIFIED)
    expect(files).toHaveLength(1)
    const file = files[0]!
    expect(file).toMatchObject({ path: 'src/a.ts', oldPath: null, additions: 3, deletions: 2, binary: false, status: 'modified' })
    expect(file.hunks).toHaveLength(2)
    const h1 = file.hunks[0]!
    expect(h1).toMatchObject({ header: '@@ -1,4 +1,5 @@ function head()', oldStart: 1, newStart: 1 })
    expect(h1.lines.map((l) => `${l.kind}:${l.old ?? '-'}:${l.new ?? '-'}:${l.text}`)).toEqual([
      'ctx:1:1:one',
      'del:2:-:two',
      'add:-:2:TWO',
      'add:-:3:extra',
      'ctx:3:4:three',
      'ctx:4:5:four',
    ])
    const h2 = file.hunks[1]!
    expect([h2.oldStart, h2.newStart]).toEqual([20, 21])
    expect(h2.lines.map((l) => [l.kind, l.old, l.new])).toEqual([
      ['ctx', 20, 21],
      ['del', 21, null],
      ['add', null, 22],
      ['ctx', 22, 23],
    ])
  })

  it('defaults omitted hunk counts to one line', () => {
    const files = dfParse('--- a/f\n+++ b/f\n@@ -5 +5 @@\n-a\n+b\n')
    expect(files[0]!.hunks[0]!.lines.map((l) => [l.kind, l.old, l.new, l.text])).toEqual([
      ['del', 5, null, 'a'],
      ['add', null, 5, 'b'],
    ])
  })

  it('parses several files in one patch', () => {
    const second = ['diff --git a/b.txt b/b.txt', '--- a/b.txt', '+++ b/b.txt', '@@ -1 +1 @@', '-x', '+y'].join('\n')
    const files = dfParse(`${MODIFIED}\n${second}\n`)
    expect(files.map((f) => f.path)).toEqual(['src/a.ts', 'b.txt'])
    expect(dfStats(files)).toEqual({ files: 2, additions: 4, deletions: 3 })
  })

  it('keeps content lines that look like file headers inside a hunk', () => {
    const patch = [
      'diff --git a/n.md b/n.md',
      '--- a/n.md',
      '+++ b/n.md',
      '@@ -1,3 +1,3 @@',
      ' keep',
      '--- a/inner.txt',
      '+++ b/inner.txt',
      ' tail',
    ].join('\n')
    const files = dfParse(patch)
    expect(files).toHaveLength(1)
    expect(files[0]!.hunks[0]!.lines).toHaveLength(4)
    expect(files[0]!.additions).toBe(1)
    expect(files[0]!.deletions).toBe(1)
  })

  it('treats a blank line inside a hunk as a context line', () => {
    const patch = ['--- a/f', '+++ b/f', '@@ -1,3 +1,3 @@', ' a', '', '-b', '+c', ''].join('\n')
    const lines = dfParse(patch)[0]!.hunks[0]!.lines
    expect(lines.map((l) => [l.kind, l.text])).toEqual([
      ['ctx', 'a'],
      ['ctx', ''],
      ['del', 'b'],
      ['add', 'c'],
    ])
  })
})

describe('dfParse: file kinds', () => {
  it('parses new files', () => {
    const patch = ['diff --git a/new.txt b/new.txt', 'new file mode 100644', 'index 0000000..e69de29', '--- /dev/null', '+++ b/new.txt', '@@ -0,0 +1,2 @@', '+hello', '+world'].join('\n')
    const file = dfParse(patch)[0]!
    expect(file).toMatchObject({ path: 'new.txt', oldPath: null, status: 'added', additions: 2, deletions: 0 })
    expect(file.hunks[0]!.lines.map((l) => [l.old, l.new])).toEqual([
      [null, 1],
      [null, 2],
    ])
  })

  it('parses an empty new file that has no hunks', () => {
    const file = dfParse('diff --git a/empty b/empty\nnew file mode 100644\nindex 0000000..e69de29\n')[0]!
    expect(file).toMatchObject({ path: 'empty', status: 'added', hunks: [], binary: false })
  })

  it('parses deleted files and keeps the old path', () => {
    const patch = ['diff --git a/gone.txt b/gone.txt', 'deleted file mode 100644', 'index e69de29..0000000', '--- a/gone.txt', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-a', '-b'].join('\n')
    const file = dfParse(patch)[0]!
    expect(file).toMatchObject({ path: 'gone.txt', oldPath: null, status: 'deleted', additions: 0, deletions: 2 })
  })

  it('parses renames with edits and records the similarity', () => {
    const patch = [
      'diff --git a/old/name.ts b/new/name.ts',
      'similarity index 88%',
      'rename from old/name.ts',
      'rename to new/name.ts',
      'index 1111111..2222222 100644',
      '--- a/old/name.ts',
      '+++ b/new/name.ts',
      '@@ -1,2 +1,2 @@',
      ' keep',
      '-a',
      '+b',
    ].join('\n')
    const file = dfParse(patch)[0]!
    expect(file).toMatchObject({ path: 'new/name.ts', oldPath: 'old/name.ts', status: 'renamed', similarity: 88, additions: 1, deletions: 1 })
  })

  it('parses a pure rename without hunks', () => {
    const patch = ['diff --git a/a.txt b/b.txt', 'similarity index 100%', 'rename from a.txt', 'rename to b.txt'].join('\n')
    const file = dfParse(patch)[0]!
    expect(file).toMatchObject({ path: 'b.txt', oldPath: 'a.txt', status: 'renamed', hunks: [], additions: 0, deletions: 0 })
  })

  it('parses binary markers', () => {
    const patch = ['diff --git a/img.png b/img.png', 'index 111..222 100644', 'Binary files a/img.png and b/img.png differ', 'diff --git a/t.txt b/t.txt', '--- a/t.txt', '+++ b/t.txt', '@@ -1 +1 @@', '-a', '+b'].join('\n')
    const files = dfParse(patch)
    expect(files[0]).toMatchObject({ path: 'img.png', binary: true, hunks: [], additions: 0 })
    expect(files[1]).toMatchObject({ path: 't.txt', binary: false, additions: 1 })
  })

  it('skips the body of a GIT binary patch', () => {
    const patch = ['diff --git a/b.bin b/b.bin', 'new file mode 100644', 'index 0000000..abc', 'GIT binary patch', 'literal 12', 'zc$@(+-1 not a hunk', '', 'diff --git a/c.txt b/c.txt', '--- a/c.txt', '+++ b/c.txt', '@@ -1 +1 @@', '-a', '+b'].join('\n')
    const files = dfParse(patch)
    expect(files.map((f) => [f.path, f.binary])).toEqual([
      ['b.bin', true],
      ['c.txt', false],
    ])
  })

  it('records mode-only changes as files without hunks', () => {
    const file = dfParse('diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n')[0]!
    expect(file).toMatchObject({ path: 'run.sh', status: 'modified', hunks: [], additions: 0, deletions: 0 })
  })

  it('decodes quoted paths with escapes and utf-8 octal bytes', () => {
    const patch = ['diff --git "a/caf\\303\\251 \\"x\\".txt" "b/caf\\303\\251 \\"x\\".txt"', '--- "a/caf\\303\\251 \\"x\\".txt"', '+++ "b/caf\\303\\251 \\"x\\".txt"', '@@ -1 +1 @@', '-a', '+b'].join('\n')
    expect(dfParse(patch)[0]!.path).toBe('café "x".txt')
  })

  it('resolves paths with spaces in the git header', () => {
    const file = dfParse('diff --git a/my dir/file name.txt b/my dir/file name.txt\nnew file mode 100644\n')[0]!
    expect(file.path).toBe('my dir/file name.txt')
  })

  it('parses plain unified diffs without git headers, including timestamps', () => {
    const patch = ['--- a/one.txt\t2024-01-01 10:00:00', '+++ b/one.txt\t2024-01-02 10:00:00', '@@ -1 +1 @@', '-a', '+b', '--- a/two.txt', '+++ b/two.txt', '@@ -1 +1,2 @@', ' a', '+c'].join('\n')
    const files = dfParse(patch)
    expect(files.map((f) => [f.path, f.additions, f.deletions])).toEqual([
      ['one.txt', 1, 1],
      ['two.txt', 1, 0],
    ])
  })
})

describe('dfParse: line endings and markers', () => {
  it('flags lines followed by a no-newline marker', () => {
    const patch = ['diff --git a/f b/f', '--- a/f', '+++ b/f', '@@ -1 +1 @@', '-old', '\\ No newline at end of file', '+new', '\\ No newline at end of file'].join('\n')
    const lines = dfParse(patch)[0]!.hunks[0]!.lines
    expect(lines.map((l) => [l.kind, l.noEol === true])).toEqual([
      ['del', true],
      ['add', true],
    ])
  })

  it('accepts a no-newline marker after a hunk whose counts are used up', () => {
    const patch = ['--- a/f', '+++ b/f', '@@ -1 +1 @@', ' same', '\\ No newline at end of file', ''].join('\n')
    const lines = dfParse(patch)[0]!.hunks[0]!.lines
    expect(lines).toHaveLength(1)
    expect(lines[0]!.noEol).toBe(true)
  })

  it('strips carriage returns from CRLF patches', () => {
    const patch = ['diff --git a/w.txt b/w.txt', '--- a/w.txt', '+++ b/w.txt', '@@ -1,2 +1,2 @@', ' keep', '-old', '+new', ''].join('\r\n')
    const file = dfParse(patch)[0]!
    expect(file.path).toBe('w.txt')
    expect(file.hunks[0]!.lines.map((l) => l.text)).toEqual(['keep', 'old', 'new'])
  })

  it('returns an empty list for text that is not a diff', () => {
    expect(dfParse('')).toEqual([])
    expect(dfParse('just some text\nwith lines')).toEqual([])
    expect(dfParse('@@ -1 +1 @@\n-a\n+b')).toEqual([])
  })

  it('survives a truncated hunk', () => {
    const patch = ['diff --git a/a b/a', '--- a/a', '+++ b/a', '@@ -1,10 +1,10 @@', ' a', '-b', 'diff --git a/c b/c', '--- a/c', '+++ b/c', '@@ -1 +1 @@', '-x', '+y'].join('\n')
    const files = dfParse(patch)
    expect(files.map((f) => f.path)).toEqual(['a', 'c'])
    expect(files[0]!.hunks[0]!.lines).toHaveLength(2)
    expect(files[1]!.additions).toBe(1)
  })
})

describe('dfStats', () => {
  it('totals files, additions and deletions', () => {
    expect(dfStats([])).toEqual({ files: 0, additions: 0, deletions: 0 })
    const files = dfParse(MODIFIED)
    expect(dfStats(files)).toEqual({ files: 1, additions: 3, deletions: 2 })
  })
})
