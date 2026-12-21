// Windows named-pipe daemon lifecycle hardening (DAEMON-1..6, DAEMON-8, FS-1/DAEMON-5, FS-8). Every Windows change is
// gated on the pipe transport or an injectable platform; each block below also pins the former POSIX/UDS behavior.
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import { createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isPortInUseError } from '../../../src/cli/output.ts'
import { PROTOCOL_VERSION } from '../../../src/client/version.ts'
import { linkBinScripts, pipeInUseError } from '../../../src/host/bin/swarmboard.ts'
import { isBusyPipeDaemon } from '../../../src/host/daemon/election.ts'
import {
  boardKeyFor,
  daemonPaths,
  daemonSpawnOptions,
  daemonStatus,
  ensureDaemon,
  isPidAlive,
  probeDaemon,
  probeUdsHelloDetailed,
  readEndpoint,
  runDaemonServer,
  scrubDaemonEnv,
  siblingPipePaths,
  stopDaemon,
  writeEndpointAtomic,
  type DaemonHandle,
  type DaemonPaths,
  type EndpointRecord,
} from '../../../src/host/daemon/index.ts'
import { boardPaths } from '../../../src/host/layout.ts'
import { IS_WIN } from '../../platform.ts'

const tempDirs: string[] = []
const children: ChildProcess[] = []
const servers: Array<HttpServer | NetServer> = []
const heldSockets: Socket[] = []
const handles: DaemonHandle[] = []

function makeShortTmp(prefix = 'cbw-'): string {
  // .native: the CI runner's TEMP is an 8.3 short path (RUNNER~1); the board key and sidecars use the long form.
  const dir = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), prefix))
  tempDirs.push(dir)
  return dir
}

function makeDb(dir: string, name = 'board.db'): string {
  const db = join(dir, name)
  fs.writeFileSync(db, '', { mode: 0o600 })
  return db
}

function spawnSleeper(): number {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
  children.push(child)
  return child.pid!
}

async function waitDead(pid: number, ms = 3_000): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (!isPidAlive(pid)) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return !isPidAlive(pid)
}

/** A stand-in daemon entrypoint: records its cwd and argv next to itself, then exits 1 (a failed start). */
function writeRecorder(dir: string): { readonly script: string; readonly out: string } {
  const script = join(dir, 'rec-daemon.mjs')
  fs.writeFileSync(
    script,
    "import * as fs from 'node:fs'\n" +
      "fs.writeFileSync(new URL('./rec.json', import.meta.url), JSON.stringify({ cwd: process.cwd(), script: process.argv[1], argv: process.argv.slice(2) }))\n" +
      'process.exit(1)\n',
  )
  return { script, out: join(dir, 'rec.json') }
}

function fakeEndpoint(paths: DaemonPaths, pid: number): EndpointRecord {
  return {
    protocol: [PROTOCOL_VERSION, PROTOCOL_VERSION],
    build: 'swarmboard test',
    pid,
    nonce: `n-${pid}`,
    socket: paths.transport === 'pipe' ? paths.socketPath : 'b.sock',
    boardId: null,
    instanceId: null,
    schema: 0,
    db: { realpath: paths.dbRealpath, dev: paths.dbDev, ino: paths.dbIno },
    tcp: null,
    startedAt: new Date().toISOString(),
    idleExitS: 600,
  }
}

/** Accepts connections on `path` and never answers: a daemon whose event loop is blocked. */
async function silentServer(path: string): Promise<NetServer> {
  const server = createNetServer((sock) => {
    heldSockets.push(sock)
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => resolve())
  })
  return server
}

interface FakeDaemon {
  readonly server: HttpServer
  readonly retires: Array<{ readonly authorization: string | undefined }>
}

