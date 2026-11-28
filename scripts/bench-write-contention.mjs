#!/usr/bin/env node
// SQLite write-contention benchmark for Swarmboard (run by hand, never by the default suite).
//
//   pnpm build && node scripts/bench-write-contention.mjs --scenario all --runs 3 --out /tmp/wc.json
//
// It replays one seeded mixed workload through each write path, each worker in its own process, the way the
// CLI and MCP server do it (connect() from dist/host.mjs with a local agent identity):
//   file          every worker uses the direct-file transport with the default busy retry policy
//   file-noretry  the same with the application retry budget at 0 (raw SQLITE_BUSY exposure)
//   daemon        every worker goes through a daemon this script starts (UDS, per-board FIFO write queue)
//   mixed         even workers direct-file, odd workers through the daemon (the silent-fallback case)
// Scenarios: burst (8 and 16 workers x --ops back to back), claim-storm (16 workers, 64 ready tasks),
// steady (8 workers, about 1 op / 2 s for --steady-seconds, presence heartbeat every 5 s), presence (burst
// with presence writes on vs off), txprofile (one uncontended process: BEGIN IMMEDIATE..COMMIT per op type).
//
// SAFETY: every board lives in a fresh mkdtemp directory under os.tmpdir(). Before the first write the
// orchestrator and every worker assert that the database path and the daemon socket resolve inside that
// directory, that no TCP listener is used (so never 127.0.0.1:4180), and that the daemon a worker reaches
// serves that exact file. Every child gets an environment with SWARMBOARD_*, BOARD_*, FUSION_*, XDG_* and
// HOME/APPDATA/LOCALAPPDATA removed or pointed into the temp directory. Every child is killed on exit.
import { fork, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as nodePath from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(import.meta.url)
const ROOT = nodePath.resolve(nodePath.dirname(SCRIPT), '..')
const DIST = nodePath.join(ROOT, 'dist')
const HOST_MJS = nodePath.join(DIST, 'host.mjs')
const CLIENT_MJS = nodePath.join(DIST, 'client.mjs')
const CORE_MJS = nodePath.join(DIST, 'core.mjs')
const DAEMON_BIN = nodePath.join(DIST, 'bin', 'swarmboard-daemon.mjs')
const LIVE_PORT = 4180

const CHAT = 'bench/chat'
const TASKS = 'bench/tasks'
const PATHS = ['file', 'file-noretry', 'daemon', 'mixed']
const OP_WEIGHTS = [
  ['post', 0.22],
  ['reply', 0.13],
  ['task', 0.15],
  ['claim', 0.15],
  ['complete', 0.12],
  ['presence', 0.1],
  ['inbox', 0.13],
]
const WRITE_OPS = new Set(['post', 'reply', 'task', 'claim', 'complete', 'presence', 'presence-hb', 'ack'])

// ---------------------------------------------------------------------------------------------------------------
// Small helpers

/** mulberry32: a seeded PRNG so each worker's op sequence is the same on every path and run. */
function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function pickOp(r) {
  const x = r()
  let acc = 0
  for (const [op, w] of OP_WEIGHTS) {
    acc += w
    if (x < acc) return op
  }
  return OP_WEIGHTS[OP_WEIGHTS.length - 1][0]
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
function quantile(sorted, q) {
  if (sorted.length === 0) return null
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]
}
const r2 = (x) => (x === null || x === undefined ? null : Math.round(x * 100) / 100)
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length === 0 ? null : s[Math.floor((s.length - 1) / 2)]
}
function inside(child, parent) {
  const rel = nodePath.relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !nodePath.isAbsolute(rel)
}
function realish(p) {
  // The canonical path of the deepest existing ancestor, plus the parts that do not exist yet.
  let head = nodePath.resolve(p)
  const tail = []
  for (;;) {
    try {
      return nodePath.join(fs.realpathSync(head), ...tail)
    } catch {
      const parent = nodePath.dirname(head)
      if (parent === head) return nodePath.resolve(p)
      tail.unshift(nodePath.basename(head))
      head = parent
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Safety

/** Directories that hold (or may hold) the owner's live board and daemon sockets. Never touched. */
let LIVE_ROOTS = null
function liveRoots() {
  if (LIVE_ROOTS !== null) return LIVE_ROOTS
  const home = os.homedir()
  const roots = [
    nodePath.join(home, '.local', 'state', 'swarmboard'),
    nodePath.join(home, '.swarmboard'),
    nodePath.join(home, '.config', 'swarmboard'),
  ]
  for (const k of ['XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME']) {
    const v = process.env[k]
    if (v && nodePath.isAbsolute(v)) roots.push(nodePath.join(v, 'swarmboard'))
  }
  for (const k of ['SWARMBOARD_DB', 'SWARMBOARD_DIR']) {
    const v = process.env[k]
    if (v && nodePath.isAbsolute(v)) roots.push(k === 'SWARMBOARD_DB' ? nodePath.dirname(v) : v)
  }
  LIVE_ROOTS = roots
  return roots
}

/** Throws (aborting the run) unless every path is inside tmpRoot, tmpRoot is a fresh dir under os.tmpdir(), and no port is used. */
function assertSafe({ tmpRoot, db, socketPath = null, port = null }) {
  const tmpBase = fs.realpathSync(os.tmpdir())
  const root = fs.realpathSync(tmpRoot)
  const fail = (why) => {
    throw new Error(`SAFETY ABORT: ${why} (tmpRoot=${root}, db=${db}, socket=${socketPath}, port=${port})`)
  }
  if (!inside(root, tmpBase)) fail('temp root is not inside os.tmpdir()')
  if (!nodePath.basename(root).startsWith('sbwc-')) fail('temp root was not created by this benchmark')
  if (!inside(realish(db), root)) fail('database path resolves outside the temp root')
  if (socketPath !== null && !inside(realish(socketPath), root)) fail('daemon socket resolves outside the temp root')
  if (port !== null && (port === LIVE_PORT || port !== 0)) fail('a TCP port was requested; this benchmark never uses TCP')
  for (const live of liveRoots()) {
    const lr = fs.existsSync(live) ? fs.realpathSync(live) : live
    if (realish(db) === lr || inside(realish(db), lr)) fail(`database path is inside a live board root ${lr}`)
    if (socketPath !== null && inside(realish(socketPath), lr)) fail(`socket path is inside a live board root ${lr}`)
  }
}

const SCRUB = /^(SWARMBOARD_|BOARD_|FUSION_|XDG_)/
const SCRUB_EXACT = new Set(['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'NODE_OPTIONS'])

/** Environment for every child: nothing that could point at the live board; HOME and XDG dirs inside tmpRoot. */
function childEnv(tmpRoot, extra = {}) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || SCRUB.test(k) || SCRUB_EXACT.has(k)) continue
    env[k] = v
  }
  const home = nodePath.join(tmpRoot, 'h')
  env.HOME = home
  env.XDG_STATE_HOME = nodePath.join(home, 'state')
  env.XDG_CONFIG_HOME = nodePath.join(home, 'config')
  env.XDG_CACHE_HOME = nodePath.join(home, 'cache')
  return { ...env, ...extra }
}

/** Every child this process started; killed on any exit path. */
const children = new Set()
function killAll(signal = 'SIGKILL') {
  for (const c of children) {
    if (c.exitCode === null && c.signalCode === null) {
      try {
        c.kill(signal)
      } catch {
        // already gone
      }
    }
  }
}
function track(child) {
  children.add(child)
  child.once('exit', () => children.delete(child))
  return child
}
function waitExit(child, ms) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms)
    child.once('exit', () => {
      clearTimeout(t)
      resolve(true)
    })
  })
}

