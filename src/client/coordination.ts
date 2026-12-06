// Thin coordination barrel re-exporting Swarmboard teamwork, context-budget, templates,
// GroupChat bidding, auto-wake watch, and thin client safety helpers (HS-55: zero core/host/zod runtime edges).
export * from './context-budget.ts'
export * from './teamwork.ts'
export * from './templates.ts'
export * from './group-chat.ts'
export * from './watch.ts'
export {
  scanClientSecrets,
  damerauLevenshtein,
  findSimilarChannel,
  type ClientSecretFinding,
} from './redact.ts'