/** Answers hello for `pid` like a real daemon of `paths`; POST retire is recorded and then runs `onRetire`. */
async function fakeHelloDaemon(paths: DaemonPaths, pid: number, onRetire?: (server: HttpServer) => void): Promise<FakeDaemon> {
  const retires: Array<{ authorization: string | undefined }> = []
  const bp = boardPaths(paths.dbRealpath)
  const hello = {
    protocol: [PROTOCOL_VERSION, PROTOCOL_VERSION],
    build: 'swarmboard test',
    pid,
    nonce: `n-${pid}`,
    boardId: null,
    instanceId: null,
    schema: 0,
    db: { realpath: paths.dbRealpath, dev: paths.dbDev, ino: paths.dbIno },
    sidecars: { wakeup: bp.wakeup, jsonl: bp.jsonl },
    tcp: null,
    startedAt: new Date().toISOString(),
    idleExitS: 600,
    capabilities: [],
  }
  const server = createHttpServer((req, res) => {
    if (req.method === 'GET' && req.url === '/_swarm/v1/hello') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(hello))
      return
    }
    if (req.method === 'POST' && req.url === '/_swarm/v1/retire') {
      retires.push({ authorization: req.headers.authorization })
      req.resume()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"retiring":true}')
      if (onRetire) setImmediate(() => onRetire(server))
      return
    }
    res.writeHead(404)
    res.end()
  })
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(paths.socketPath, () => resolve())
  })
  return { server, retires }
}

function closeNow(server: HttpServer): void {
  server.close()
  server.closeAllConnections()
}