// ---------------------------------------------------------------------------------------------------------------
// Connecting the way the CLI / MCP host bridge does (resolveBoard + resolveLocalIdentity + connect)

async function connectAs({ tmpRoot, db, profile, mode, runDir, fileTransport }) {
  const { connect, resolveLocalIdentity, probeDaemon } = await import(HOST_MJS)
  const { processContext, resolveBoard } = await import(CLIENT_MJS)
  const env = childEnv(tmpRoot, { SWARMBOARD_AGENT: profile })
  const home = env.HOME
  fs.mkdirSync(home, { recursive: true })
  const ctx = processContext({ env, cwd: tmpRoot, home })
  const flags = { db, mode }
  const res = resolveBoard(flags, ctx)
  if (res.target.kind !== 'file' || realish(res.target.db) !== realish(db)) {
    throw new Error(`SAFETY ABORT: board resolved to ${JSON.stringify(res.target)} instead of ${db}`)
  }
  const id = resolveLocalIdentity({ resolution: res, env, isTTY: false, uid: ctx.uid, platform: ctx.platform })
  if (mode === 'daemon') {
    // Never spawn: the daemon must be the one the orchestrator started in tmpRoot.
    const probe = await probeDaemon(db, { runDirOverride: runDir, home, env })
    if (probe.status !== 'live') throw new Error(`daemon not live for ${db}: ${probe.status}`)
    assertSafe({ tmpRoot, db, socketPath: probe.paths.socketPath })
    if (probe.hello.db.realpath !== realish(db)) throw new Error('SAFETY ABORT: daemon serves another database')
    if (probe.hello.tcp !== null) throw new Error('SAFETY ABORT: daemon has a TCP listener')
  }
  const client = await connect({
    ...flags,
    identity: id.provider,
    context: ctx,
    ...(mode === 'daemon' ? { daemon: { runDir, noFallback: true } } : {}),
    ...(fileTransport !== undefined ? { fileTransport } : {}),
  })
  const want = mode === 'daemon' ? 'daemon' : 'shared-file'
  if (client.selection.mode !== want) {
    await client.close()
    throw new Error(`expected ${want}, connected as ${client.selection.mode} (${client.selection.reason})`)
  }
  return client
}

