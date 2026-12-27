/**
 * Reproduction: cassandra-driver 4.10.0 ControlConnection reconnect issues after an "all hosts down" outage,
 * against a local single-node YugabyteDB (YCQL) controlled with `yugabyted stop/start`.
 *
 * Driver internals are read only for measurement; the wrappers around ControlConnection._refresh() and
 * _initializeConnection() only record results (rejections the driver otherwise discards through
 * promiseUtils.toBackground, successful fallback reconnects) and pass them on unchanged.
 *
 * DRIVER=stock (default) loads the unmodified cassandra-driver from node_modules. DRIVER=patched loads the
 * modified driver from vendor/cassandra-nodejs-driver (created by setup-patched-driver.sh from patches/), or from
 * DRIVER_PATH. The patched run is intentionally a modified driver: it tests whether the fixes hold.
 */
import type * as Cassandra from 'cassandra-driver'
import type { Client, Host } from 'cassandra-driver'
import { execFile } from 'child_process'
import type { EventEmitter } from 'events'
import * as fs from 'fs'
import * as net from 'net'
import * as os from 'os'
import * as path from 'path'
import { promisify, stripVTControlCharacters } from 'util'
import type { Check, CycleResult, DriverInfo, DriverVariant, ResultsJson, Snapshot } from './types'
import config from './config.json'

const contactPoints = config.servers.map(server => server.advertise_address + ':' + server.port)

function resolvePath(p: string): string {
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2))
  return path.resolve(p)
}

for (const server of config.servers) {
  server.base_dir = resolvePath(server.base_dir)
  server.yugabyted_path = resolvePath(server.yugabyted_path)
}

const run = promisify(execFile)

// Driver and Node.js internals that the public typings do not declare. Read only for measurement.
interface HostPool {
  connections: unknown[]
  isClosing(): boolean
  hasScheduledNewConnection(): boolean
}
interface ControlConnection {
  host: Host | null
  connection: (EventEmitter & { endpointFriendlyName: string }) | null
  initialized: boolean
  _refresh(...args: unknown[]): Promise<void>
  _initializeConnection(...args: unknown[]): Promise<void>
}
const poolOf = (h: Host) => (h as Host & { pool: HostPool }).pool
const controlConnectionOf = (c: Client) =>
  (c as Client & { controlConnection: ControlConnection }).controlConnection
const activeHandles = () => (process as NodeJS.Process & { _getActiveHandles(): unknown[] })._getActiveHandles()

const DRIVER = process.env.DRIVER || 'stock'
if (DRIVER !== 'stock' && DRIVER !== 'patched') {
  console.error('FATAL: DRIVER must be "stock" or "patched", got "' + DRIVER + '"')
  process.exit(2)
}
const VARIANT: DriverVariant = DRIVER
const BASE_TAG = 'v4.10.0'
const DRIVER_DIR = VARIANT === 'stock'
  ? path.dirname(require.resolve('cassandra-driver/package.json'))
  : path.resolve(process.env.DRIVER_PATH || 'vendor/cassandra-nodejs-driver')

const CYCLES = Number(process.env.CYCLES || 3)
const OUTAGE_MS = Number(process.env.OUTAGE_MS || 15000)
// Option 1: number of distinct prepared statements the workload cycles through. Each one is re-prepared on the host
// when it comes back UP, so more statements widen the window between the pool connecting and the host being UP.
const PREPARED_STATEMENTS = Number(process.env.PREPARED_STATEMENTS || 500)
// Option 2: rePrepareOnUp: false is a control. The host is marked UP right after the connection opens.
const REPREPARE_ON_UP = process.env.REPREPARE_ON_UP !== 'false'
if (!Number.isInteger(PREPARED_STATEMENTS) || PREPARED_STATEMENTS < 1 || PREPARED_STATEMENTS > 500) {
  console.error('FATAL: PREPARED_STATEMENTS must be an integer from 1 to 500 (driver maxPrepared is 500), got "' +
    process.env.PREPARED_STATEMENTS + '"')
  process.exit(2)
}
const VERBOSE = process.env.VERBOSE === '1'
const KEYSPACE = 'test'
const RECONNECT_DELAY_MS = 2000
const SETTLE_MS = 10000
const RESULTS_DIR = path.resolve('results')
fs.mkdirSync(RESULTS_DIR, { recursive: true })
const RESULTS_FILE = path.resolve(process.env.RESULTS_FILE || path.join(RESULTS_DIR, 'results-' + VARIANT + '.md'))
const RESULTS_JSON = RESULTS_FILE.replace(/\.md$/, '') + '.json'
const LOG_FILE = path.resolve(process.env.LOG_FILE || path.join(RESULTS_DIR, 'results-' + VARIANT + '.console-output.log'))