afterEach(async () => {
  while (handles.length > 0) await handles.pop()!.close().catch(() => {})
  while (heldSockets.length > 0) heldSockets.pop()!.destroy()
  while (servers.length > 0) {
    const s = servers.pop()!
    if ('closeAllConnections' in s) s.closeAllConnections()
    await new Promise<void>((r) => s.close(() => r()))
  }
  while (children.length > 0) {
    const c = children.pop()!
    if (c.pid !== undefined && isPidAlive(c.pid)) c.kill('SIGKILL')
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

describe('FS-1 / DAEMON-5 boardKey canonicalization', () => {
  it('POSIX keys are byte-identical: golden values, and the JS realpath is what gets hashed off win32', () => {
    // Golden values captured from the pre-change implementation.
    expect(boardKeyFor('/x', { realpath: '/Users/ada/proj/.swarmboard/board.db', stat: { dev: 16777234, ino: 123456789 }, uid: 501 }).boardKey).toBe('a43d46456459b89e3f56')
    expect(boardKeyFor('/x', { platform: 'darwin', realpath: '/Users/ada/proj/.swarmboard/board.db', stat: { dev: 16777234, ino: 123456789 }, uid: 501 }).boardKey).toBe('a43d46456459b89e3f56')
    expect(boardKeyFor('/x', { platform: 'linux', realpath: '/home/ada/.local/state/swarmboard/board.db', stat: { dev: 2049n, ino: 9007199254740993n }, uid: 1000 }).boardKey).toBe('fa6fe2fdc539a6dbeb77')

    const dir = makeShortTmp()
    const db = makeDb(dir)
    const st = fs.statSync(db)
    for (const platform of ['darwin', 'linux'] as const) {
      const info = boardKeyFor(db, { platform, uid: 501 })
      expect(info.realpath).toBe(fs.realpathSync(db))
      const want = createHash('sha256')
        .update(`${fs.realpathSync(db)}\0${Number(st.dev)}:${Number(st.ino)}\x00501`, 'utf8')
        .digest('hex')
        .slice(0, 20)
      expect(info.boardKey).toBe(want)
    }
  })

  it.runIf(IS_WIN)('win32: drive-letter and directory case variants of one db share one key, pipe and run dir; the POSIX derivation still splits them', () => {
    const dir = makeShortTmp('cbw-Case-')
    fs.mkdirSync(join(dir, 'Sub'))
    const db = makeDb(join(dir, 'Sub'))
    const variants = [
      db,
      db[0]!.toLowerCase() + db.slice(1),
      db.replace('\\Sub\\', '\\SUB\\'),
      (db[0]!.toLowerCase() + db.slice(1)).replace('\\Sub\\', '\\sub\\').replace('cbw-Case-', 'CBW-case-'),
    ]
    const winKeys = new Set(variants.map((v) => boardKeyFor(v, { platform: 'win32' }).boardKey))
    expect(winKeys.size).toBe(1)
    expect(boardKeyFor(variants[1]!, { platform: 'win32' }).realpath).toBe(fs.realpathSync.native(db))
    const pipes = new Set(variants.map((v) => daemonPaths(v).socketPath))
    expect(pipes.size).toBe(1)

    // The former derivation (still used off win32) keyed each casing separately.
    const posixKeys = new Set(variants.map((v) => boardKeyFor(v, { platform: 'linux' }).boardKey))
    expect(posixKeys.size).toBe(variants.length)
  })

  it.runIf(IS_WIN)('win32: probeDaemon accepts a daemon whose sidecar paths differ only in case (started as c:\\...)', async () => {
    const dir = makeShortTmp()
    const db = join(dir, 'board.db')
    const runDir = join(dir, 'run')
    const handle = await runDaemonServer({ db: db[0]!.toLowerCase() + db.slice(1), runDir, tick: 'off' })
    handles.push(handle)
    const probe = await probeDaemon(db, { runDirOverride: runDir })
    expect(probe.status).toBe('live')
    expect(handle.hello.sidecars.wakeup).not.toBe(boardPaths(probe.paths!.dbRealpath).wakeup)
    expect(handle.hello.sidecars.wakeup.toLowerCase()).toBe(boardPaths(probe.paths!.dbRealpath).wakeup.toLowerCase())
  })
})

describe('DAEMON-1 detached daemon cwd', () => {
  it('UDS spawn options are exactly the former literal (inherited cwd); the pipe daemon runs in its run dir', () => {
    const dir = makeShortTmp()
    const db = makeDb(dir)
    const env = { PATH: '/usr/bin', HOME: '/Users/test', SWARMBOARD_TOKEN: 'secret', FUSION_AGENT_ID: 'f1' }
    for (const platform of ['darwin', 'linux'] as const) {
      const uds = daemonPaths(db, { platform, home: '/Users/test', env: {} })
      expect(uds.transport).toBe('uds')
      expect(daemonSpawnOptions(uds, env, 7)).toStrictEqual({
        detached: true,
        stdio: ['ignore', 7, 7],
        windowsHide: true,
        env: scrubDaemonEnv(env),
      })
    }
    const pipe = daemonPaths(db, {
      platform: 'win32',
      home: 'C:\\Users\\test',
      env: { LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' },
    })
    expect(pipe.transport).toBe('pipe')
    expect(daemonSpawnOptions(pipe, env, 7)).toStrictEqual({
      detached: true,
      stdio: ['ignore', 7, 7],
      windowsHide: true,
      env: scrubDaemonEnv(env),
      cwd: pipe.runDir,
    })
  })

  it.runIf(IS_WIN)('win32: the spawned daemon gets cwd = run dir and an absolute script even from a relative override; a no-listener endpoint is still replaced', async () => {
    const dir = makeShortTmp()
    const db = makeDb(dir)
    const runDir = join(dir, 'run')
    fs.mkdirSync(runDir)
    const paths = daemonPaths(db, { runDirOverride: runDir })
    // A stale endpoint whose pipe does not exist (ENOENT) is still "no daemon": election unlinks it and spawns.
    writeEndpointAtomic(paths, fakeEndpoint(paths, 999_999_999))
    const rec = writeRecorder(dir)
    const err = await ensureDaemon(db, {
      runDirOverride: runDir,
      daemonScript: relative(process.cwd(), rec.script),
      spawnTimeoutMs: 5_000,
      ignoreBackoff: true,
    }).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'daemon_unavailable' })
    const got = JSON.parse(fs.readFileSync(rec.out, 'utf8')) as { cwd: string; script: string }
    expect(got.cwd.toLowerCase()).toBe(runDir.toLowerCase())
    expect(got.script.toLowerCase()).toBe(rec.script.toLowerCase())
    expect(fs.existsSync(paths.endpointFile)).toBe(false)
  }, 20_000)

  it.skipIf(IS_WIN)('UDS keeps the former election: a hello timeout is stale, the replacement spawns in the caller cwd, backoff is written', async () => {
    const dir = makeShortTmp()
    const db = makeDb(dir)
    const runDir = join(dir, 'run')
    fs.mkdirSync(runDir, { mode: 0o700 })
    const paths = daemonPaths(db, { runDirOverride: runDir })
    await silentServer(paths.socketPath)
    writeEndpointAtomic(paths, fakeEndpoint(paths, 999_999_999))
    const rec = writeRecorder(dir)
    const err = await ensureDaemon(db, {
      runDirOverride: runDir,
      daemonScript: rec.script,
      helloTimeoutMs: 200,
      spawnTimeoutMs: 3_000,
      ignoreBackoff: true,
    }).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'daemon_unavailable' })
    expect(fs.existsSync(paths.endpointFile)).toBe(false)
    expect(fs.existsSync(paths.backoffFile)).toBe(true)
    const got = JSON.parse(fs.readFileSync(rec.out, 'utf8')) as { cwd: string }
    expect(got.cwd).toBe(process.cwd())
  }, 20_000)
})