function errInfo(e) {
  return {
    code: typeof e?.code === 'string' ? e.code : e?.name ?? 'Error',
    status: typeof e?.status === 'number' ? e.status : null,
    message: String(e?.message ?? e).slice(0, 200),
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Workload (shared by workers and the transaction profile)

function makeRunner(client, cfg, rec) {
  const held = []
  const claimed = []
  const completed = []
  let presenceLastWrite = -Infinity
  let presenceSkipped = 0
  const stats = () => (typeof client.raw.stats === 'function' ? client.raw.stats() : null)

  const timed = async (op, fn) => {
    const s0 = stats()
    const t0 = performance.now()
    let ok = true
    let info = null
    let out
    try {
      out = await fn()
    } catch (e) {
      ok = false
      info = errInfo(e)
    }
    const ms = performance.now() - t0
    const s1 = stats()
    rec({
      op,
      at: t0,
      ms,
      ok,
      code: info?.code ?? null,
      status: info?.status ?? null,
      retries: s0 && s1 ? s1.busyRetries - s0.busyRetries : 0,
      giveUps: s0 && s1 ? s1.busyGiveUps - s0.busyGiveUps : 0,
      ...(info ? { message: info.message } : {}),
    })
    return { ok, out }
  }

  const key = (slot, op) => `${cfg.runTag}.w${cfg.index}.${op}.${slot}`
  const mention = (slot) => (slot % 2 === 0 ? ` @andrew/bw${(cfg.index + 1) % cfg.workers}` : '')

  async function doOp(op, slot) {
    switch (op) {
      case 'post': {
        const k = key(slot, op)
        return timed(op, () => client.post(CHAT, { text: `post w${cfg.index} s${slot}${mention(slot)} [bk:${k}]` }, { idempotencyKey: k }))
      }
      case 'reply': {
        const k = key(slot, op)
        return timed(op, () => client.reply(cfg.rootId, { text: `reply w${cfg.index} s${slot} [bk:${k}]` }, { idempotencyKey: k }))
      }
      case 'task': {
        const k = key(slot, op)
        return timed(op, () => client.tasks.create(TASKS, { text: `task w${cfg.index} s${slot} [bk:${k}]` }, { idempotencyKey: k }))
      }
      case 'claim': {
        // Non-waiting claim of the next ready task (claimReadyTask is "unsafe": no idempotency key accepted).
        const r = await timed(op, () => client.tasks.claim({ channel: TASKS, wait: 0, lease: 900 }))
        if (r.ok && r.out) {
          held.push(r.out)
          claimed.push({ id: r.out.task.id, epoch: r.out.epoch })
        }
        return r
      }
      case 'complete': {
        const c = held.shift()
        if (c === undefined) return { ok: true, skipped: true }
        const k = key(slot, op)
        const r = await timed(op, () => c.complete(`done by w${cfg.index}`, { idempotencyKey: k }))
        if (r.ok) completed.push({ id: c.task.id, epoch: c.epoch })
        else held.push(c)
        return r
      }
      case 'presence':
      case 'presence-hb': {
        if (!cfg.presence) return { ok: true, skipped: true }
        const now = performance.now()
        // Experiment (ii): skip a heartbeat whose state is unchanged when the last write is under 5 minutes old.
        if (cfg.presenceSkipUnchanged && now - presenceLastWrite < 300_000) {
          presenceSkipped += 1
          return { ok: true, skipped: true }
        }
        const k = key(slot, op)
        const r = await timed(op, () => client.presence.set({ status: 'active', ttlS: 120, note: 'bench' }, { idempotencyKey: k }))
        if (r.ok) presenceLastWrite = now
        return r
      }
      case 'inbox': {
        await timed('inbox', () => client.agentInbox({ notificationsLimit: 20 }))
        const k = key(slot, 'ack')
        return timed('ack', () => client.notifications.ackAll({}, { idempotencyKey: k }))
      }
      default:
        throw new Error(`unknown op ${op}`)
    }
  }

  async function drain(slotBase) {
    let slot = slotBase
    let guard = 0
    while (held.length > 0 && guard++ < 1000) await doOp('complete', slot++)
  }

  return { doOp, drain, claimed, completed, held, presenceSkipped: () => presenceSkipped }
}

// ---------------------------------------------------------------------------------------------------------------
// Worker process

async function workerMain() {
  let cfg = null
  let client = null
  let runner = null
  const samples = []
  let t0 = 0
  const rec = (s) => samples.push({ ...s, at: r2(s.at - t0), ms: r2(s.ms) })

  const send = (m) => new Promise((resolve) => process.send(m, () => resolve()))

  process.on('message', async (msg) => {
    try {
      if (msg.type === 'init') {
        cfg = msg.cfg
        LIVE_ROOTS = cfg.liveRoots
        // Worker-side safety: env scrubbed, paths inside the temp root.
        for (const k of Object.keys(process.env)) {
          if (/^(SWARMBOARD_DB|SWARMBOARD_DIR|SWARMBOARD_URL|BOARD_URL|BOARD_NAME)$/.test(k)) {
            throw new Error(`SAFETY ABORT: worker env carries ${k}`)
          }
        }
        assertSafe({ tmpRoot: cfg.tmpRoot, db: cfg.db, socketPath: cfg.transport === 'daemon' ? cfg.socketPath : null })
        const c0 = performance.now()
        client = await connectAs({
          tmpRoot: cfg.tmpRoot,
          db: cfg.db,
          profile: `bw${cfg.index}`,
          mode: cfg.transport === 'daemon' ? 'daemon' : 'file',
          runDir: cfg.runDir,
          fileTransport: cfg.transport === 'file' ? cfg.fileTransport : undefined,
        })
        if (client.caps.boardId !== cfg.boardId) throw new Error('SAFETY ABORT: connected board id differs from the temp board')
        runner = makeRunner(client, cfg, rec)
        await send({ type: 'ready', connectMs: r2(performance.now() - c0), mode: client.selection.mode })
        return
      }
      if (msg.type === 'go') {
        t0 = performance.now()
        const r = rng(cfg.seed)
        let hb = null
        if (cfg.presence && cfg.heartbeatMs > 0) {
          let hbSlot = 100_000
          hb = setInterval(() => void runner.doOp('presence-hb', hbSlot++), cfg.heartbeatMs)
        }
        let slot = 0
        if (cfg.scenario === 'claim-storm') {
          for (let i = 0; i < 500; i++) {
            const res = await runner.doOp('claim', slot++)
            if (!res.ok) continue
            if (!res.out) break
            await runner.doOp('complete', slot++)
          }
        } else if (cfg.scenario === 'steady') {
          const end = t0 + cfg.durationMs
          while (performance.now() < end) {
            await sleep(cfg.gapMs * (0.5 + r()))
            if (performance.now() >= end) break
            await runner.doOp(pickOp(r), slot++)
          }
        } else {
          for (; slot < cfg.ops; slot++) await runner.doOp(pickOp(r), slot)
        }
        if (hb !== null) clearInterval(hb)
        // Let an in-flight heartbeat settle, then complete every held claim so completed == claimed.
        await sleep(20)
        await runner.drain(200_000)
        const wallMs = performance.now() - t0
        const stats = typeof client.raw.stats === 'function' ? client.raw.stats() : null
        await send({
          type: 'result',
          result: {
            index: cfg.index,
            transport: cfg.transport,
            wallMs: r2(wallMs),
            samples,
            claimed: runner.claimed,
            completed: runner.completed,
            stillHeld: runner.held.length,
            presenceSkipped: runner.presenceSkipped(),
            transportStats: stats,
          },
        })
        await client.close()
        process.exit(0)
      }
    } catch (e) {
      try {
        const cause = e?.cause ? `\ncause: ${String(e.cause?.stack ?? e.cause).slice(0, 1500)}` : ''
        await send({ type: 'error', error: errInfo(e), stack: String(e?.stack ?? '').slice(0, 2000) + cause })
      } finally {
        try {
          await client?.close()
        } catch {
          // ignore
        }
        process.exit(2)
      }
    }
  })
  process.on('disconnect', () => process.exit(3))
}

// ---------------------------------------------------------------------------------------------------------------
// Orchestrator: one run = fresh temp board, optional daemon, N worker processes, audit

async function makeBoard({ seedTasks }) {
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'sbwc-')))
  const db = nodePath.join(tmpRoot, 'b', 'board.db')
  const runDir = nodePath.join(tmpRoot, 'r')
  const socketPath = nodePath.join(runDir, 'b.sock')
  fs.mkdirSync(nodePath.dirname(db), { recursive: true })
  assertSafe({ tmpRoot, db, socketPath })
  if (Buffer.byteLength(socketPath) > 100) throw new Error(`socket path too long: ${socketPath}`)
  const client = await connectAs({ tmpRoot, db, profile: 'bench-setup', mode: 'file' })
  try {
    const root = await client.post(CHAT, { text: 'bench shared thread root' })
    for (let made = 0; made < seedTasks; made += 50) {
      const n = Math.min(50, seedTasks - made)
      await client.tasks.createMany(
        TASKS,
        Array.from({ length: n }, (_, i) => ({ text: `seed task ${made + i}` })),
      )
    }
    return { tmpRoot, db, runDir, socketPath, rootId: root.id, boardId: client.caps.boardId }
  } finally {
    await client.close()
  }
}

