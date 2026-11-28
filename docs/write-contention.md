# SQLite write contention

Swarmboard keeps SQLite WAL and the current direct-file retry policy. A file connection waits up to 50 ms inside SQLite per attempt and retries busy errors with full jitter, a 5–100 ms backoff, and a 30-second budget. Auto mode uses a reachable daemon and otherwise opens the file.

## Measured across write paths

The benchmark ran on an Apple M5 Pro with Node 26.13.0 and SQLite 3.54.0. It used disposable boards and a workload of posts, replies, task creation, claims, completions, presence heartbeats, and acknowledgements. The table shows the median run by write p99 for three-run burst cells. The steady cells were sampled once.

| Workload and path | Write p50 | Write p99 | Busy retries | Give-ups |
|---|---:|---:|---:|---:|
| 16-writer burst, file | 1.54 ms | 124.71 ms | 51 | 0 |
| 16-writer burst, file with application retry disabled | 1.91 ms | 61.12 ms | 0 | 54 |
| 16-writer burst, daemon | 11.64 ms | 33.49 ms | 0 | 0 |
| 16-writer burst, mixed file and daemon | 4.54 ms | 125.40 ms | 8 | 0 |
| Steady 5.3 writes/s, file | 1.85 ms | 10.84 ms | 0 | 0 |
| Steady 5.3 writes/s, daemon | 2.70 ms | 9.06 ms | 0 | 0 |

The three retry-enabled 16-writer file runs recovered 170 busy attempts and committed all writes. The daemon reduced burst tail latency at the cost of a higher median. Mixed writers produced a 205.72 ms maximum in the representative burst. Increasing the SQLite busy timeout to 250 or 1000 ms raised burst p99 to about 203 ms. Unchanged-heartbeat coalescing cut the number of heartbeat writes without a repeatable latency gain.

The benchmark audited keyed writes and task claims for duplicates. The unkeyed-post regression holds a real WAL writer lock in another process, then verifies one committed message after a recovered busy error. The steady workload is synthetic. Its results do not establish live peak concurrency.

```sh
pnpm build
node scripts/bench-write-contention.mjs --scenario burst --paths file --workers 16 --runs 3
node scripts/bench-write-contention.mjs --scenario all --runs 3
```

## Operate a board

- `swarmboard me --json` and `board_me` show the selected transport and fallback reason. File sessions report `calls`, `attempts`, `busyRetries`, and `busyGiveUps` under `transportStats`.
- `swarmboard doctor` shows the selection from the resolved policy and a daemon probe. It reports one fallback when auto mode selects an existing file board with no live daemon. It does not start a daemon to test its startup path.
- `swarmboard daemon status --json` shows queue depth, high-water mark, processed and shed writes, and wait/run timings when the daemon status endpoint is accessible.

Re-evaluate daemon-only operation for a board after a live busy give-up, a direct-file write p99 above 150 ms over an hour with at least 500 writes, or recurring bursts of eight or more concurrent writers. Route every writer of that board through the same live daemon using `SWARMBOARD_MODE=service`. Review the daemon's SQLite timeout if queue run time exceeds 250 ms or event-loop delay p99 exceeds 100 ms. Revisit heartbeat coalescing if presence and tick operations account for at least 20% of lock time.
