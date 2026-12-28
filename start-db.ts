import { isRunning, loadConfig, removeData, startCluster } from "./lib/yugabyted";

const servers = loadConfig(__dirname);

// Refuse to continue while any server is up, so its data directory is not deleted underneath it.
// A missing binary throws from isRunning(), before anything is deleted.
const running = servers.filter(isRunning);
if (running.length > 0) {
  console.error(
    "yugabyted is still running at " +
      running.map((s) => s.advertise_address).join(", ") +
      ".",
  );
  console.error("Run `npm run stop-db` first, then run `npm run start-db` again.");
  process.exit(1);
}

removeData(servers);
startCluster(servers);