describe('DAEMON-2 busy pipe daemon is not stolen', () => {
  it('only a pipe hello timeout counts as busy; UDS timeouts and missing listeners stay plain stale', () => {
    const dir = makeShortTmp()
    const db = makeDb(dir)
    const pipe = daemonPaths(db, { platform: 'win32', home: 'C:\\Users\\t', env: { LOCALAPPDATA: 'C:\\Users\\t\\AppData\\Local' } })
    const uds = daemonPaths(db, { platform: 'darwin', home: '/Users/t' })
    const ep = fakeEndpoint(pipe, 4242)
    expect(isBusyPipeDaemon({ status: 'stale', paths: pipe, endpoint: ep, unreachable: 'timeout' })).toBe(true)
    expect(isBusyPipeDaemon({ status: 'stale', paths: pipe, endpoint: ep, unreachable: 'no_listener' })).toBe(false)
    expect(isBusyPipeDaemon({ status: 'stale', paths: pipe, endpoint: ep, unreachable: 'error' })).toBe(false)
    expect(isBusyPipeDaemon({ status: 'stale', paths: uds, endpoint: ep, unreachable: 'timeout' })).toBe(false)
    expect(isBusyPipeDaemon({ status: 'stale', paths: uds, endpoint: ep })).toBe(false)
    expect(isBusyPipeDaemon({ status: 'absent', paths: pipe })).toBe(false)
  })

  it('UDS: probeDaemon keeps the former stale result shape (no unreachable field)', async () => {
    const dir = makeShortTmp()
    const db = makeDb(dir)
    const runDir = join(dir, 'run')
    fs.mkdirSync(runDir, { mode: 0o700 })
    const opts = { platform: 'darwin' as const, home: dir, runDirOverride: runDir }
    const paths = daemonPaths(db, opts)
    writeEndpointAtomic(paths, fakeEndpoint(paths, 999_999_999))
    const probe = await probeDaemon(db, { ...opts, helloTimeoutMs: 300 })
    expect(probe).toStrictEqual({ status: 'stale', paths, endpoint: readEndpoint(paths) })
  })

  it('probeUdsHelloDetailed tells a missing listener from a silent one', async () => {
    const dir = makeShortTmp()
    const ipc = (name: string): string => (IS_WIN ? `\\\\.\\pipe\\sbt-${randomBytes(6).toString('hex')}` : join(dir, `${name}.sock`))
    const t0 = Date.now()
    expect(await probeUdsHelloDetailed(ipc('missing'), 2_000)).toMatchObject({ kind: 'no_listener' })
    expect(Date.now() - t0).toBeLessThan(1_500)
    const silent = ipc('silent')
    await silentServer(silent)
    expect(await probeUdsHelloDetailed(silent, 300)).toStrictEqual({ kind: 'timeout', code: null })
  })

  it.runIf(IS_WIN)('win32: a daemon holding its pipe without answering is waited on: endpoint.json kept, nothing spawned, no backoff', async () => {
    const dir = makeShortTmp()
    const db = makeDb(dir)
    const runDir = join(dir, 'run')
    fs.mkdirSync(runDir)
    const paths = daemonPaths(db, { runDirOverride: runDir })
    const pid = spawnSleeper()
    writeEndpointAtomic(paths, fakeEndpoint(paths, pid))
    await silentServer(paths.socketPath)
    const rec = writeRecorder(dir)
    const t0 = Date.now()
    const err = await ensureDaemon(db, {
      runDirOverride: runDir,
      daemonScript: rec.script,
      helloTimeoutMs: 300,
      spawnTimeoutMs: 1_000,
    }).catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'daemon_unavailable', details: { reason: 'daemon_busy', pid } })
    expect(Date.now() - t0).toBeGreaterThanOrEqual(6_000)
    expect(readEndpoint(paths)?.pid).toBe(pid)
    expect(fs.existsSync(paths.backoffFile)).toBe(false)
    expect(fs.existsSync(rec.out)).toBe(false)
    expect(isPidAlive(pid)).toBe(true)
  }, 30_000)
})

