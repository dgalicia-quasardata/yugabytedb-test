/** Types shared by test.ts (writes results-VARIANT.json) and compare.ts (reads it). */

export type DriverVariant = 'stock' | 'patched'

export interface DriverInfo {
  variant: DriverVariant
  /** Directory the driver is loaded from */
  dir: string
  version: string
  /** `git describe --tags --always --dirty` of dir, or null when dir is not a git checkout */
  gitDescribe: string | null
  /** `git log --oneline v4.10.0..HEAD` of dir (the applied fixes) */
  gitCommits: string[]
}

export interface Snapshot {
  socketCloseListeners: number | null
  downListeners: number | null
  /** 'nodeTopologyChange' listeners on the ControlConnection connection (one per _registerToConnectionEvents call) */
  eventListeners: number | null
  aliveOrphans: number
  sockets: number
  /** Line of this snapshot in the log file */
  logLine: number
}

export interface CycleResult extends Snapshot {
  cycle: number
  /** Line of the 'database down' snapshot in the log file */
  downLogLine: number
  reconnectLoops: number
  fallbackAttempts: number
  /** Successful ControlConnection._initializeConnection() calls after the first connect (NODEJS-632 fallback) */
  fallbackRecoveries: number
  hostReplaced: boolean
  queriesRecovered: boolean
  /** ms from `yugabyted start` returning until the first successful query, null when not recovered */
  recoveryMs: number | null
  /**
   * After the database came back and SETTLE_MS passed: the ControlConnection has no connection
   * (socketCloseListeners is null) and has not scheduled a reconnect for SETTLE_MS (defect C signature)
   */
  controlConnectionLost: boolean
}

export interface Check {
  name: string
  hit: boolean
}

export interface ResultsJson {
  variant: DriverVariant
  driver: DriverInfo | null
  startedAt: string
  durationS: number
  status: string
  /** null while the process is still running */
  exitCode: number | null
  fatal: string | null
  checks: Check[]
  notes: string[]
  fallbackRecoveries: number
  stillAlive: boolean
  cycles: CycleResult[]
  baseline: Snapshot | null
  after: Snapshot | null
  refreshErrors: string[]
  /** Paths relative to the JSON file */
  resultsFile: string
  logFile: string
}