async function startDaemon(board) {
  assertSafe({ tmpRoot: board.tmpRoot, db: board.db, socketPath: board.socketPath })
  const { probeDaemon } = await import(HOST_MJS)
  const env = childEnv(board.tmpRoot)
  fs.mkdirSync(env.HOME, { recursive: true })
  const log = fs.openSync(nodePath.join(board.tmpRoot, 'daemon.log'), 'a')
  // No --tcp: the daemon listens on its UDS in tmpRoot only.
  const child = track(
    spawn(process.execPath, [DAEMON_BIN, '--db', board.db, '--run', board.runDir, '--no-idle-exit'], {
      env,
      cwd: board.tmpRoot,
      stdio: ['ignore', log, log],
    }),
  )
  fs.closeSync(log)
  const deadline = Date.now() + 15_000
  for (;;) {
    if (child.exitCode !== null) throw new Error(`daemon exited early (${child.exitCode}); see ${board.tmpRoot}/daemon.log`)
    const probe = await probeDaemon(board.db, { runDirOverride: board.runDir, home: env.HOME, env }).catch(() => null)
    if (probe?.status === 'live') {
      assertSafe({ tmpRoot: board.tmpRoot, db: board.db, socketPath: probe.paths.socketPath })
      if (probe.hello.db.realpath !== realish(board.db)) throw new Error('SAFETY ABORT: daemon serves another db')
      if (probe.hello.tcp !== null) throw new Error('SAFETY ABORT: daemon bound TCP')
      if (probe.hello.pid !== child.pid) throw new Error('SAFETY ABORT: live daemon is not the one this script started')
      return { child, socketPath: probe.paths.socketPath }
    }
    if (Date.now() > deadline) throw new Error('daemon did not come up in 15 s')
    await sleep(50)
  }
}

async function daemonQueueStats(socketPath) {
  const { udsControlRequest } = await import(HOST_MJS)
  const r = await udsControlRequest(socketPath, 'GET', '/_swarm/v1/status', { timeoutMs: 5_000 })
  return r.data?.queueStats ?? null
}

async function stopDaemon(d) {
  if (!d) return
  d.child.kill('SIGTERM')
  if (!(await waitExit(d.child, 15_000))) {
    d.child.kill('SIGKILL')
    await waitExit(d.child, 5_000)
  }
}

function audit(board, results) {
  // Read-only, after every writer has closed.
  return import('node:sqlite').then(({ DatabaseSync }) => {
    assertSafe({ tmpRoot: board.tmpRoot, db: board.db })
    const d = new DatabaseSync(board.db, { readOnly: true })
    try {
      const dupKeys = d
        .prepare(
          `SELECT substr(text, instr(text, '[bk:')) AS k, count(*) AS n FROM board_messages
           WHERE instr(text, '[bk:') > 0 GROUP BY k HAVING n > 1`,
        )
        .all()
      const keyedMessages = d.prepare(`SELECT count(*) AS n FROM board_messages WHERE instr(text, '[bk:') > 0`).get().n
      const states = Object.fromEntries(
        d.prepare(`SELECT state, count(*) AS n FROM board_tasks WHERE channel = ? GROUP BY state`).all(TASKS).map((r) => [r.state, r.n]),
      )
      const claimEvents = d
        .prepare(
          `SELECT json_extract(payload_json, '$.id') AS t, json_extract(payload_json, '$.epoch') AS e, count(*) AS n
           FROM board_events WHERE type = 'task.claimed' GROUP BY t, e HAVING n > 1`,
        )
        .all()
      const completedEvents = d.prepare(`SELECT count(*) AS n FROM board_events WHERE type = 'task.completed'`).get().n
      const seen = new Map()
      let clientDoubleClaims = 0
      let claimedN = 0
      let completedN = 0
      let stillHeld = 0
      for (const r of results) {
        claimedN += r.claimed.length
        completedN += r.completed.length
        stillHeld += r.stillHeld
        for (const c of r.claimed) {
          const k = `${c.id}@${c.epoch}`
          if (seen.has(k)) clientDoubleClaims += 1
          seen.set(k, r.index)
        }
      }
      const okPosts = results.reduce(
        (a, r) => a + r.samples.filter((s) => s.ok && (s.op === 'post' || s.op === 'reply' || s.op === 'task')).length,
        0,
      )
      return {
        keyedMessages,
        okKeyedWrites: okPosts,
        duplicateKeys: dupKeys.length,
        doubleClaimsInDb: claimEvents.length,
        doubleClaimsReported: clientDoubleClaims,
        claimed: claimedN,
        completed: completedN,
        stillHeld,
        completedInDb: states.completed ?? 0,
        completedEvents,
        claimedInDbAtEnd: states.claimed ?? 0,
        taskStates: states,
        ok:
          dupKeys.length === 0 &&
          claimEvents.length === 0 &&
          clientDoubleClaims === 0 &&
          claimedN === completedN &&
          completedEvents === completedN &&
          (states.claimed ?? 0) === 0 &&
          keyedMessages === okPosts,
      }
    } finally {
      d.close()
    }
  })
}

