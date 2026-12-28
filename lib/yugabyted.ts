import { execFile, execFileSync, spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const YUGABYTED_TIMEOUT_MS = 180000;

export interface ServerConfig {
  yugabyted_path: string;
  advertise_address: string;
  port: number;
  base_dir: string;
}

export interface Config {
  servers: ServerConfig[];
}

// Expands a leading "~" to the user's home directory (the shell does not do this for JSON values).
function expandHome(p: string): string {
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

/**
 * Reads `config.json` from `dir` and returns new server objects with `~` expanded and `base_dir`
 * resolved against `dir`. The returned objects are copies, so callers can change them safely.
 */
export function loadConfig(dir: string): ServerConfig[] {
  const config: Config = JSON.parse(readFileSync(join(dir, "config.json"), "utf-8"));
  return config.servers.map((server) => ({
    ...server,
    yugabyted_path: expandHome(server.yugabyted_path),
    base_dir: resolve(dir, expandHome(server.base_dir)),
  }));
}

/**
 * Returns true unless `yugabyted status` reports that no server is running at the server's base_dir.
 * `yugabyted status` exits 0 either way, so the output is checked instead.
 * Throws if the yugabyted binary cannot be started.
 */
export function isRunning(server: ServerConfig): boolean {
  const result = spawnSync(server.yugabyted_path, ["status", "--base_dir=" + server.base_dir], {
    encoding: "utf-8",
  });
  if (result.error) throw result.error;
  return !(result.stdout + result.stderr).includes("is not running");
}

/**
 * Starts the servers in order. The first server is the master; every other server joins it.
 * Throws at the first server that fails to start, leaving the rest unstarted.
 */
export function startCluster(servers: ServerConfig[]): void {
  const [master] = servers;
  if (!master) return;

  servers.forEach((server, i) => {
    const args = [
      "start",
      `--advertise_address=${server.advertise_address}`,
      `--base_dir=${server.base_dir}`,
    ];
    if (i > 0) args.push(`--join=${master.advertise_address}`);

    console.log(`Starting yugabyted at ${server.advertise_address}`);
    execFileSync(server.yugabyted_path, args, { stdio: "inherit" });
  });
}

/**
 * Stops the servers in reverse order, so the nodes that joined go down before the master.
 * A failed stop does not throw. Returns the advertise addresses that could not be stopped.
 */
export function stopCluster(servers: ServerConfig[]): string[] {
  const failures: string[] = [];

  for (const server of [...servers].reverse()) {
    console.log(`Stopping yugabyted at ${server.advertise_address} (${server.base_dir})`);
    try {
      execFileSync(server.yugabyted_path, ["stop", "--base_dir=" + server.base_dir], {
        stdio: "inherit",
      });
    } catch {
      failures.push(server.advertise_address);
      console.error(`Failed to stop yugabyted at ${server.advertise_address}`);
    }
  }

  return failures;
}

/** Runs one yugabyted command without blocking the event loop. Logs stderr and rethrows on failure. */
async function runYugabyted(server: ServerConfig, args: string[], action: string): Promise<void> {
  try {
    await execFileAsync(server.yugabyted_path, args, { timeout: YUGABYTED_TIMEOUT_MS });
  } catch (err) {
    const e = err as Error & { stderr?: string };
    console.error(`yugabyted ${action} failed at ${server.advertise_address}: ${e.stderr || e.message}`);
    throw err;
  }
}

/**
 * Async version of startCluster(): same order and join arguments, but yields to the event loop while each
 * node starts. Throws at the first failure.
 */
export async function startClusterAsync(servers: ServerConfig[]): Promise<void> {
  const [master] = servers;
  if (!master) return;

  for (const [i, server] of servers.entries()) {
    const args = [
      "start",
      `--advertise_address=${server.advertise_address}`,
      `--base_dir=${server.base_dir}`,
    ];
    if (i > 0) args.push(`--join=${master.advertise_address}`);

    console.log(`Starting yugabyted at ${server.advertise_address}`);
    await runYugabyted(server, args, "start");
  }
}

/**
 * Async version of stopCluster(): stops in reverse order, yielding to the event loop while each node stops.
 * Unlike stopCluster(), throws at the first failure instead of returning the failed addresses.
 */
export async function stopClusterAsync(servers: ServerConfig[]): Promise<void> {
  for (const server of [...servers].reverse()) {
    console.log(`Stopping yugabyted at ${server.advertise_address} (${server.base_dir})`);
    await runYugabyted(server, ["stop", "--base_dir=" + server.base_dir], "stop");
  }
}

/** Deletes the data directory of each server. Call only after every server is stopped. */
export function removeData(servers: ServerConfig[]): void {
  for (const server of servers) {
    console.log(`Removing ${server.base_dir}`);
    rmSync(server.base_dir, { recursive: true, force: true });
  }
}
