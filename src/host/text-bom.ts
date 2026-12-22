// Pure helpers for text that may start with a UTF-8 byte order mark (U+FEFF once decoded). Windows PowerShell 5.1 and older
// Notepad write one on `Set-Content -Encoding UTF8` / `Out-File -Encoding utf8`. No fs and no platform checks live here:
// callers decide whether to apply them (the setup integrator does so on win32 only).

const BOM = '\uFEFF'

/** Splits one leading U+FEFF off `text`. `bom` is '' when there is none, so `bom + body === text` always holds. */
export function splitBom(text: string): { bom: string; body: string } {
  return text.startsWith(BOM) ? { bom: BOM, body: text.slice(1) } : { bom: '', body: text }
}

/** Puts a BOM from `splitBom` back at the very start of `body`. An empty `bom` returns `body` unchanged. */
export function joinBom(bom: string, body: string): string {
  return bom + body
}

/** `JSON.parse` that first strips one leading U+FEFF. Throws the parser's own SyntaxError on bad JSON. */
export function parseJsonTolerant(text: string): unknown {
  return JSON.parse(splitBom(text).body)
}