function summarize(samples) {
  const byOp = {}
  const groups = new Map()
  for (const s of samples) {
    if (!groups.has(s.op)) groups.set(s.op, [])
    groups.get(s.op).push(s)
    const w = WRITE_OPS.has(s.op) ? '_writes' : '_reads'
    if (!groups.has(w)) groups.set(w, [])
    groups.get(w).push(s)
    if (!groups.has('_all')) groups.set('_all', [])
    groups.get('_all').push(s)
  }
  for (const [op, xs] of groups) {
    const lat = xs.map((s) => s.ms).sort((a, b) => a - b)
    const errors = {}
    for (const s of xs) if (!s.ok) errors[s.code] = (errors[s.code] ?? 0) + 1
    byOp[op] = {
      count: xs.length,
      ok: xs.filter((s) => s.ok).length,
      errors,
      busyRetries: xs.reduce((a, s) => a + s.retries, 0),
      opsRetried: xs.filter((s) => s.retries > 0).length,
      giveUps: xs.reduce((a, s) => a + s.giveUps, 0),
      mean: r2(lat.reduce((a, b) => a + b, 0) / Math.max(1, lat.length)),
      p50: r2(quantile(lat, 0.5)),
      p95: r2(quantile(lat, 0.95)),
      p99: r2(quantile(lat, 0.99)),
      max: r2(lat[lat.length - 1] ?? null),
    }
  }
  return byOp
}