describe('DAEMON-3 / DAEMON-4 stopDaemon on the pipe', () => {
  it('pipe: no daemon on record means no token is minted', async () => {
    const dir = makeShortTmp()
    const db = makeDb(dir)
    let mints = 0
    const res = await stopDaemon(db, {
      platform: 'win32',
      home: dir,
      env: { LOCALAPPDATA: join(dir, 'la') },
      mintToken: async () => {
        mints += 1
        return 'tok'
      },
    })
    expect(res).toStrictEqual({ stopped: false, pid: null })
    expect(mints).toBe(0)
  })

  it.runIf(IS_WIN)('win32: a stale endpoint naming a live unrelated PID with no pipe is cleaned up and the PID is never killed', async () => {
    const dir = makeShortTmp()
    const db = makeDb(dir)
    const runDir = join(dir, 'run')
    fs.mkdirSync(runDir)
    const paths = daemonPaths(db, { runDirOverride: runDir })
    const pid = spawnSleeper()
    writeEndpointAtomic(paths, fakeEndpoint(paths, pid))
    let mints = 0
    const res = await stopDaemon(db, {
      runDirOverride: runDir,
      timeoutMs: 300,
      mintToken: async () => {
        mints += 1
        return 'tok'
      },
    })
    expect(res).toStrictEqual({ stopped: false, pid: null })
    expect(isPidAlive(pid)).toBe(true)
    expect(fs.existsSync(paths.endpointFile)).toBe(false)
    expect(mints).toBe(0)
  })

  it.runIf(IS_WIN)('win32: an unanswering pipe holder is asked to retire but its unverified PID is never killed', async () => {
    const dir = makeShortTmp()
    const db = makeDb(dir)
    const runDir = join(dir, 'run')
    fs.mkdirSync(runDir)
    const paths = daemonPaths(db, { runDirOverride: runDir })
    const pid = spawnSleeper()
    writeEndpointAtomic(paths, fakeEndpoint(paths, pid))
    await silentServer(paths.socketPath)
    let mints = 0
    const res = await stopDaemon(db, {
      runDirOverride: runDir,
      timeoutMs: 400,
      mintToken: async () => {
        mints += 1
        return 'tok'
      },
    })
    expect(res).toStrictEqual({ stopped: false, pid, unresponsive: true })
    expect(isPidAlive(pid)).toBe(true)
    expect(readEndpoint(paths)?.pid).toBe(pid)
    expect(mints).toBe(1)
  }, 20_000)

  it.runIf(IS_WIN)('win32: a hello-verified daemon gets the minted bearer on retire and exits gracefully; endpoint.json is removed', async () => {
    const dir = makeShortTmp()
    const db = makeDb(dir)
    const runDir = join(dir, 'run')
    fs.mkdirSync(runDir)
    const paths = daemonPaths(db, { runDirOverride: runDir })
    const pid = spawnSleeper()
    writeEndpointAtomic(paths, fakeEndpoint(paths, pid))
    const fake = await fakeHelloDaemon(paths, pid, (server) => {
      closeNow(server)
      process.kill(pid)
    })
    let mints = 0
    const t0 = Date.now()
    const res = await stopDaemon(db, {
      runDirOverride: runDir,
      mintToken: async () => {
        mints += 1
        return 'tok-123'
      },
    })
    expect(res).toStrictEqual({ stopped: true, pid })
    expect(Date.now() - t0).toBeLessThan(3_000)
    expect(mints).toBe(1)
    expect(fake.retires).toStrictEqual([{ authorization: 'Bearer tok-123' }])
    expect(fs.existsSync(paths.endpointFile)).toBe(false)
  }, 20_000)

  it.runIf(IS_WIN)('win32: a hello-verified daemon that ignores retire is force-killed after the timeout', async () => {
    const dir = makeShortTmp()
    const db = makeDb(dir)
    const runDir = join(dir, 'run')
    fs.mkdirSync(runDir)
    const paths = daemonPaths(db, { runDirOverride: runDir })
    const pid = spawnSleeper()
    writeEndpointAtomic(paths, fakeEndpoint(paths, pid))
    await fakeHelloDaemon(paths, pid)
    const res = await stopDaemon(db, { runDirOverride: runDir, timeoutMs: 400 })
    expect(res).toStrictEqual({ stopped: true, pid })
    expect(await waitDead(pid)).toBe(true)
  }, 20_000)

  it('UDS keeps the former stop: an unanswering live PID is still SIGTERMed, a dead one is cleaned up, mintToken is never used', async () => {
    const dir = makeShortTmp()
    const db = makeDb(dir)
    const runDir = join(dir, 'run')
    fs.mkdirSync(runDir, { mode: 0o700 })
    const opts = { platform: 'darwin' as const, home: dir, runDirOverride: runDir }
    const paths = daemonPaths(db, opts)
    let mints = 0
    const mintToken = async (): Promise<string> => {
      mints += 1
      return 'tok'
    }

    const pid = spawnSleeper()
    writeEndpointAtomic(paths, fakeEndpoint(paths, pid))
    const res = await stopDaemon(db, { ...opts, timeoutMs: 300, mintToken })
    expect(res).toStrictEqual({ stopped: true, pid })
    expect(await waitDead(pid)).toBe(true)

    writeEndpointAtomic(paths, fakeEndpoint(paths, 999_999_999))
    // A leftover socket file is only meaningful (and safe to fake) on a real POSIX filesystem.
    if (!IS_WIN) fs.writeFileSync(paths.socketPath, '')
    const res2 = await stopDaemon(db, { ...opts, mintToken })
    expect(res2).toStrictEqual({ stopped: false, pid: null })
    expect(fs.existsSync(paths.endpointFile)).toBe(false)
    expect(fs.existsSync(paths.socketPath)).toBe(false)
    expect(mints).toBe(0)
  }, 20_000)

  it.runIf(IS_WIN)('win32: status and stop find a daemon an older build registered under the caller-cased key', async () => {
    const dir = makeShortTmp()
    const db = makeDb(dir)
    const opts = { home: dir, env: { LOCALAPPDATA: join(dir, 'la') } }
    const paths = daemonPaths(db, opts)
    const legacyKey = createHash('sha256').update(`legacy:${paths.boardKey}`).digest('hex').slice(0, 20)
    const legacy = siblingPipePaths(paths, legacyKey, paths.dbRealpath[0]!.toLowerCase() + paths.dbRealpath.slice(1))!
    fs.mkdirSync(legacy.runDir, { recursive: true })
    const pid = spawnSleeper()
    writeEndpointAtomic(legacy, fakeEndpoint(legacy, pid))
    const fake = await fakeHelloDaemon(legacy, pid, (server) => {
      closeNow(server)
      process.kill(pid)
    })

    const st = await daemonStatus(db, opts)
    expect(st.running).toBe(true)
    expect(st.paths?.boardKey).toBe(legacyKey)
    expect(st.hello?.pid).toBe(pid)

    const res = await stopDaemon(db, { ...opts, mintToken: async () => 'tok-legacy' })
    expect(res).toStrictEqual({ stopped: true, pid })
    expect(fake.retires).toStrictEqual([{ authorization: 'Bearer tok-legacy' }])
    expect((await daemonStatus(db, opts)).running).toBe(false)
  }, 20_000)
})

