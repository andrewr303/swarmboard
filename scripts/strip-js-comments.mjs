// Comment stripper for the UI bundle (scripts/build-ui.mjs). Removes JavaScript comments without touching
// strings, template literals or regular expressions, so shipping documented source costs no bytes.
// A whole-line comment disappears with its line. An inline block comment becomes one space, or a newline
// when it spans lines, so token boundaries and automatic semicolon insertion are unchanged.
// It is a tokenizer, not a parser: a `/` after `)` or `]` is read as division, which holds for this
// codebase. The build syntax-checks the result, so a misread fails loudly instead of shipping.

/** Words after which a `/` starts a regular expression rather than a division. */
const REGEX_AFTER_WORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await'])
const WORD = /[\p{ID_Start}$_][\p{ID_Continue}$‌‍]*/uy
const NUMBER = /(?:0[xXoObB][\da-fA-F_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d+)?|\.\d[\d_]*(?:[eE][+-]?\d+)?)n?/y
const LINE_TAIL = /[ \t]*(?:\r?\n|[\r\u2028\u2029]|$)/y
/** JavaScript line terminators: a line comment ends at any of them, and a block comment spanning one is a line break. */
const LINE_END = /[\n\r\u2028\u2029]/g
const HAS_LINE_END = /[\n\r\u2028\u2029]/

/** Index just past a regular expression literal starting at `start`, or -1 when it is not one. */
function regexEnd(js, start) {
  let inClass = false
  for (let j = start + 1; j < js.length; j++) {
    const c = js[j]
    if (c === '\n') return -1
    if (c === '\\') {
      j++
      continue
    }
    if (inClass) {
      if (c === ']') inClass = false
      continue
    }
    if (c === '[') inClass = true
    else if (c === '/') {
      let k = j + 1
      while (k < js.length && /[a-z]/i.test(js[k])) k++
      return k
    }
  }
  return -1
}

/**
 * Returns `js` without comments. Throws on an unterminated string, template literal or block comment.
 * @param {string} js
 * @returns {string}
 */
export function stripJsComments(js) {
  let out = ''
  let i = 0
  /** Last significant token: `{ t: 'word' | 'num' | 'lit' | 'punct', v: string }`, or null at the start. */
  let prev = null
  let depth = 0
  /** Brace depths at which a `${` substitution hands control back to its template literal. */
  const resume = []

  const lineIsBlank = () => /^[ \t]*$/.test(out.slice(out.lastIndexOf('\n') + 1))
  const dropIndent = () => {
    out = out.slice(0, out.lastIndexOf('\n') + 1)
  }
  const regexAllowed = () => {
    if (prev === null) return true
    if (prev.t === 'word') return REGEX_AFTER_WORDS.has(prev.v)
    if (prev.t !== 'punct') return false
    return prev.v !== ')' && prev.v !== ']' && prev.v !== '++' && prev.v !== '--'
  }
  // Copies template text up to and including the closing backtick, or up to and including the next `${`.
  const template = () => {
    for (;;) {
      const c = js[i]
      if (c === undefined) throw new Error('unterminated template literal')
      if (c === '\\') {
        out += js.slice(i, i + 2)
        i += 2
        continue
      }
      if (c === '`') {
        out += c
        i++
        prev = { t: 'lit', v: '`' }
        return
      }
      if (c === '$' && js[i + 1] === '{') {
        out += '${'
        i += 2
        depth++
        resume.push(depth)
        prev = { t: 'punct', v: '{' }
        return
      }
      out += c
      i++
    }
  }

  while (i < js.length) {
    const c = js[i]
    const d = js[i + 1]
    if (c === '/' && d === '/') {
      LINE_END.lastIndex = i
      const found = LINE_END.exec(js)
      const end = found === null ? -1 : found.index
      if (lineIsBlank() && (end < 0 || js[end] === '\n')) {
        dropIndent()
        i = end < 0 ? js.length : end + 1
      } else {
        i = end < 0 ? js.length : end
      }
      continue
    }
    if (c === '/' && d === '*') {
      const end = js.indexOf('*/', i + 2)
      if (end < 0) throw new Error('unterminated block comment')
      const spansLines = HAS_LINE_END.test(js.slice(i, end))
      i = end + 2
      LINE_TAIL.lastIndex = i
      const tail = LINE_TAIL.exec(js)
      if (tail !== null && lineIsBlank()) {
        dropIndent()
        i += tail[0].length
      } else {
        out += spansLines ? '\n' : ' '
      }
      continue
    }
    if (c === '"' || c === "'") {
      let j = i + 1
      while (j < js.length && js[j] !== c) {
        if (js[j] === '\n') throw new Error('unterminated string literal')
        j += js[j] === '\\' ? 2 : 1
      }
      if (j >= js.length) throw new Error('unterminated string literal')
      out += js.slice(i, j + 1)
      i = j + 1
      prev = { t: 'lit', v: c }
      continue
    }
    if (c === '`') {
      out += c
      i++
      template()
      continue
    }
    if (c === '}' && resume.length > 0 && resume[resume.length - 1] === depth) {
      resume.pop()
      depth--
      out += c
      i++
      template()
      continue
    }
    if (c === '/') {
      const end = regexAllowed() ? regexEnd(js, i) : -1
      if (end > 0) {
        out += js.slice(i, end)
        i = end
        prev = { t: 'lit', v: '/' }
      } else {
        out += c
        i++
        prev = { t: 'punct', v: c }
      }
      continue
    }
    WORD.lastIndex = i
    const word = WORD.exec(js)
    if (word !== null) {
      out += word[0]
      i += word[0].length
      prev = { t: 'word', v: word[0] }
      continue
    }
    NUMBER.lastIndex = i
    const num = NUMBER.exec(js)
    if (num !== null) {
      out += num[0]
      i += num[0].length
      prev = { t: 'num', v: num[0] }
      continue
    }
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
      out += c
      i++
      continue
    }
    if ((c === '+' || c === '-') && d === c) {
      out += c + d
      i += 2
      prev = { t: 'punct', v: c + d }
      continue
    }
    if (c === '{') depth++
    else if (c === '}') depth--
    out += c
    i++
    prev = { t: 'punct', v: c }
  }
  if (resume.length > 0) throw new Error('unterminated template substitution')
  return out
}
