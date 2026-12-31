// The one list of tests CI runs apart as timing-sensitive, shared by ci.yml and release.yml.
// `timing` runs these one file at a time; `unit` runs everything else, so a new test file lands in `unit`.
// Usage: pnpm exec node .github/scripts/test-part.mjs <unit|timing> [vitest command, default: run]
import { spawnSync } from 'node:child_process'

const TIMING = [
  'tests/host/wake-bridge.test.ts',
  'tests/client/transport-inproc.test.ts',
  'tests/conformance/waits.test.ts',
  // Latency bounds are calibrated for ubuntu: on Windows these run with the (informational) timing part.
  ...(process.platform === 'win32'
    ? ['tests/conformance/busy.test.ts', 'tests/conformance/shared-file-open.test.ts']
    : []),
  'tests/host/proc',
  'tests/core/tasks/proc',
  'tests/client/proc',
  'tests/conformance/proc',
]

const PARTS = {
  unit: ['--maxWorkers=2', ...TIMING.flatMap((p) => ['--exclude', p.endsWith('.ts') ? p : `${p}/**`])],
  timing: ['--fileParallelism=false', '--maxWorkers=1', ...TIMING],
}

const [part, ...command] = process.argv.slice(2)
if (!Object.hasOwn(PARTS, part)) throw new Error(`unknown test part: ${part} (expected unit or timing)`)

const args = ['node_modules/vitest/vitest.mjs', ...(command.length ? command : ['run']), ...PARTS[part]]
process.exit(spawnSync(process.execPath, args, { stdio: 'inherit' }).status ?? 1)