describe('DAEMON-6 endpoint.json write', () => {
  it('writes the record through a temp file and leaves no temp files behind', () => {
    const dir = makeShortTmp()
    const db = makeDb(dir)
    const runDir = join(dir, 'run')
    fs.mkdirSync(runDir)
    const paths = daemonPaths(db, { runDirOverride: runDir })
    for (let i = 0; i < 5; i++) writeEndpointAtomic(paths, fakeEndpoint(paths, 1000 + i))
    expect(readEndpoint(paths)?.pid).toBe(1004)
    expect(fs.readdirSync(runDir)).toStrictEqual(['endpoint.json'])
  })
})

describe('DAEMON-8 serve on a pipe a daemon already holds', () => {
  it('win32 pipe EADDRINUSE becomes a clear error that still exits 78; POSIX and TCP errors pass through unchanged', () => {
    const pipeErr = Object.assign(new Error('listen EADDRINUSE: address already in use \\\\.\\pipe\\swarmboard-abc'), {
      code: 'EADDRINUSE',
      address: '\\\\.\\pipe\\swarmboard-abc',
    })
    const mapped = pipeInUseError(pipeErr, 'win32')
    expect(mapped).not.toBeNull()
    expect(mapped!.message).toContain('already serves this board')
    expect((mapped as { hint?: string }).hint).toContain('swarmboard daemon stop')
    expect(isPortInUseError(mapped)).toBe(true)

    expect(pipeInUseError(pipeErr, 'darwin')).toBeNull()
    expect(pipeInUseError(pipeErr, 'linux')).toBeNull()
    const tcpErr = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE', address: '127.0.0.1', port: 4180 })
    expect(pipeInUseError(tcpErr, 'win32')).toBeNull()
    expect(pipeInUseError(Object.assign(new Error('x'), { code: 'ENOENT', address: '\\\\.\\pipe\\x' }), 'win32')).toBeNull()
  })
})

