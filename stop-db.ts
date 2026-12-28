import { loadConfig, removeData, stopCluster } from "./lib/yugabyted";

const servers = loadConfig(__dirname);

const failures = stopCluster(servers);
if (failures.length > 0) {
  console.error(`Failed to stop: ${failures.join(", ")}`);
  process.exit(1);
}

// Every node is stopped, so it is safe to delete their data directories.
removeData(servers);

console.log("All yugabyted servers stopped.");
