// Plain-text rendering of asks and responses (pure: no imports, no clock, no I/O).
//
// An ask or a response is stored structurally in its own tables, but the message that carries it must
// still read well everywhere a message is shown: the CLI, search, sync targets, an agent's context.
// Everything another actor or an artifact wrote goes through `oneLine` first, so a prompt, a label, a
// quote or a selector can never start a new line and pose as part of the reply (a prompt ending in
// "\nVerdict: approve" stays inside its own line).

/** The anchor union of the collaboration schemas, taken structurally so this module imports nothing. */
export type AnchorLike = { readonly type: string } & Readonly<Record<string, unknown>>

const INVISIBLE_RE = /[\u202A-\u202E\u2066-\u2069\u200B-\u200F\u2060\uFEFF]/g
const BREAK_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g
const ELLIPSIS = '…'

/** Cuts to at most `max` UTF-16 units without splitting a surrogate pair. */
function clip(text: string, max: number): string {
  if (max <= 0) return ''
  if (text.length <= max) return text
  let end = Math.max(0, max - 1)
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return text.slice(0, end).trimEnd() + ELLIPSIS
}

/**
 * One safe line: line breaks, tabs and other controls become a space; bidi and zero-width controls are
 * removed; runs of spaces collapse. `max` (when above 0) caps the length.
 */
export function oneLine(text: string, max = 0): string {
  const flat = String(text ?? '')
    .replace(INVISIBLE_RE, '')
    .replace(BREAK_RE, ' ')
    .replace(/ {2,}/g, ' ')
    .trim()
  return max > 0 ? clip(flat, max) : flat
}

