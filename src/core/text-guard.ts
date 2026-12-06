/**
 * Normalizes CRLF, CR, NEL (U+0085), Line Separator (U+2028), and Paragraph Separator (U+2029)
 * to LF (`\n`).
 */
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n|[\r\u0085\u2028\u2029]/g, '\n')
}

// Strips zero-width characters, bidirectional controls, invisible formatting characters,
// Unicode tag smuggling characters, variation selectors supplement, and C0/C1 control
// characters while keeping LF (`\n`) and TAB (`\t`).
const INVISIBLE_AND_CONTROL_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu

/**
 * Strips invisible formatting characters, bidi overrides, Unicode tag smuggling codepoints,
 * and non-whitespace control characters while preserving `\n` and `\t`.
 */
export function stripInvisibleAndControl(text: string): string {
  return text.replace(INVISIBLE_AND_CONTROL_RE, '')
}

/**
 * Cleans user/agent text by normalizing line endings, stripping invisible/bidi/control
 * characters, collapsing runs of more than 2 consecutive blank lines to 2 blank lines,
 * and trimming leading/trailing whitespace.
 */
export function cleanText(text: string): string {
  return stripInvisibleAndControl(normalizeLineEndings(text))
    .replace(/\n(?:[ \t]*\n){3,}/g, '\n\n\n')
    .trim()
}