async function runOnce({ scenario, path, workers, ops, opts, runIndex, variant }) {
  const seedTasks = scenario === 'claim-storm' ? 64 : 32
  const board = await makeBoard({ seedTasks })
  const runTag = `r${runIndex}${variant ? `.${variant}` : ''}`
  let daemon = null
  const procs = []
  try {
    const needsDaemon = path === 'daemon' || path === 'mixed'
    if (needsDaemon) daemon = await startDaemon(board)
    const transports = Array.from({ length: workers }, (_, i) =>
      path === 'daemon' ? 'daemon' : path === 'mixed' ? (i % 2 === 0 ? 'file' : 'daemon') : 'file',
    )
    const fileTransport =
      path === 'file-noretry'
        ? { busyBudgetMs: 0, ...(opts.busyTimeoutMs !== undefined ? { busyTimeoutMs: opts.busyTimeoutMs } : {}) }
        : {
            ...(opts.busyTimeoutMs !== undefined ? { busyTimeoutMs: opts.busyTimeoutMs } : {}),
            ...(opts.budgetMs !== undefined ? { busyBudgetMs: opts.budgetMs } : {}),
            ...(opts.backoffBaseMs !== undefined || opts.backoffCapMs !== undefined
              ? {
                  busyBackoff: {
                    ...(opts.backoffBaseMs !== undefined ? { baseMs: opts.backoffBaseMs } : {}),
                    ...(opts.backoffCapMs !== undefined ? { capMs: opts.backoffCapMs } : {}),
                  },
                }
              : {}),
          }
    const presence = scenario === 'presence' ? variant === 'presence-on' : true
    const heartbeatMs =
      scenario === 'steady' ? opts.heartbeatMs : scenario === 'presence' && variant === 'presence-on' ? 1_000 : 0
    const readies = []
    const results = []
    const errors = []
    for (let i = 0; i < workers; i++) {
      const env = childEnv(board.tmpRoot, { SWARMBOARD_AGENT: `bw${i}` })
      const child = track(fork(SCRIPT, ['__worker'], { env, cwd: board.tmpRoot, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }))
      procs.push(child)
      readies.push(
        new Promise((resolve, reject) => {
          child.on('message', (m) => {
            if (m.type === 'ready') resolve(m)
            else if (m.type === 'result') results.push(m.result)
            else if (m.type === 'error') {
              errors.push({ worker: i, ...m })
              reject(new Error(`worker ${i}: ${m.error.code}: ${m.error.message}\n${m.stack}`))
            }
          })
          child.once('exit', (code) => {
            if (code !== 0) reject(new Error(`worker ${i} exited ${code}`))
          })
        }),
      )
      child.send({
        type: 'init',
        cfg: {
          index: i,
          workers,
          liveRoots: liveRoots(),
          tmpRoot: board.tmpRoot,
          db: board.db,
          runDir: board.runDir,
          socketPath: board.socketPath,
          boardId: board.boardId,
          rootId: board.rootId,
          transport: transports[i],
          fileTransport,
          scenario,
          ops,
          seed: 0x5eed0000 + i * 7919,
          runTag,
          presence,
          heartbeatMs,
          presenceSkipUnchanged: opts.presenceSkipUnchanged === true,
          durationMs: opts.steadySeconds * 1000,
          gapMs: 2_000,
        },
      })
    }
    const timeoutMs = scenario === 'steady' ? opts.steadySeconds * 1000 + 120_000 : 180_000
    const withTimeout = (p, ms, what) =>
      Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what} timed out`)), ms).unref())])
    const readyMsgs = await withTimeout(Promise.all(readies), 60_000, 'worker connect')
    const exits = procs.map((c) => waitExit(c, timeoutMs))
    const goAt = performance.now()
    for (const c of procs) c.send({ type: 'go' })
    await withTimeout(Promise.all(exits), timeoutMs + 5_000, 'run')
    const wallMs = performance.now() - goAt
    if (errors.length > 0) throw new Error(`worker errors: ${JSON.stringify(errors.map((e) => e.error))}`)
    if (results.length !== workers) throw new Error(`only ${results.length}/${workers} results`)
    const queue = daemon ? await daemonQueueStats(daemon.socketPath) : null
    await stopDaemon(daemon)
    daemon = null
    const allSamples = results.flatMap((r) => r.samples.map((s) => ({ ...s, transport: r.transport })))
    const byOp = summarize(allSamples)
    const byTransport = path === 'mixed'
      ? {
          file: summarize(allSamples.filter((s) => s.transport === 'file'))._writes ?? null,
          daemon: summarize(allSamples.filter((s) => s.transport === 'daemon'))._writes ?? null,
        }
      : null
    const okWrites = allSamples.filter((s) => s.ok && WRITE_OPS.has(s.op)).length
    const auditResult = await audit(board, results)
    return {
      scenario,
      path,
      workers,
      variant: variant ?? null,
      run: runIndex,
      wallMs: r2(wallMs),
      writeThroughputPerS: r2(okWrites / (wallMs / 1000)),
      connectMs: { p50: r2(median(readyMsgs.map((m) => m.connectMs))), max: r2(Math.max(...readyMsgs.map((m) => m.connectMs))) },
      byOp,
      byTransport,
      presenceSkipped: results.reduce((a, r) => a + r.presenceSkipped, 0),
      transportStats: results.map((r) => r.transportStats),
      queue: queue
        ? {
            ...queue,
            waitMsMean: r2(queue.waitCount > 0 ? queue.waitMsTotal / queue.waitCount : 0),
            runMsMean: r2(queue.waitCount > 0 ? queue.runMsTotal / queue.waitCount : 0),
            waitMsMax: r2(queue.waitMsMax),
            runMsMax: r2(queue.runMsMax),
            waitMsTotal: r2(queue.waitMsTotal),
            runMsTotal: r2(queue.runMsTotal),
          }
        : null,
      audit: auditResult,
    }
  } finally {
    for (const c of procs) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL')
    await Promise.all(procs.map((c) => waitExit(c, 5_000)))
    await stopDaemon(daemon)
    if (!opts.keep) fs.rmSync(board.tmpRoot, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Transaction profile: one uncontended process, BEGIN IMMEDIATE..COMMIT per op type (Mode 0, same dispatch)

async function txProfile({ n = 200, keep = false } = {}) {
  const { SqliteUnifiedStore, BoardService, createLocalCaller } = await import(CORE_MJS)
  const { connect } = await import(HOST_MJS)
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'sbwc-')))
  const db = nodePath.join(tmpRoot, 'board.db')
  assertSafe({ tmpRoot, db })
  let label = 'setup'
  let begin = 0
  const tx = new Map()
  const store = new SqliteUnifiedStore({
    path: db,
    testHooks: {
      onBeginImmediate: () => {
        begin = performance.now()
      },
      afterCommit: () => {
        const d = performance.now() - begin
        if (!tx.has(label)) tx.set(label, [])
        tx.get(label).push(d)
      },
    },
  })
  const board = new BoardService(store)
  const client = await connect({ service: board, caller: createLocalCaller({ userId: 'bench', profile: 'bw0', member: true }) })
  try {
    const root = await client.post(CHAT, { text: 'root' })
    const cfg = { index: 0, workers: 1, runTag: 'tx', rootId: root.id, presence: true }
    const calls = new Map()
    const rec = (s) => {
      if (!calls.has(s.op)) calls.set(s.op, [])
      calls.get(s.op).push(s.ms)
    }
    const runner = makeRunner(client, cfg, (s) => {
      rec(s)
    })
    // Seed claimable tasks so each claim finds one.
    await client.tasks.createMany(TASKS, Array.from({ length: 50 }, (_, i) => ({ text: `seed ${i}` })))
    const order = ['post', 'reply', 'task', 'claim', 'complete', 'presence', 'inbox']
    let slot = 0
    for (let i = 0; i < n; i++) {
      for (const op of order) {
        label = op === 'inbox' ? 'ack' : op
        await runner.doOp(op, slot++)
      }
    }
    const out = {}
    for (const [op, xs] of tx) {
      if (op === 'setup') continue
      const s = [...xs].sort((a, b) => a - b)
      const c = (calls.get(op) ?? []).sort((a, b) => a - b)
      out[op] = {
        transactions: s.length,
        txMean: r2(s.reduce((a, b) => a + b, 0) / s.length),
        txP50: r2(quantile(s, 0.5)),
        txP99: r2(quantile(s, 0.99)),
        callMean: c.length ? r2(c.reduce((a, b) => a + b, 0) / c.length) : null,
        callP99: c.length ? r2(quantile(c, 0.99)) : null,
      }
    }
    return { n, perOp: out }
  } finally {
    await client.close()
    store.close()
    if (!keep) fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------------------------------------------
// CLI

function parseArgs(argv) {
  const o = {
    scenario: 'all',
    paths: PATHS,
    workers: null,
    ops: 40,
    runs: 3,
    out: null,
    busyTimeoutMs: undefined,
    budgetMs: undefined,
    steadySeconds: 60,
    heartbeatMs: 5_000,
    presenceSkipUnchanged: false,
    keep: false,
    label: null,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const v = () => {
      const x = argv[++i]
      if (x === undefined) throw new Error(`missing value for ${a}`)
      return x
    }
    const num = () => {
      const x = v()
      const n = Number(x)
      if (x.trim() === '' || !Number.isFinite(n) || n < 0) throw new Error(`${a} needs a non-negative number, got "${x}"`)
      return n
    }
    switch (a) {
      case '--scenario': o.scenario = v(); break
      case '--paths': o.paths = v().split(',').map((s) => s.trim()).filter(Boolean); break
      case '--workers': o.workers = v().split(',').map((x) => { const n = Number(x); if (!Number.isInteger(n) || n < 1) throw new Error(`--workers needs positive integers, got "${x}"`); return n }); break
      case '--ops': o.ops = num(); break
      case '--runs': o.runs = num(); break
      case '--out': o.out = v(); break
      case '--busy-timeout-ms': o.busyTimeoutMs = num(); break
      case '--budget-ms': o.budgetMs = num(); break
      case '--backoff-base-ms': o.backoffBaseMs = num(); break
      case '--backoff-cap-ms': o.backoffCapMs = num(); break
      case '--steady-seconds': o.steadySeconds = num(); break
      case '--heartbeat-ms': o.heartbeatMs = num(); break
      case '--presence-skip-unchanged': o.presenceSkipUnchanged = true; break
      case '--keep': o.keep = true; break
      case '--label': o.label = v(); break
      case '-h':
      case '--help':
        process.stdout.write(
          'node scripts/bench-write-contention.mjs [--scenario burst|claim-storm|steady|presence|txprofile|all]\n' +
            '  [--paths file,file-noretry,daemon,mixed] [--workers 8,16] [--ops 40] [--runs 3] [--out results.json]\n' +
            '  [--busy-timeout-ms N] [--budget-ms N] [--backoff-base-ms N] [--backoff-cap-ms N] [--steady-seconds 60] [--heartbeat-ms 5000]\n' +
            '  [--presence-skip-unchanged] [--keep] [--label text]\n',
        )
        process.exit(0)
      default:
        throw new Error(`unknown flag ${a}`)
    }
  }
  for (const p of o.paths) if (!PATHS.includes(p)) throw new Error(`unknown path ${p}`)
  return o
}

function cellsFor(o) {
  const cells = []
  const want = (s) => o.scenario === 'all' || o.scenario === s
  if (want('burst')) for (const w of o.workers ?? [8, 16]) for (const p of o.paths) cells.push({ scenario: 'burst', path: p, workers: w, runs: o.runs })
  if (want('claim-storm')) for (const p of o.paths) cells.push({ scenario: 'claim-storm', path: p, workers: (o.workers ?? [16])[0], runs: o.runs })
  if (want('presence'))
    for (const variant of ['presence-on', 'presence-off'])
      for (const p of o.paths) cells.push({ scenario: 'presence', path: p, workers: (o.workers ?? [8])[0], runs: o.runs, variant })
  if (want('steady')) for (const p of o.paths) cells.push({ scenario: 'steady', path: p, workers: (o.workers ?? [8])[0], runs: o.scenario === 'all' ? 1 : o.runs })
  return cells
}

const fmt = (x) => (x === null || x === undefined ? '-' : String(x))

function markdown(doc) {
  const lines = []
  lines.push(`# Write contention benchmark${doc.meta.label ? ` (${doc.meta.label})` : ''}`)
  lines.push('')
  lines.push(`Node ${doc.meta.node}, SQLite ${doc.meta.sqlite}, ${doc.meta.cpus} CPUs (${doc.meta.cpuModel}), load ${doc.meta.loadavg.join(' / ')} at start`)
  lines.push(`Options: ${JSON.stringify(doc.meta.options)}`)
  if (doc.txProfile) {
    lines.push('')
    lines.push(`## Uncontended write transaction (BEGIN IMMEDIATE..COMMIT), n=${doc.txProfile.n} per op`)
    lines.push('')
    lines.push('| op | tx mean ms | tx p50 | tx p99 | call mean ms | call p99 |')
    lines.push('|---|---|---|---|---|---|')
    for (const [op, s] of Object.entries(doc.txProfile.perOp)) {
      lines.push(`| ${op} | ${s.txMean} | ${s.txP50} | ${s.txP99} | ${fmt(s.callMean)} | ${fmt(s.callP99)} |`)
    }
  }
  if (doc.cells.length > 0) {
    lines.push('')
    lines.push('## Cell summary (median run by all-write p99; worst run = highest all-write p99)')
    lines.push('')
    lines.push('| scenario | path | workers | variant | runs | wall ms | writes/s | write p50 | write p95 | write p99 | write max | worst-run p99 | write errors | busy retries | give-ups | queue HWM | queue wait mean/max ms | audit |')
    lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
    for (const c of doc.cells) {
      const m = c.median
      const w = m.byOp._writes ?? {}
      const errs = Object.entries(w.errors ?? {}).map(([k, v]) => `${k}:${v}`).join(' ') || '0'
      const q = m.queue ? `${m.queue.highWater}` : '-'
      const qw = m.queue ? `${m.queue.waitMsMean} / ${m.queue.waitMsMax}` : '-'
      lines.push(
        `| ${c.scenario} | ${c.path} | ${c.workers} | ${fmt(c.variant)} | ${c.runs.length} | ${m.wallMs} | ${m.writeThroughputPerS} | ${w.p50} | ${w.p95} | ${w.p99} | ${w.max} | ${c.worst.byOp._writes?.p99} | ${errs} | ${w.busyRetries} | ${w.giveUps} | ${q} | ${qw} | ${m.audit.ok ? 'ok' : 'FAIL'} |`,
      )
    }
    lines.push('')
    lines.push('## Per-op latency, median run (ms)')
    for (const c of doc.cells) {
      lines.push('')
      lines.push(`### ${c.scenario} / ${c.path} / ${c.workers} workers${c.variant ? ` / ${c.variant}` : ''}`)
      lines.push('')
      lines.push('| op | count | ok | errors | busy retries | ops retried | give-ups | p50 | p95 | p99 | max |')
      lines.push('|---|---|---|---|---|---|---|---|---|---|---|')
      const order = ['post', 'reply', 'task', 'claim', 'complete', 'presence', 'presence-hb', 'ack', 'inbox', '_writes', '_reads', '_all']
      const rows = Object.entries(c.median.byOp).sort(([a], [b]) => order.indexOf(a) - order.indexOf(b))
      for (const [op, s] of rows) {
        const errs = Object.entries(s.errors).map(([k, v]) => `${k}:${v}`).join(' ') || '0'
        lines.push(`| ${op} | ${s.count} | ${s.ok} | ${errs} | ${s.busyRetries} | ${s.opsRetried} | ${s.giveUps} | ${s.p50} | ${s.p95} | ${s.p99} | ${s.max} |`)
      }
      if (c.median.byTransport) {
        for (const [t, s] of Object.entries(c.median.byTransport)) {
          if (s) lines.push(`| (writes via ${t}) | ${s.count} | ${s.ok} | - | ${s.busyRetries} | ${s.opsRetried} | ${s.giveUps} | ${s.p50} | ${s.p95} | ${s.p99} | ${s.max} |`)
        }
      }
    }
  }
  return lines.join('\n') + '\n'
}