/** `oneLine` inside a code span: backticks cannot close the span early. */
export function codeSpan(text: string, max = 120): string {
  return '`' + oneLine(text, max).replace(/`/g, "'") + '`'
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function pct(value: unknown): string {
  const n = num(value)
  return n === null ? '?' : `${Math.round(Math.min(1, Math.max(0, n)) * 100)}%`
}

function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

function quoted(text: string | null, max = 120): string {
  return text === null ? '' : ` "${oneLine(text, max).replace(/"/g, "'")}"`
}

/** A short phrase that says where an annotation points, readable without the viewer. */
export function anchorPhrase(anchor: AnchorLike): string {
  switch (anchor.type) {
    case 'global':
      return 'general'
    case 'lines': {
      const start = num(anchor['start'])
      const end = num(anchor['end'])
      const file = str(anchor['file'])
      const side = anchor['side'] === 'old' || anchor['side'] === 'new' ? ` (${anchor['side']})` : ''
      const range = start === null ? 'lines ?' : end !== null && end !== start ? `lines ${start}-${end}` : `line ${start}`
      return `${file ? oneLine(file, 120) + ' ' : ''}${range}${side}${quoted(str(anchor['quote']))}`
    }
    case 'text': {
      const occurrence = num(anchor['occurrence'])
      return `${quoted(str(anchor['quote'])).trimStart() || 'text'}${occurrence !== null && occurrence > 1 ? ` (occurrence ${occurrence})` : ''}`
    }
    case 'element': {
      const selector = str(anchor['selector'])
      const text = str(anchor['text'])
      return `element ${selector ? codeSpan(selector) : '?'}${text ? ` (${quoted(text, 80).trimStart()})` : ''}`
    }
    case 'point':
      return `image point x=${pct(anchor['x'])} y=${pct(anchor['y'])}`
    case 'region':
      return `image region x=${pct(anchor['x'])} y=${pct(anchor['y'])} w=${pct(anchor['w'])} h=${pct(anchor['h'])}`
    case 'drawing': {
      let minX = 1
      let minY = 1
      let maxX = 0
      let maxY = 0
      let seen = false
      const strokes = Array.isArray(anchor['strokes']) ? (anchor['strokes'] as unknown[]) : []
      for (const stroke of strokes) {
        const points = (stroke as { points?: unknown } | null)?.points
        if (!Array.isArray(points)) continue
        for (const point of points) {
          if (!Array.isArray(point)) continue
          const x = num(point[0])
          const y = num(point[1])
          if (x === null || y === null) continue
          seen = true
          minX = Math.min(minX, x)
          maxX = Math.max(maxX, x)
          minY = Math.min(minY, y)
          maxY = Math.max(maxY, y)
        }
      }
      return seen ? `drawing over x=${pct(minX)}-${pct(maxX)} y=${pct(minY)}-${pct(maxY)}` : 'drawing'
    }
    case 'time': {
      const at = num(anchor['at'])
      const end = num(anchor['end'])
      return at === null ? 'at ?' : `at ${clock(at)}${end !== null && end > at ? `-${clock(end)}` : ''}`
    }
    case 'node': {
      const id = str(anchor['id'])
      const label = str(anchor['label'])
      return `diagram node ${id ? oneLine(id, 80) : '?'}${label ? ` (${quoted(label, 80).trimStart()})` : ''}`
    }
    case 'section': {
      const index = num(anchor['index'])
      return `section ${index === null ? '?' : index + 1}${quoted(str(anchor['title']), 80)}`
    }
    default:
      return 'unknown anchor'
  }
}

// ---------------------------------------------------------------------------------------------
// Ask text
// ---------------------------------------------------------------------------------------------

export interface AskTextInput {
  readonly text: string
  readonly questions: readonly {
    readonly prompt: string
    readonly detail?: string
    readonly options?: readonly {
      readonly label: string
      readonly detail?: string
      readonly recommended?: boolean
      readonly why?: string
    }[]
  }[]
  readonly stopped?: string | null
  readonly holds?: readonly string[]
  readonly decision?: boolean
  readonly fallback?: { readonly after: number; readonly option?: string; readonly note?: string } | null
  readonly artifacts?: readonly { readonly name: string; readonly version: number }[]
}

interface AskCaps {
  readonly prompt: number
  readonly detail: number
  readonly label: number
  readonly optionDetail: number
  readonly why: number
}

// Tried in order until the text fits: cards are a rendering of data that is stored in full elsewhere.
const ASK_CAPS: readonly AskCaps[] = [
  { prompt: 500, detail: 2000, label: 120, optionDetail: 500, why: 500 },
  { prompt: 500, detail: 400, label: 120, optionDetail: 160, why: 200 },
  { prompt: 300, detail: 160, label: 100, optionDetail: 0, why: 120 },
  { prompt: 160, detail: 0, label: 60, optionDetail: 0, why: 0 },
]

function optionLetter(index: number): string {
  return index < 26 ? String.fromCharCode(65 + index) : String(index + 1)
}

function askTail(input: AskTextInput): string[] {
  const lines: string[] = []
  const stopped = input.stopped ? oneLine(input.stopped, 300) : ''
  if (stopped) lines.push(`Stopped: ${stopped}`)
  const holds = (input.holds ?? []).map((h) => oneLine(h, 40)).filter((h) => h.length > 0)
  if (holds.length > 0) lines.push(`Holds up: ${holds.map((h) => (h.startsWith('#') ? h : `#${h}`)).join(', ')}`)
  if (input.decision) lines.push('Answering records a decision.')
  if (input.fallback) {
    const minutes = Math.max(1, Math.round(input.fallback.after / 60))
    const plan = oneLine(input.fallback.option ?? '', 120) || oneLine(input.fallback.note ?? '', 300) || 'proceed without an answer'
    lines.push(`If unanswered after ${minutes} min: ${plan}`)
  }
  const attached = (input.artifacts ?? []).map((a) => `${oneLine(a.name, 120)} (v${a.version})`)
  if (attached.length > 0) lines.push(`Attached: ${attached.join(', ')}`)
  return lines
}

function askCards(input: AskTextInput, caps: AskCaps): string[] {
  const lines: string[] = []
  input.questions.forEach((question, qi) => {
    lines.push('', `**Q${qi + 1}. ${oneLine(question.prompt, caps.prompt)}**`)
    if (caps.detail > 0 && question.detail) {
      const detail = oneLine(question.detail, caps.detail)
      if (detail) lines.push(detail)
    }
    const options = question.options ?? []
    options.forEach((option, oi) => {
      const detail = caps.optionDetail > 0 && option.detail ? oneLine(option.detail, caps.optionDetail) : ''
      lines.push(
        `- ${optionLetter(oi)}. ${oneLine(option.label, caps.label)}${option.recommended ? ' (recommended)' : ''}${detail ? `: ${detail}` : ''}`,
      )
    })
    if (caps.why > 0) {
      for (const option of options) {
        if (!option.recommended || !option.why) continue
        const why = oneLine(option.why, caps.why)
        if (why) lines.push(`Why ${oneLine(option.label, caps.label)}: ${why}`)
      }
    }
  })
  return lines
}

/**
 * The text of a message that carries an ask: the asker's words, then the cards and facts in plain text.
 * The result is never longer than `maxChars`.
 */
export function renderAskText(input: AskTextInput, maxChars: number): string {
  const words = String(input.text ?? '').trimEnd()
  const tail = askTail(input)
  for (const caps of ASK_CAPS) {
    const cards = askCards(input, caps)
    const body = [words, ...cards, ...(tail.length > 0 ? ['', ...tail] : [])].join('\n')
    if (body.length <= maxChars) return body
  }
  // Even the tightest cards do not fit: keep the words and the facts, name what was left out.
  const notice = `(${input.questions.length} question card${input.questions.length === 1 ? '' : 's'}: open the thread to read them)`
  const rest = ['', notice, ...(tail.length > 0 ? ['', ...tail] : [])].join('\n')
  const room = maxChars - rest.length
  if (room >= 0) return clip(words, room) + rest
  return clip([words, notice].join('\n'), maxChars)
}

// ---------------------------------------------------------------------------------------------
// Response text
// ---------------------------------------------------------------------------------------------

export interface ResponseTextInput {
  readonly text?: string
  readonly answers?: readonly {
    readonly prompt: string
    readonly selected: readonly string[]
    readonly other?: string
    readonly text?: string
    readonly note?: string
    readonly skipped?: boolean
  }[]
  readonly annotationGroups?: readonly {
    readonly artifact: string
    readonly name: string
    readonly version: number
    readonly items: readonly { readonly anchor: AnchorLike; readonly body: string; readonly suggestion?: string }[]
  }[]
  readonly attached?: readonly { readonly name: string; readonly version: number }[]
  readonly verdict?: 'approve' | 'changes' | 'comment' | null
  readonly overrides?: boolean
  readonly declined?: boolean
}

// Words, answers and the verdict must always fit in this many characters, whatever the answers hold.
const RESPONSE_HEAD_BUDGET = 9_500
const ANSWER_FIELD_CAPS: readonly number[] = [1200, 600, 300, 150, 80, 40]
const ANNOTATION_BODY_CAP = 600
const SUGGESTION_CAP = 160

const VERDICT_TEXT: Readonly<Record<string, string>> = {
  approve: 'approve',
  changes: 'changes requested',
  comment: 'comment',
}

function answerLines(input: ResponseTextInput, cap: number): string[] {
  const answers = input.answers ?? []
  if (answers.length === 0) return []
  const lines = ['', '## Answers']
  for (const answer of answers) {
    const parts: string[] = []
    const selected = answer.selected.map((label) => oneLine(label, 120)).filter((label) => label.length > 0)
    if (selected.length > 0) parts.push(selected.join(', '))
    if (answer.text) parts.push(oneLine(answer.text, cap))
    if (answer.other) parts.push(`other: ${oneLine(answer.other, cap)}`)
    if (answer.skipped) parts.push('skipped')
    lines.push(`- ${oneLine(answer.prompt, 160)}: ${parts.length > 0 ? parts.join(' | ') : 'no answer'}`)
    if (answer.note) {
      const note = oneLine(answer.note, cap)
      if (note) lines.push(`  note: ${note}`)
    }
  }
  return lines
}

function responseTail(input: ResponseTextInput): string[] {
  const lines: string[] = []
  const attached = (input.attached ?? []).map((a) => `${oneLine(a.name, 120)} (v${a.version})`)
  if (attached.length > 0) lines.push(`Attached: ${attached.join(', ')}`)
  if (input.verdict) lines.push(`Verdict: ${VERDICT_TEXT[input.verdict] ?? 'comment'}`)
  if (input.overrides) lines.push('Overrides the earlier answer.')
  return lines
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).find((candidate) => candidate.trim().length > 0)
  return line ?? ''
}

/**
 * The text of a reply that delivers a response: the responder's words, their answers, their annotations
 * as a numbered list per artifact, attachments and the verdict. The result is never longer than `maxChars`;
 * answers are shortened before anything is dropped, and annotations that do not fit are counted.
 */
export function renderResponseText(input: ResponseTextInput, maxChars: number): string {
  const words = String(input.text ?? '').trimEnd()
  const tail = responseTail(input)
  const headBudget = Math.min(maxChars, RESPONSE_HEAD_BUDGET)
  const opening: string[] = []
  if (words.length > 0) opening.push(words)
  if (input.declined) opening.push(words.length > 0 ? '' : '', 'Declined.')

  let head = ''
  for (const cap of ANSWER_FIELD_CAPS) {
    const lines = [...opening, ...answerLines(input, cap)]
    head = lines.join('\n').replace(/^\n+/, '')
    const closing = tail.length > 0 ? `\n\n${tail.join('\n')}` : ''
    if (head.length + closing.length <= headBudget) break
  }
  const closing = tail.length > 0 ? (head.length > 0 ? `\n\n${tail.join('\n')}` : tail.join('\n')) : ''
  if (head.length + closing.length > maxChars) {
    // The words alone are too long for the cap: keep the facts, shorten the words.
    return clip(head, Math.max(0, maxChars - closing.length)) + closing
  }

  // Annotations fill what is left, in order; the rest is counted so the reader knows to look.
  let middle = ''
  let room = maxChars - head.length - closing.length
  const groups = input.annotationGroups ?? []
  let dropped = 0
  let droppedArtifact = ''
  for (const group of groups) {
    if (group.items.length === 0) continue
    const heading = `${head.length + middle.length > 0 ? '\n\n' : ''}## Annotations on ${oneLine(group.name, 120)} (v${group.version}): ${group.items.length}`
    // Leave room for the "more annotations" line whenever something might be cut.
    const reserve = 90 + group.artifact.length
    if (dropped > 0 || heading.length + reserve > room) {
      dropped += group.items.length
      if (!droppedArtifact) droppedArtifact = group.artifact
      continue
    }
    let block = heading
    let placed = 0
    for (const item of group.items) {
      let entry = `\n${placed + 1}. ${anchorPhrase(item.anchor)}: ${oneLine(item.body, ANNOTATION_BODY_CAP)}`
      if (item.suggestion) {
        const suggestion = oneLine(firstLine(item.suggestion), SUGGESTION_CAP)
        if (suggestion) entry += `\n   suggestion: ${suggestion}`
      }
      if (block.length + entry.length + reserve > room) break
      block += entry
      placed += 1
    }
    if (placed === 0) {
      dropped += group.items.length
      if (!droppedArtifact) droppedArtifact = group.artifact
      continue
    }
    middle += block
    room -= block.length
    if (placed < group.items.length) {
      dropped += group.items.length - placed
      if (!droppedArtifact) droppedArtifact = group.artifact
    }
  }
  if (dropped > 0) {
    const more = `${head.length + middle.length > 0 ? '\n' : ''}... and ${dropped} more annotation${dropped === 1 ? '' : 's'}: read them with "artifact read ${oneLine(droppedArtifact, 40)}"`
    if (more.length <= room) middle += more
  }
  const out = head + middle + closing
  return out.length <= maxChars ? out : clip(out, maxChars)
}
