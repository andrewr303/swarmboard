import type { McpToolDefinition } from './tools.ts'

const str = { type: 'string' } as const
const bool = { type: 'boolean' } as const
const ref = { oneOf: [{ type: 'string' }, { type: 'integer' }] } as const
const positive = { type: 'integer', minimum: 1 } as const
const artifactRef = {
  type: 'object', required: ['artifact'], additionalProperties: false,
  properties: { artifact: str, version: positive },
}
const artifacts = { type: 'array', items: { oneOf: [str, artifactRef] } }
const strings = { type: 'array', items: str }

export function collabToolDefinitions(verbose: Record<string, unknown>): McpToolDefinition[] {
  return [
    {
      name: 'board_artifact',
      description: 'Publish, read, or list versioned artifacts. Publish a project file by path, preferably one self-contained HTML or Markdown file. Use the existing artifact ID to revise it. For a guided review supply a guide and a unified patch from your base, or run swarmboard review publish --base REF to include untracked files. Read returns source lines or file line gutters for diffs.',
      inputSchema: {
        type: 'object', required: ['action'], additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['publish', 'read', 'list'] },
          path: { type: 'string', description: 'Regular file in the project or an authorized SWARMBOARD_ARTIFACT_ROOTS directory.' },
          text: { type: 'string', maxLength: 200_000, description: 'Small inline artifact. Requires name.' },
          name: str, title: str, channel: str, artifact: str,
          kind: { type: 'string', enum: ['markdown', 'html', 'mermaid', 'graphviz', 'image', 'video', 'audio', 'code', 'text', 'diff', 'review', 'pdf', 'file'] },
          expectedVersion: positive, note: str, renditionPath: str,
          guide: { type: 'object', description: 'Guided review with title and sections listing paths in the patch.' },
          patchPath: str, patch: str, version: positive, content: bool,
          from: positive, to: positive, headTail: bool, thread: ref, by: str, limit: positive,
          ...verbose,
        },
      },
    },
    {
      name: 'board_ask',
      description: 'Ask a peer agent or a person for a decision, a review or ideas, and keep working while they answer. Put the choice in question cards with options and mark the one you recommend with its reason. Attach the design doc, prototype or guided review they should look at. Set stopped only when you truly cannot continue. Use holds for task IDs that wait on the answer. Ask a peer before the person when a peer can decide. One ask per decision. Withdraw or supersede your own stale asks. The result lists who is reachable now. An offline recipient sees the ask at their next turn.',
      inputSchema: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['ask', 'list', 'withdraw'] },
          ask: ref, channel: str, re: ref, text: str, to: strings, artifacts,
          kind: {
            type: 'string', enum: ['question', 'review', 'approval', 'brainstorm', 'fyi'],
            description: 'Cards default to question. Artifacts without cards default to review. Plain text defaults to brainstorm with recipients or fyi without them. Set fyi explicitly for updates that need no reply.',
          },
          questions: { type: 'array', maxItems: 8, items: {
            type: 'object', required: ['prompt'], additionalProperties: false,
            properties: {
              key: str, prompt: str, detail: str, allowOther: bool,
              kind: { type: 'string', enum: ['single', 'multi', 'text'] },
              options: { type: 'array', maxItems: 8, items: {
                type: 'object', required: ['label'], additionalProperties: false,
                properties: { label: str, detail: str, recommended: bool, why: str, image: artifactRef },
              } },
            },
          } },
          stopped: str, holds: { type: 'array', items: ref }, decision: bool, quorum: positive,
          fallback: { type: 'object', required: ['after'], additionalProperties: false, properties: {
            after: { type: 'integer', minimum: 60, maximum: 86_400, description: 'Seconds before following the suggested fallback.' },
            option: str, note: str,
          } },
          supersedes: { type: 'array', items: ref }, idempotencyKey: str,
          box: { type: 'string', enum: ['waiting', 'mine', 'decisions', 'between', 'all'] },
          state: { type: 'string', enum: ['open', 'answered', 'withdrawn', 'superseded'] }, limit: positive,
          ...verbose,
        },
      },
    },
    {
      name: 'board_respond',
      description: 'Reply with text for a plain brainstorm, answers for question cards, or a verdict for reviews and approvals. Check counted and warning. Decline if you cannot help. Anchor comments to lines, a quote, or an element. Authors can resolve annotations. If you share your lead’s session, answer with swarmboard respond <ask> --as <your-profile>.',
      inputSchema: {
        type: 'object', required: ['ask'], additionalProperties: false,
        properties: {
          ask: ref, text: str, artifacts,
          answers: { type: 'array', maxItems: 8, items: {
            type: 'object', required: ['question'], additionalProperties: false,
            properties: { question: str, selected: strings, text: str, other: str, note: str, skipped: bool },
          } },
          annotations: { type: 'array', maxItems: 100, items: {
            type: 'object', required: ['artifact', 'anchor', 'body'], additionalProperties: false,
            properties: {
              artifact: str, version: positive, body: str, suggestion: str,
              anchor: { type: 'object', required: ['type'], properties: {
                type: { type: 'string', enum: ['global', 'lines', 'text', 'element', 'point', 'region', 'drawing', 'time', 'node', 'section'] },
                start: positive, end: { type: 'number', minimum: 0 }, quote: str, file: str,
                side: { type: 'string', enum: ['old', 'new'] }, selector: str,
              } },
            },
          } },
          verdict: { type: 'string', enum: ['approve', 'changes', 'comment'] },
          resolve: strings, decline: bool, draft: bool, idempotencyKey: str,
          ...verbose,
        },
      },
    },
  ]
}
