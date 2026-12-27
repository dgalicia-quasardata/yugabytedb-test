import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

interface ServerConfig {
  yugabyted_path: string;
  advertise_address: string;
  port: number;
  base_dir: string;
}

interface Config {
  servers: ServerConfig[];
}

const projectDir = __dirname;

// Expands a leading "~" to the user's home directory (the shell does not do this for JSON values).
function expandHome(p: string): string {
  return p.startsWith("~") ? join(homedir(), p.slice(1)) : p;
}

const config: Config = JSON.parse(
  readFileSync(join(projectDir, "config.json"), "utf-8"),
);

// Stop in reverse order so the nodes that joined the cluster go down before the first node.
const servers = [...config.servers].reverse();
const failures: string[] = [];

for (const server of servers) {
  const binary = expandHome(server.yugabyted_path);
  const baseDir = resolve(projectDir, server.base_dir);

  console.log(`Stopping yugabyted at ${server.advertise_address} (${baseDir})`);
  try {
    execFileSync(binary, ["stop", "--base_dir=" + baseDir], {
      stdio: "inherit",
    });
  } catch {
    failures.push(server.advertise_address);
    console.error(`Failed to stop yugabyted at ${server.advertise_address}`);
  }
}

if (failures.length > 0) {
  console.error(`Failed to stop: ${failures.join(", ")}`);
  process.exit(1);
}

// Every node is stopped, so it is safe to delete their data directories.
for (const server of servers) {
  const baseDir = resolve(projectDir, server.base_dir);
  console.log(`Removing ${baseDir}`);
  rmSync(baseDir, { recursive: true, force: true });
}

console.log("All yugabyted servers stopped.");