describe('FS-8 legacy init --link-bin', () => {
  it('win32 refuses with a pointer to `swarmboard setup`; POSIX keeps the former result', () => {
    const home = makeShortTmp()
    const repoRoot = makeShortTmp()
    expect(() => linkBinScripts({ repoRoot, home, platform: 'win32' })).toThrow(/link-bin/)
    try {
      linkBinScripts({ repoRoot, home, platform: 'win32' })
    } catch (e) {
      expect(e).toMatchObject({ code: 'invalid_request', hint: expect.stringContaining('swarmboard setup') })
    }
    expect(fs.existsSync(join(home, '.local', 'bin'))).toBe(false)

    expect(linkBinScripts({ repoRoot, home, platform: 'linux' })).toStrictEqual({
      linked: [],
      note: 'build dist/bin/*.mjs first before running --link-bin',
    })
    expect(fs.statSync(join(home, '.local', 'bin')).isDirectory()).toBe(true)
  })

  it.skipIf(IS_WIN)('POSIX still symlinks the built bins', () => {
    const home = makeShortTmp()
    const repoRoot = makeShortTmp()
    fs.mkdirSync(join(repoRoot, 'dist', 'bin'), { recursive: true })
    for (const n of ['swarmboard', 'swarmboard-mcp', 'swarmboard-daemon']) fs.writeFileSync(join(repoRoot, 'dist', 'bin', `${n}.mjs`), '')
    const res = linkBinScripts({ repoRoot, home })
    expect(res.linked).toHaveLength(3)
    expect(fs.readlinkSync(join(home, '.local', 'bin', 'swarmboard'))).toBe(join(repoRoot, 'dist', 'bin', 'swarmboard.mjs'))
  })
})
