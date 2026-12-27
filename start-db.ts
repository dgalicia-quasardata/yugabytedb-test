import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

interface ServerConfig {
  yugabyted_path: string;
  advertise_address: string;
  port: number;
  base_dir: string;
}

const projectDir = __dirname;
const config: { servers: ServerConfig[] } = JSON.parse(
  readFileSync(join(projectDir, "config.json"), "utf-8"),
);

const expandHome = (p: string) =>
  p.startsWith("~") ? join(homedir(), p.slice(1)) : p;

// `yugabyted status` exits 0 whether or not a server is running, so the output is checked instead.
// A missing binary throws here, before anything is deleted.
function isRunning(server: ServerConfig): boolean {
  const baseDir = resolve(projectDir, server.base_dir);
  const result = spawnSync(
    expandHome(server.yugabyted_path),
    ["status", "--base_dir=" + baseDir],
    { encoding: "utf-8" },
  );
  if (result.error) throw result.error;
  return !(result.stdout + result.stderr).includes("is not running");
}

// Refuse to continue while any server is up, so its data directory is not deleted underneath it.
const running = config.servers.filter(isRunning);
if (running.length > 0) {
  console.error(
    "yugabyted is still running at " +
      running.map((s) => s.advertise_address).join(", ") +
      ".",
  );
  console.error("Run `npm run stop-db` first, then run `npm run start-db` again.");
  process.exit(1);
}

for (const server of config.servers) {
  const baseDir = resolve(projectDir, server.base_dir);
  console.log(`Removing ${baseDir}`);
  rmSync(baseDir, { recursive: true, force: true });
}

const ip = config.servers[0].advertise_address;

config.servers.forEach((server, i) => {
  const args = [
    "start",
    `--advertise_address=${server.advertise_address}`,
    `--base_dir=${resolve(projectDir, server.base_dir)}`,
  ];
  if (i > 0) args.push(`--join=${ip}`); // first server is the yugabyte master

  console.log(`Starting yugabyted at ${server.advertise_address}`);
  execFileSync(expandHome(server.yugabyted_path), args, { stdio: "inherit" });
});