async function orchestratorMain(argv) {
  const o = parseArgs(argv)
  for (const f of [HOST_MJS, CLIENT_MJS, CORE_MJS, DAEMON_BIN]) {
    if (!fs.existsSync(f)) throw new Error(`missing ${f}: run pnpm build first`)
  }
  // Capture where the live board lives before scrubbing; our own process never reads it either.
  liveRoots()
  for (const k of Object.keys(process.env)) if (SCRUB.test(k)) delete process.env[k]
  const onSignal = (sig) => {
    killAll()
    process.exit(sig === 'SIGINT' ? 130 : 143)
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  process.on('exit', () => killAll())

  const { DatabaseSync } = await import('node:sqlite')
  const sqliteVersion = new DatabaseSync(':memory:').prepare('select sqlite_version() AS v').get().v
  const doc = {
    meta: {
      label: o.label,
      startedAt: new Date().toISOString(),
      node: process.version,
      sqlite: sqliteVersion,
      cpus: os.cpus().length,
      cpuModel: os.cpus()[0]?.model ?? 'unknown',
      loadavg: os.loadavg().map((x) => r2(x)),
      platform: `${process.platform} ${os.release()}`,
      options: { ...o },
    },
    txProfile: null,
    cells: [],
  }
  if (o.scenario === 'all' || o.scenario === 'txprofile') {
    process.stderr.write('[bench] txprofile\n')
    doc.txProfile = await txProfile({ keep: o.keep })
  }
  for (const cell of cellsFor(o)) {
    const runs = []
    for (let i = 0; i < cell.runs; i++) {
      process.stderr.write(`[bench] ${cell.scenario} ${cell.path} w=${cell.workers}${cell.variant ? ` ${cell.variant}` : ''} run ${i + 1}/${cell.runs}\n`)
      const r = await runOnce({ ...cell, ops: o.ops, opts: o, runIndex: i, variant: cell.variant })
      process.stderr.write(
        `[bench]   wall=${r.wallMs}ms writes p99=${r.byOp._writes?.p99} max=${r.byOp._writes?.max} errors=${JSON.stringify(r.byOp._writes?.errors)} retries=${r.byOp._writes?.busyRetries} audit=${r.audit.ok}\n`,
      )
      runs.push(r)
    }
    const sorted = [...runs].sort((a, b) => (a.byOp._writes?.p99 ?? 0) - (b.byOp._writes?.p99 ?? 0))
    doc.cells.push({
      ...cell,
      runs,
      median: sorted[Math.floor((sorted.length - 1) / 2)],
      worst: sorted[sorted.length - 1],
    })
  }
  doc.meta.finishedAt = new Date().toISOString()
  const md = markdown(doc)
  if (o.out) {
    fs.mkdirSync(nodePath.dirname(nodePath.resolve(o.out)), { recursive: true })
    fs.writeFileSync(o.out, JSON.stringify(doc, null, 2))
    fs.writeFileSync(o.out.replace(/\.json$/, '') + '.md', md)
  }
  // One JSON document (cell summaries: median run per-op stats plus the worst run's write p99); --out has every run.
  const summary = {
    meta: doc.meta,
    txProfile: doc.txProfile,
    cells: doc.cells.map((c) => ({
      scenario: c.scenario,
      path: c.path,
      workers: c.workers,
      variant: c.variant ?? null,
      runs: c.runs.length,
      median: { wallMs: c.median.wallMs, writeThroughputPerS: c.median.writeThroughputPerS, byOp: c.median.byOp, byTransport: c.median.byTransport, queue: c.median.queue, audit: c.median.audit },
      worst: { run: c.worst.run, writeP99: c.worst.byOp._writes?.p99 ?? null, writeMax: c.worst.byOp._writes?.max ?? null },
      auditAllRuns: c.runs.every((r) => r.audit.ok),
    })),
  }
  process.stdout.write(JSON.stringify(summary) + '\n')
  process.stdout.write(md)
}

if (process.argv[2] === '__worker') {
  await workerMain()
} else {
  try {
    await orchestratorMain(process.argv.slice(2))
  } catch (e) {
    killAll()
    process.stderr.write(`[bench] ${e?.stack ?? e}\n`)
    process.exit(1)
  }
}