const t0 = Date.now()
const log = (...a: unknown[]) => console.log('[+' + ((Date.now() - t0) / 1000).toFixed(3) + 's]', ...a)
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const stackOf = (err: unknown) => err instanceof Error ? err.stack : err

// Everything written to stdout/stderr (log(), console.table, driver output) is also written to LOG_FILE without
// ANSI colors, synchronously so nothing is lost on process.exit(). logLineNo is the line the next output starts on.
const logFd = fs.openSync(LOG_FILE, 'w')
let logLineNo = 1
function tee(stream: NodeJS.WriteStream) {
  const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean
  stream.write = ((chunk: unknown, ...rest: unknown[]) => {
    const text = stripVTControlCharacters(
      typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'))
    fs.writeSync(logFd, text)
    logLineNo += text.split('\n').length - 1
    return write(chunk, ...rest)
  }) as typeof stream.write
}
tee(process.stdout)
tee(process.stderr)

const ids = new WeakMap<Host, number>()
let nextId = 1
const hid = (h: Host) => { if (!ids.has(h)) ids.set(h, nextId++); return 'Host#' + ids.get(h) }

let driver: typeof Cassandra
let client: Client
const orphans: Host[] = []            // Host objects replaced in client.hosts by a new Host with the same address
const reconnectLogTimes: number[] = [] // "ControlConnection could not reconnect, scheduling reconnection in ..."
let fallbackCount = 0                 // "... Refreshing contact points and retrying" (NODEJS-632 fallback)
let fallbackRecoveries = 0            // successful _initializeConnection() calls after the first connect
const refreshErrors: unknown[] = []   // rejections of ControlConnection._refresh() / unhandled rejections
const queries = { ok: 0, fail: 0, lastError: '' }
const refreshErrorLines: number[] = [] // LOG_FILE line of each refreshErrors entry

/** Records a refresh error once; returns false if it was already recorded. */
function recordRefreshError(err: unknown) {
  if (refreshErrors.includes(err)) return false
  refreshErrors.push(err)
  refreshErrorLines.push(logLineNo)
  return true
}

process.on('unhandledRejection', (err: unknown) => {
  recordRefreshError(err)
  log('!! unhandledRejection (default Node.js would terminate the process):', stackOf(err))
})

// ---- results.md (written at the end of main() and rewritten on process exit with the final exit status) ----
interface Report {
  env: [string, string][]
  driver?: DriverInfo
  ybVersion: string
  baseline?: Snapshot
  results: CycleResult[]
  after?: Snapshot
  checks: Check[]
  notes: string[]
  stillAliveResources?: string
  stillAliveLogLine?: number
  fatal?: string
  fatalLogLine?: number
}
const yugabytedCommands = config.servers.map(server => {
  const YB_ARGS = server.base_dir ? ['--base_dir=' + server.base_dir] : []
  return [server.base_dir, ...YB_ARGS].join(' ')
})
const report: Report = {
  env: [
    ['Driver variant', VARIANT],
    ['Driver directory', DRIVER_DIR],
    ['Contact point', contactPoints.join(', ')],
    ['yugabyted commands', yugabytedCommands.join('; ')],
    ['Cycles', String(CYCLES)],
    ['Outage per cycle', OUTAGE_MS + ' ms (+2000 ms after yugabyted stop)'],
    ['Reconnect delay (ConstantReconnectionPolicy)', RECONNECT_DELAY_MS + ' ms'],
    ['Settle time after recovery', SETTLE_MS + ' ms'],
    ['Prepared statements in the workload', String(PREPARED_STATEMENTS)],
    ['rePrepareOnUp', String(REPREPARE_ON_UP)]
  ],
  ybVersion: 'n/a',
  results: [],
  checks: [],
  notes: []
}

const md = (v: unknown) => String(v).replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>')
const num = (v: number | null) => v === null ? '-' : String(v)
const yesNo = (b: boolean) => b ? 'yes' : 'no'
const logRef = path.relative(path.dirname(RESULTS_FILE), LOG_FILE).split(path.sep).join('/')
const logLink = (line?: number) => line ? '[L' + line + '](' + logRef + '#L' + line + ')' : '-'
const STILL_ALIVE_CHECK = 'Process does not exit by itself after client.shutdown() (still alive after 10 s)'

function statusOf(exitCode?: number) {
  const r = report
  if (r.fatal) return 'FATAL error, run aborted'
  if (r.checks.length === 0) return 'incomplete'
  const hits = r.checks.filter(c => c.hit).length
  const of = hits + ' of ' + r.checks.length
  const pending = exitCode === undefined ? ' (process exit still pending)' : ''
  if (VARIANT === 'patched') {
    if (hits > 0) return 'fix does NOT hold: ' + of + ' issues still reproduce'
    if (fallbackRecoveries === 0) return 'inconclusive: no recovery went through the fallback path' + pending
    return 'fix holds: no issue reproduced in ' + fallbackRecoveries + ' fallback recoveries' + pending
  }
  if (hits > 0) return of + ' issues REPRODUCED'
  if (fallbackRecoveries === 0) return 'no issue reproduced (inconclusive: no recovery went through the fallback path)'
  return 'no issue reproduced' + pending
}

function writeResults(exitCode?: number) {
  const r = report
  const status = statusOf(exitCode)
  const out: string[] = [
    '# cassandra-driver ControlConnection reconnect test: results (' + VARIANT + ' driver)', '',
    '- Driver: ' + VARIANT + (r.driver ? ' ' + r.driver.version + (r.driver.gitDescribe ? ' (' + r.driver.gitDescribe + ')' : '') : '') +
      (VARIANT === 'patched' ? ', **modified driver** (see Driver below)' : ', unmodified npm package'),
    '- Started: ' + new Date(t0).toISOString(),
    '- Duration: ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s',
    '- Status: **' + status + '**',
    '- Full log: [' + logRef + '](' + logRef + ') (`Lnnn` links below point to lines in this log)', ''
  ]

  if (r.fatal) out.push('## Fatal error', '', 'See ' + logLink(r.fatalLogLine) + '.', '', '```', r.fatal, '```', '')

  if (r.checks.length) {
    out.push('## Checks', '', '| Result | Check |', '| --- | --- |')
    for (const c of r.checks) out.push('| ' + (c.hit ? '**REPRODUCED**' : 'not seen') + ' | ' + md(c.name) + ' |')
    out.push('')
  }
  for (const note of r.notes) out.push('> ' + note, '')

  out.push('## Process exit', '')
  if (exitCode === undefined) {
    out.push('Still running when this was written (waiting up to 10 s for it to exit on its own).')
  } else {
    const meaning = exitCode === 1 ? ' (at least one issue reproduced)'
      : exitCode === 3 ? ' (inconclusive: the fallback path never ran; re-run)' : ''
    out.push('Exit code: ' + exitCode + (r.fatal ? '' : meaning), '')
    if (r.stillAliveResources !== undefined) {
      out.push('**Process still alive 10 s after client.shutdown()**, forced exit (' + logLink(r.stillAliveLogLine) +
        '). Active resources: `' + r.stillAliveResources + '`')
    } else if (r.after) {
      out.push('Process exited on its own after client.shutdown().')
    }
  }
  out.push('')

  out.push('## Cycles', '',
    '"Fallback recoveries" counts reconnects through `_initializeConnection()` (the NODEJS-632 path that triggers ' +
    'the defects). "Event handlers" is the number of `nodeTopologyChange` listeners on the ControlConnection ' +
    'connection. "Recovered after" is measured from `yugabyted start` returning to the first successful query.', '',
    '| Cycle | Reconnect loops (expected 1) | Fallback attempts | Fallback recoveries | Host replaced | ' +
    "Alive replaced Hosts | 'socketClose' listeners | 'down' listeners | Event handlers | Open sockets | " +
    'Recovered after | Log (down / up) |',
    '| ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |')
  for (const c of r.results) {
    out.push('| ' + [c.cycle, c.reconnectLoops, c.fallbackAttempts, c.fallbackRecoveries, yesNo(c.hostReplaced),
      c.aliveOrphans, num(c.socketCloseListeners), num(c.downListeners), num(c.eventListeners), c.sockets,
      c.recoveryMs === null ? '**not recovered**' : c.recoveryMs + ' ms',
      logLink(c.downLogLine) + ' / ' + logLink(c.logLine)].join(' | ') + ' |')
  }
  if (r.results.length === 0) out.push('| - | | | | | | | | | | | |')
  out.push('')

  out.push('## Snapshots', '',
    "| Snapshot | 'socketClose' listeners | 'down' listeners | Event handlers | Alive replaced Hosts | " +
    'Open sockets | Log |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- |')
  for (const [label, s] of [['baseline (connected)', r.baseline], ['after client.shutdown()', r.after]] as const) {
    if (s) {
      out.push('| ' + [label, num(s.socketCloseListeners), num(s.downListeners), num(s.eventListeners),
        s.aliveOrphans, s.sockets, logLink(s.logLine)].join(' | ') + ' |')
    }
  }
  out.push('')

  out.push('## ControlConnection._refresh() rejections / unhandled rejections', '')
  if (refreshErrors.length === 0) out.push('None.')
  refreshErrors.slice(0, 20).forEach((e, i) =>
    out.push('- ' + logLink(refreshErrorLines[i]) + ': `' + String(stackOf(e)).split('\n')[0] + '`'))
  if (refreshErrors.length > 20) out.push('- ... ' + (refreshErrors.length - 20) + ' more (see log)')
  out.push('')

  out.push('## Driver', '')
  if (r.driver) {
    out.push('- Variant: ' + r.driver.variant, '- Directory: `' + r.driver.dir + '`', '- Version: ' + r.driver.version,
      '- Git: ' + (r.driver.gitDescribe ? '`' + r.driver.gitDescribe + '`' : 'not a git checkout'))
    if (r.driver.gitCommits.length) {
      out.push('- Changes on top of ' + BASE_TAG + ':', '')
      for (const c of r.driver.gitCommits) out.push('  - `' + c + '`')
    }
  } else {
    out.push('Not loaded (see the fatal error above).')
  }
  out.push('')

  out.push('## Environment', '', '| Setting | Value |', '| --- | --- |')
  for (const [k, v] of r.env) out.push('| ' + md(k) + ' | ' + md(v) + ' |')
  out.push('', 'yugabyted version:', '', '```', r.ybVersion, '```', '')

  const relToJson = (p: string) => path.relative(path.dirname(RESULTS_JSON), p).split(path.sep).join('/')
  const json: ResultsJson = {
    variant: VARIANT,
    driver: r.driver ?? null,
    startedAt: new Date(t0).toISOString(),
    durationS: +((Date.now() - t0) / 1000).toFixed(1),
    status,
    exitCode: exitCode ?? null,
    fatal: r.fatal ?? null,
    checks: r.checks,
    notes: r.notes,
    fallbackRecoveries,
    stillAlive: r.stillAliveResources !== undefined,
    cycles: r.results,
    baseline: r.baseline ?? null,
    after: r.after ?? null,
    refreshErrors: refreshErrors.map(e => String(stackOf(e)).split('\n')[0]),
    resultsFile: relToJson(RESULTS_FILE),
    logFile: relToJson(LOG_FILE)
  }

  try {
    fs.writeFileSync(RESULTS_FILE, out.join('\n'))
    fs.writeFileSync(RESULTS_JSON, JSON.stringify(json, null, 2) + '\n')
  } catch (err) {
    log('!! could not write ' + RESULTS_FILE + ':', stackOf(err))
  }
}
process.on('exit', (code: number) => writeResults(code))

async function yb(cmd: 'start' | 'stop', serverNumber = -1) {
  for (let n = 0; n < config.servers.length; n++) {
    const server = config.servers[n];

    if ((serverNumber == -1) || (serverNumber == n)) {
      const YUGABYTED = server.yugabyted_path
      const YB_ARGS = server.base_dir ? ['--base_dir=' + server.base_dir] : []
      const HOST = server.advertise_address
      const PORT = server.port

      log('$ ' + [YUGABYTED, cmd, ...YB_ARGS].join(' '))

      try {
        const { stdout } = await run(YUGABYTED, [cmd, ...YB_ARGS], { timeout: 180000 })
        if (VERBOSE) console.log(stdout)
      } catch (err) {
        const e = err as Error & { stderr?: string }
        log('yugabyted ' + cmd + ' failed:', e.stderr || e.message)
        throw err
      }
    }
  }
}

const isAlive = (h: Host) => {
  const pool = poolOf(h)
  return !pool.isClosing() && (pool.connections.length > 0 || pool.hasScheduledNewConnection())
}
const poolInfo = (h: Host) => {
  const pool = poolOf(h)
  return `${hid(h)} ${h.address} up=${h.isUp()} connections=${pool.connections.length} ` +
    `reconnectScheduled=${pool.hasScheduledNewConnection()} poolClosing=${pool.isClosing()}`
}

const openSockets = () => activeHandles()
  .filter((s): s is net.Socket =>
    s instanceof net.Socket &&
    !s.destroyed &&
    s.remoteAddress !== undefined &&
    s.remotePort !== undefined &&
    contactPoints.includes(s.remoteAddress + ':' + s.remotePort))
  .length

function snapshot(label: string): Snapshot {
  const cc = controlConnectionOf(client)
  const s: Snapshot = {
    socketCloseListeners: cc.connection ? cc.connection.listenerCount('socketClose') : null,
    downListeners: cc.host ? cc.host.listenerCount('down') : null,
    eventListeners: cc.connection ? cc.connection.listenerCount('nodeTopologyChange') : null,
    aliveOrphans: orphans.filter(isAlive).length,
    sockets: openSockets(),
    logLine: logLineNo
  }
  log('--- ' + label)
  for (const h of client.hosts.values()) log('    client.hosts: ' + poolInfo(h))
  for (const h of orphans) log('    replaced    : ' + poolInfo(h))
  log(`    ControlConnection host=${cc.host ? hid(cc.host) : 'null'} ` +
    `connection=${cc.connection ? cc.connection.endpointFriendlyName : 'null'}`)
  log(`    listeners: 'socketClose' on CC connection=${s.socketCloseListeners}, 'down' on CC host=${s.downListeners}`)
  log(`    open TCP sockets to :${contactPoints.join(", ")} = ${s.sockets}; queries ok=${queries.ok} failed=${queries.fail}` +
    (queries.lastError ? ' (last: ' + queries.lastError + ')' : ''))
  log('    connection event handlers (nodeTopologyChange) on CC connection=' + s.eventListeners)
  queries.ok = queries.fail = 0
  queries.lastError = ''
  return s
}

function instrument(c: Client) {
  c.on('log', (level: string, className: string, message: unknown, info: unknown) => {
    if (className === 'ControlConnection' && typeof message === 'string') {
      if (message.startsWith('ControlConnection could not reconnect, scheduling')) reconnectLogTimes.push(Date.now())
      if (message.includes('Refreshing contact points and retrying')) fallbackCount++
    }
    if (level === 'verbose') return
    if (!VERBOSE && !['ControlConnection', 'Host', 'Client'].includes(className)) return
    log(`driver ${level} ${className}: ${message}` + (info instanceof Error ? ' | ' + info.message : ''))
  })
  c.on('hostAdd', (h: Host) => log(`event hostAdd ${hid(h)} ${h.address}`))
  c.on('hostUp', (h: Host) => log(`event hostUp ${hid(h)} ${h.address}`))
  c.on('hostDown', (h: Host) => log(`event hostDown ${hid(h)} ${h.address}`))
  c.on('hostRemove', (h: Host) => {
    const current: Host | undefined = c.hosts.get(h.address)
    const replaced = current !== undefined && current !== h
    log(`event hostRemove ${hid(h)} ${h.address}` +
      (replaced ? ` -> replaced by ${hid(current)}; old Host pool closing=${poolOf(h).isClosing()}` : ''))
    if (replaced) orphans.push(h)
  })

  const cc = controlConnectionOf(c)
  const refresh = cc._refresh
  cc._refresh = function (this: ControlConnection, ...args: unknown[]) {
    return refresh.apply(this, args).catch((err: unknown) => {
      if (recordRefreshError(err)) log('!! ControlConnection._refresh() rejected (driver discards this):', stackOf(err))
      throw err
    })
  }

  // Counts successful reconnects through the NODEJS-632 fallback (calls after the first connect).
  const initializeConnection = cc._initializeConnection
  cc._initializeConnection = function (this: ControlConnection, ...args: unknown[]) {
    const reconnecting = this.initialized
    return initializeConnection.apply(this, args).then(() => {
      if (reconnecting) {
        fallbackRecoveries++
        log('ControlConnection recovered through _initializeConnection() (fallback recovery #' + fallbackRecoveries + ')')
      }
    })
  }
}

/** Returns the ms until the first successful query, or null after timeoutMs. */
async function waitForQueries(select: () => Promise<unknown>, timeoutMs: number) {
  const start = Date.now()
  for (const end = start + timeoutMs; Date.now() < end; await sleep(1000)) {
    try { await select(); return Date.now() - start } catch { /* retry */ }
  }
  return null
}

async function gitOutput(dir: string, args: string[]) {
  try {
    return (await run('git', ['-C', dir, ...args])).stdout.trim()
  } catch {
    return null
  }
}

/** Loads the driver from DRIVER_DIR and describes it. */
async function loadDriver(): Promise<DriverInfo> {
  const pkgFile = path.join(DRIVER_DIR, 'package.json')
  if (!fs.existsSync(pkgFile)) {
    throw new Error('No cassandra-driver in ' + DRIVER_DIR +
      (VARIANT === 'patched' ? '. Run ./setup-patched-driver.sh (npm run setup-patched-driver) first.' : ''))
  }
  const entry = require.resolve(DRIVER_DIR)
  if (path.relative(DRIVER_DIR, entry).startsWith('..')) {
    throw new Error('Driver entry point ' + entry + ' is outside ' + DRIVER_DIR)
  }
  driver = require(entry)
  const isGit = fs.existsSync(path.join(DRIVER_DIR, '.git'))
  const commits = isGit ? await gitOutput(DRIVER_DIR, ['log', '--oneline', '--no-decorate', BASE_TAG + '..HEAD']) : null
  return {
    variant: VARIANT,
    dir: DRIVER_DIR,
    version: JSON.parse(fs.readFileSync(pkgFile, 'utf8')).version,
    gitDescribe: isGit ? await gitOutput(DRIVER_DIR, ['describe', '--tags', '--always', '--dirty']) : null,
    gitCommits: commits ? commits.split('\n') : []
  }
}

async function main() {
  report.env.unshift(['Node.js', process.version], ['OS', os.type() + ' ' + os.release()])
  log('node ' + process.version + ', ' + os.type() + ' ' + os.release() + ', DRIVER=' + VARIANT + ' (' + DRIVER_DIR + ')')
  const info = await loadDriver()
  report.driver = info
  report.env.splice(2, 0, ['cassandra-driver', info.version + (info.gitDescribe ? ' (' + info.gitDescribe + ')' : '')])
  log('cassandra-driver ' + info.version + ' from ' + info.dir + (info.gitDescribe ? ', git ' + info.gitDescribe : ''))
  for (const c of info.gitCommits) log('    patch: ' + c)
  if (VARIANT === 'patched' && info.gitCommits.length === 0) {
    log('!! DRIVER=patched but ' + info.dir + ' has no commits on top of ' + BASE_TAG)
  }
  const { Client, policies } = driver

  for (const server of config.servers) {
    const YUGABYTED = server.yugabyted_path
    const YB_ARGS = server.base_dir ? ['--base_dir=' + server.base_dir] : []

    try {
      report.ybVersion = (await run(YUGABYTED, ['version', ...YB_ARGS])).stdout.trim()
      log(`yugabyted version for ${server.advertise_address}:\n` + report.ybVersion)
    } catch (err) {
      report.ybVersion = 'n/a (' + (err as Error).message + ')'
      log(`yugabyted version for ${server.advertise_address}: ` + report.ybVersion)
    }
  }

  // Bootstrap: discover the local DC and create the schema (RoundRobinPolicy needs no localDataCenter).
  const boot = new Client({
    contactPoints: contactPoints,
    policies: { loadBalancing: new policies.loadBalancing.RoundRobinPolicy() }
  })
  const local = (await boot.execute('SELECT data_center, release_version FROM system.local')).first()
  await boot.execute(`CREATE KEYSPACE IF NOT EXISTS ${KEYSPACE}`)
  await boot.execute(`CREATE TABLE IF NOT EXISTS ${KEYSPACE}.kv (k int PRIMARY KEY, v text)`)
  await boot.execute(`INSERT INTO ${KEYSPACE}.kv (k, v) VALUES (1, 'x')`)
  await boot.shutdown()
  report.env.push(
    ['YCQL release_version', String(local.release_version)], ['YCQL data_center', String(local.data_center)])
  log(`YCQL release_version=${local.release_version} data_center=${local.data_center}`)

  // Driver defaults, except where the test needs a value:
  // - localDataCenter: required by the default DCAwareRoundRobinPolicy
  // - reconnection: ConstantReconnectionPolicy so both retry timers use RECONNECT_DELAY_MS (default is exponential)
  // - rePrepareOnUp: set explicitly for option 2 (the default is true)
  // socketOptions, pooling and keyspace are left at their defaults. Queries use the qualified name test.kv.
  client = new Client({
    contactPoints: contactPoints,
    localDataCenter: local.data_center,
    policies: { reconnection: new policies.reconnection.ConstantReconnectionPolicy(RECONNECT_DELAY_MS) },
    rePrepareOnUp: REPREPARE_ON_UP
  })
  instrument(client)
  await client.connect()

  // N distinct prepared statements (differing only by LIMIT), all prepared before the first outage so that each one is
  // in the driver's prepared-query cache and gets re-prepared when the host comes back UP.
  const statementFor = (i: number) => `SELECT v FROM ${KEYSPACE}.kv WHERE k = ? LIMIT ${i + 1}`
  const select = (i = 0) => client.execute(statementFor(i), [1], { prepare: true })
  for (let i = 0; i < PREPARED_STATEMENTS; i++) await select(i)
  let nextStatement = 0
  const workload = setInterval(() => {
    const i = nextStatement
    nextStatement = (nextStatement + 1) % PREPARED_STATEMENTS
    select(i).then(
      () => { queries.ok++ },
      (err: Error) => { queries.fail++; queries.lastError = err.name + ': ' + err.message })
  }, 1000)

  const baseline = snapshot('baseline (connected)')
  report.baseline = baseline
  const results = report.results

  for (let cycle = 1; cycle <= CYCLES; cycle++) {
    log(`================ cycle ${cycle}/${CYCLES}: stopping YugabyteDB`)
    const orphansBefore = orphans.length
    const fallbackBefore = fallbackCount
    const recoveriesBefore = fallbackRecoveries
    await yb('stop')
    await sleep(2000)
    const from = Date.now()
    await sleep(OUTAGE_MS)
    const attempts = reconnectLogTimes.filter(t => t >= from).length
    const loops = attempts * RECONNECT_DELAY_MS / (Date.now() - from)
    const downLogLine = logLineNo // line of the following 'database down' snapshot
    snapshot(`cycle ${cycle}: database down`)
    log(`    ControlConnection reconnect attempts in ${Date.now() - from} ms: ${attempts} ` +
      `=> ~${loops.toFixed(1)} concurrent reconnect loop(s) (expected: 1)`)

    log(`================ cycle ${cycle}/${CYCLES}: starting YugabyteDB`)
    await yb('start')
    const recoveryMs = await waitForQueries(select, 120000)
    const recovered = recoveryMs !== null
    const reconnectLogsBeforeSettle = reconnectLogTimes.length
    await sleep(SETTLE_MS)
    const s = snapshot(`cycle ${cycle}: database up again (+${SETTLE_MS} ms)`)
    results.push({
      cycle, reconnectLoops: +loops.toFixed(1), fallbackAttempts: fallbackCount - fallbackBefore,
      fallbackRecoveries: fallbackRecoveries - recoveriesBefore, hostReplaced: orphans.length > orphansBefore, ...s,
      queriesRecovered: recovered, recoveryMs, downLogLine,
      // Defect C signature: the pool serves queries again, but the ControlConnection has no connection and
      // logged no reconnect attempt during the settle time (its _refresh loop has stopped).
      controlConnectionLost: recovered && s.socketCloseListeners === null &&
        reconnectLogTimes.length === reconnectLogsBeforeSettle
    })
    if (!recovered) { log('!! client did not recover within 120 s'); break }
  }

  clearInterval(workload)
  log('================ client.shutdown()')
  await client.shutdown()
  await sleep(3000)
  const after = snapshot('after client.shutdown()')
  report.after = after
  log('    process.getActiveResourcesInfo(): ' + JSON.stringify(process.getActiveResourcesInfo()))

  console.log('\nSUMMARY, ' + VARIANT + ' driver (baseline socketClose listeners=' + baseline.socketCloseListeners +
    ', down listeners=' + baseline.downListeners + ', event handlers=' + baseline.eventListeners + ')')
  console.table(results.map(r => ({
    cycle: r.cycle, loops: r.reconnectLoops, fallbackAttempts: r.fallbackAttempts,
    fallbackRecoveries: r.fallbackRecoveries, hostReplaced: r.hostReplaced, aliveOrphans: r.aliveOrphans,
    socketClose: r.socketCloseListeners, down: r.downListeners, eventHandlers: r.eventListeners, sockets: r.sockets,
    recoveryMs: r.recoveryMs
  })))
  // A missing listener count (null) compares as 0, as it did in the plain JavaScript version.
  const baseSocketClose = baseline.socketCloseListeners ?? 0
  const baseDown = baseline.downListeners ?? 0
  const baseEvents = baseline.eventListeners ?? 0
  const checks: Check[] = [
    { name: 'Host object replaced on reconnect; old Host pool not shut down (keeps reconnecting/connected)',
      hit: results.some(r => r.aliveOrphans > 0) },
    { name: 'client.shutdown() leaves sockets/pools of replaced Hosts open',
      hit: after.sockets > 0 || after.aliveOrphans > 0 },
    { name: 'ControlConnection health listeners registered more than once',
      hit: results.some(r => (r.socketCloseListeners ?? 0) > baseSocketClose || (r.downListeners ?? 0) > baseDown) },
    { name: 'ControlConnection connection event handlers (topology/status/schema) registered more than once',
      hit: results.some(r => (r.eventListeners ?? 0) > baseEvents) },
    { name: 'More than one concurrent ControlConnection reconnect loop', hit: results.some(r => r.reconnectLoops >= 1.5) },
    { name: 'ControlConnection._refresh() rejected (error discarded or unhandled)', hit: refreshErrors.length > 0 },
    { name: 'Client did not recover within 120 s after YugabyteDB restarted', hit: results.some(r => !r.queriesRecovered) },
    { name: 'ControlConnection has no connection and no reconnect scheduled after recovery (defect C signature)',
      hit: results.some(r => r.controlConnectionLost) },
    // Decided when the process exits: set below if it is still alive 10 s after client.shutdown()
    { name: STILL_ALIVE_CHECK, hit: false }
  ]
  report.checks = checks
  for (const c of checks.slice(0, -1)) console.log((c.hit ? 'REPRODUCED  ' : 'not seen    ') + c.name)
  const inconclusive = fallbackRecoveries === 0 && !checks.some(c => c.hit)
  if (fallbackRecoveries === 0) {
    const note = 'NOTE: no recovery went through the all-hosts-down fallback (_initializeConnection); ' +
      'the host pool reconnected first, so the defects were not exercised. ' +
      'This run is inconclusive (exit code 3). Re-run: more CYCLES do not change the race on a single node.'
    report.notes.push(note)
    console.log(note)
  }
  // 0 = nothing reproduced (and the fallback path ran), 1 = at least one issue reproduced,
  // 3 = inconclusive (fallback path never ran and nothing reproduced). 2 is used for fatal errors.
  process.exitCode = checks.some(c => c.hit) ? 1 : inconclusive ? 3 : 0
  writeResults()
  log('results: ' + RESULTS_FILE + ' (+ ' + path.basename(RESULTS_JSON) + '), log: ' + LOG_FILE)

  // Without leaks the process exits by itself now.
  setTimeout(() => {
    report.stillAliveResources = JSON.stringify(process.getActiveResourcesInfo())
    report.stillAliveLogLine = logLineNo
    checks[checks.length - 1].hit = true
    log('!! process still alive 10 s after client.shutdown(); active resources: ' + report.stillAliveResources)
    console.log('REPRODUCED  ' + STILL_ALIVE_CHECK)

    process.exit(1)
  }, 10000).unref()
}

main()
  .catch((err: unknown) => {
  report.fatal = String(stackOf(err))
  report.fatalLogLine = logLineNo
  log('FATAL', err)
  process.exit(2)
})
