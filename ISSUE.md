# Issue

cassandra-driver 4.10.0 clients don't recover after an all-hosts-down outage (YugabyteDB YCQL)

## Goal for yugabytedb-test

1. Reproduce the driver defects below with the Node.js script `test.ts` (`npm run test:stock`) against a local YugabyteDB.
2. Capture output (logs, counters, summary) that can go into an upstream bug report for
   `apache/cassandra-nodejs-driver`.

`test.ts` sits next to this file. Improve it if needed, but follow the rules in "Reproduction rules".

## Environment

| Item | Value |
|---|---|
| Driver | `cassandra-driver` **4.10.0** (Apache Cassandra Node.js Driver) |
| Database | YugabyteDB YCQL (Cassandra-compatible API), port 9042; single node at `127.0.0.101` (`config.json`) |
| Local install | <https://download.yugabyte.com/local#linux>, provides the `~/yugabyte/bin/yugabyted` command used by `test.ts`, `start-db.ts` and `stop-db.ts` |
| OS | Linux |

## Production symptom (where the issue came from)

- A long-running Node.js service uses `cassandra.Client` against a 2-node YugabyteDB cluster
  (`192.168.25.47`, `192.168.25.48`).
- Every few weeks or months, both nodes briefly refuse connections or time out. After YugabyteDB recovers,
  some clients **never reconnect**. Queries keep failing until the process restarts
  (`systemctl restart`).
- Raising timeouts (below) made it happen less often, but it still happens.

Log excerpt (driver `log` events, re-printed by the app with a `[ycql:<region>:<keyspace>]` prefix):

```
warning Connection: There was an error when trying to connect to the host 192.168.25.48:9042 DriverError: Connection timeout
warning Connection: There was an error when trying to connect to the host 192.168.25.47:9042 Error: connect ECONNREFUSED 192.168.25.47:9042
error ControlConnection: ControlConnection failed to acquire a connection NoHostAvailableError: All host(s) tried for query failed. First host tried, 192.168.25.48:9042: Error: connect ECONNREFUSED ...
    at ControlConnection._borrowFirstConnection (lib/control-connection.js:309:15)
    at async ControlConnection._initializeConnection (lib/control-connection.js:528:7)
    at async ControlConnection._refreshControlConnection (lib/control-connection.js:443:9)
    at async ControlConnection._refresh (lib/control-connection.js:472:7)
warning ControlConnection: ControlConnection could not reconnect, scheduling reconnection in 2000ms
```

The stack trace shows the failure is on the **fallback path**
`_refresh → _refreshControlConnection → _initializeConnection` (see defect A).

## Client options

Options used by the Client in `test.ts`:

```js
new Client({
  contactPoints: ['127.0.0.101:9042'],          // from config.json
  localDataCenter: local.data_center,           // read from system.local ("datacenter1")
  policies: { reconnection: new policies.reconnection.ConstantReconnectionPolicy(2000) },
  rePrepareOnUp: true                           // REPREPARE_ON_UP; false is a control run
})
```

`keyspace`, `pooling` and `socketOptions` are left at driver defaults. Queries use the qualified name `test.kv`.

## Terms: pools and the control connection

| Term | Meaning in cassandra-driver 4.10.0 |
|---|---|
| Contact point | An `address:port` from `contactPoints` (`127.0.0.101:9042` here). Used to create the first Hosts and again when the fallback path re-resolves contact points. |
| Host | The driver's object for one cluster node (`Host`). Stored in `client.hosts`, a `HostMap` keyed by address. It has an `isUp()` state and owns exactly one connection pool. |
| Connection | One socket to a node, managed by the `Connection` class. Queries and the control connection both use connections. |
| Host pool | `HostConnectionPool`, available as `host.pool`. The connections the driver keeps open to one Host. It reconnects on its own schedule (the reconnection policy, 2000 ms here), and when a new connection opens it marks the Host UP (`setUp()`). Each Host has its own pool and its own retry timer. |
| Host UP / DOWN | The Host's state, set by its pool. The request handler skips Hosts that are not UP, so queries only go to UP Hosts. |
| Control connection | `ControlConnection`, `client.controlConnection`. A single connection the driver uses for itself, not for application queries. It reads `system.local` and `system.peers`, keeps the cluster metadata up to date, and receives server events (`nodeTopologyChange`, `nodeStatusChange`, `nodeSchemaChange`). It runs on one Host (`controlConnection.host`) over one connection (`controlConnection.connection`), borrowed from a Host's pool. |
| Health listeners | Listeners that detect a lost control connection: `down` on the control Host and `socketClose` on the control connection. Either one starts `ControlConnection._refresh()`. |
| Reconnect loop (`_refresh`) | The retry loop that restores the control connection. Each attempt uses one of two paths, described below. |
| Normal path | `_borrowAConnection()`: reuses a connection from a Host that is UP. |
| Fallback path (NODEJS-632) | Used when no Host is UP. The driver re-resolves the contact points and calls `_initializeConnection()`, which is the same setup used on the first connect. |
| Fallback recovery | A successful `_initializeConnection()` after the first connect. The test counts these as "Fallback recoveries". |
| Replaced Host (orphan) | A Host object that `client.hosts` no longer references because `_setLocalInfo()` created a new Host for the same address. If nothing shuts the old one down, its pool keeps reconnecting and holding sockets (defect A). The test counts these as "Alive replaced Hosts". |
| `rePrepareOnUp` | When a Host comes UP, the driver re-prepares the prepared statements it knows about on that Host. |

## Defects found by reading the driver source (4.10.0)

Line numbers are for `node_modules/cassandra-driver/lib/` in the stock 4.10.0 npm package (checked against
`node_modules`). Re-check them before citing.

### Background: the fallback path (NODEJS-632)

- `ControlConnection._refresh(hostIterator)` (`control-connection.js` ~455–510) runs when the control
  connection's socket closes or its host goes DOWN (listeners come from `_setHealthListeners`, ~217–262).
  At the start it sets `this.host = null; this.connection = null`.
- `_refreshControlConnection` (~426–447) first tries `_borrowAConnection(hostIterator)`, which only uses
  hosts that are UP. If that throws (all hosts DOWN), it logs
  `"ControlConnection could not reconnect using existing connections.  Refreshing contact points and retrying"`,
  re-resolves the contact points and calls **`_initializeConnection()`** (~516–553). That method was written
  for the first connect.
- When `_refresh` fails, it logs `"ControlConnection could not reconnect, scheduling reconnection in Nms"` and
  calls `setTimeout(() => this._refresh(), delay)`.
- Each `Host` has its own pool. Its reconnects are scheduled by `Host._checkPoolState()` /
  `HostConnectionPool.scheduleNewConnectionAttempt()` (`host.js` ~381, `host-connection-pool.js` ~330). A host only
  becomes UP again when **its own pool** opens a connection (`Host._onNewConnectionOpen` ~403, which calls `setUp()`).
- `RequestHandler.getNextConnection()` (`request-handler.js` ~74–110) skips hosts where `!host.isUp()`.

The race that decides whether the bugs trigger: after the outage ends, if the **control connection's
retry** (every 2 s) runs before **any host pool's retry** (also every 2 s, via the same `ConstantReconnectionPolicy`),
the driver takes the fallback path. If a pool reconnects first, the normal path runs and nothing goes wrong.

### Defect A: the Host object is replaced but the old one is never shut down (verified in code)

- `_initializeConnection()` calls `_refreshHosts(initializing = true, ...)` (~535), which calls
  `_setLocalInfo(initializing = true, ...)` (~734–765).
- When `initializing` is true, `_setLocalInfo` **always creates a new `Host`** (~750) and calls
  `this.hosts.set(endpoint, localHost)` (~751), even though a `Host` for that endpoint already exists.
- `HostMap.set()` (`host.js` ~558–580) puts the new object in place of the old one and emits `remove(old)`
  then `add(new)`. `Client`'s `hostRemove` listener (`client.js` ~1044) only calls `old.removeAllListeners()`.
- **Nothing calls `old.shutdown()`.** The old `Host`'s pool still has its reconnect timer. Its `pool.on('open')`
  handler is registered on the pool, not the host, so `removeAllListeners()` doesn't remove it.
  The old pool keeps reconnecting and holding sockets.
- `Client._shutdown()` (`client.js` ~883–915) only shuts down `this.hosts.values()`, so the orphaned pool
  **survives `client.shutdown()`**. Expected effect: open sockets and timers keep the process alive.

### Defect B: health listeners registered twice, so reconnect loops multiply (verified in code)

- `_initializeConnection()` ends with `this._setHealthListeners(this.host, this.connection)` (~551).
- It returns to `_refresh()`, which calls `this._setHealthListeners(this.host, this.connection)` **again** (~506) for
  the same host and connection. Each call adds `host.once('down')`, `host.once('ignore')` and
  `connection.once('socketClose')`, each with its own `wasRefreshCalled` guard.
- On the next disconnect **both** handler sets fire, so 2 `_refresh()` loops start, each with its own `setTimeout`
  chain. If later recoveries also take the fallback path, this can keep doubling.
- Expected effect: during the next outage, `"could not reconnect, scheduling reconnection"` appears N times per
  2 s instead of once, with competing loops (see defect C).

### Defect C: concurrent `_refresh()` loops can end silently (hypothesis, needs runtime evidence)

- Every `_refresh()` starts with `this.connection = null`. With 2 or more loops running (defect B), one loop
  can null `this.connection` while another is past `_refreshControlConnection` and inside `_refreshHosts`.
- `_refresh`'s second `catch` runs `this._triedHosts[this.connection.endpoint] = err` (~495), which would throw
  `TypeError: Cannot read properties of null (reading 'endpoint')`.
- `_refresh` is called through `promiseUtils.toBackground()` (`promise-utils.js` ~151–152:
  `promise.catch(() => {})`), so the rejection is **discarded** and that loop never reschedules.
- Combined with a stolen or overwritten `this.connection` / `this.host`, the control connection could end up
  with no loop and no connection. This would match "never recovers" in production. **Not confirmed at runtime.**

### Defect D: connection leaked in `_initializeConnection` (verified in code; hard to reproduce)

- In the `while (true)` loop, if `_getSupportedOptions()`, `_refreshHosts()` or `_registerToConnectionEvents()`
  throws, the `catch` only records the error and loops. **The connection that was just opened is never
  closed**, and `this.connection` is overwritten next time round.
- Reproducing this needs the server to accept the TCP/STARTUP handshake and then fail the `system.local` /
  `system.peers` queries (for example, YugabyteDB mid-startup, or fault injection through a TCP proxy).

### Defect E: hosts dropped for good during partial recovery (hypothesis; multi-node only)

- `setPeersInfo()` (~782–860) removes every host missing from `system.peers` (other than `this.host`)
  with `h.shutdown(true)` (~850) and `hosts.removeMultiple()` (~854). That host is gone until a later topology
  refresh adds it back.
- **Believed, not verified:** YugabyteDB's `system.peers` only lists **live** tservers. If so, a refresh
  while one node is still down drops that node.
- Needs a 2–3 node local cluster. `config.multi_node.json` / `start-db.ts` already set this up
  (`yugabyted start --advertise_address=127.0.0.10N --join=127.0.0.101 --base_dir=./databaseN`).

### Defect B2: connection event handlers registered twice (verified in code)

- Same cause as defect B: after `_initializeConnection()` returns to `_refresh()`, `_refresh()` also calls
  `_refreshHosts(false, true)` (~490) and `_registerToConnectionEvents()` (~492) again for the same connection.
  `_initializeConnection()` already called both (~535–536).
- `_registerToConnectionEvents()` (~565) adds `nodeTopologyChange`, `nodeStatusChange` and `nodeSchemaChange`
  handlers each time, so every server event is handled twice after a fallback recovery (and sends a second
  `REGISTER` request).
- Evidence: `controlConnection.connection.listenerCount('nodeTopologyChange')` is higher than the baseline (1).

### Unrelated (already fixed): PR #432

PR #432 "Fix retry on socket error" (released in 4.9.0) fixed `_handleError` being called with the wrong
arguments in `RequestExecution.restart()`. That is query retry, not control connection or pool reconnection,
so it **doesn't affect** defects A–E.

## Reproduction rules

- **No behavior changes to the driver.** Reading internals to measure is fine:
  `client.controlConnection`, `.host`, `.connection`, `Host.pool.connections`,
  `pool.hasScheduledNewConnection()`, `pool.isClosing()`, `listenerCount(...)`. Wrapping
  `ControlConnection.prototype._refresh` / instance `_refresh` **only to record and rethrow** rejections is
  fine. State all of this in the bug report.
- Use the public `yugabyted stop` / `yugabyted start` for outages; no iptables or kernel tricks unless needed
  for defect D/E.
- Bootstrap with a separate short-lived client: read `system.local.data_center` and `release_version`, create
  keyspace `test`, table `kv` and one row, then shut it down.
- Keep a light workload running (one prepared `SELECT` per second, cycling through 500 distinct statements that
  differ only by `LIMIT`) so the pools carry real traffic and the hosts re-prepare on UP.
- Run several stop/start cycles (default 3, outage 15 s by `OUTAGE_MS`), because the race above decides
  whether the fallback path runs.
- Give each `Host` object a stable ID (`WeakMap`, `hid()`) so it's visible when an object gets replaced.

## Evidence to capture (acceptance criteria)

| Defect | Evidence that proves it |
|---|---|
| A | A `hostRemove` event where `client.hosts.get(addr) !== removedHost`, after which the removed Host's pool still has `connections > 0` or `hasScheduledNewConnection() === true` and `isClosing() === false` |
| A (shutdown) | After `await client.shutdown()`: open `net.Socket`s to port 9042 > 0 (`process._getActiveHandles()`), and the process doesn't exit by itself (print `process.getActiveResourcesInfo()`) |
| B | After a recovery through the fallback path, `controlConnection.connection.listenerCount('socketClose')` and `controlConnection.host.listenerCount('down')` are higher than the baseline from before the first outage |
| B (loops) | During the next outage, the rate of `"could not reconnect, scheduling reconnection"` logs × 2000 ms ÷ elapsed time ≈ 2 or more |
| C | A recorded rejection of `_refresh()` (for example `TypeError ... 'endpoint'`), or the defect C signature (`controlConnectionLost`): queries work, `controlConnection.connection === null` and no reconnect is logged during the 10 s settle time |
| Any | Did queries recover after YugabyteDB restarted (yes/no, time taken, "Recovered after" column) |

Also record versions: `node --version`, OS, driver version, `yugabyted version`, and
`system.local.release_version`. `test.ts` writes all of these to `results/results-<variant>.md`.

The script ends with a list of checks (REPRODUCED / not seen), a table per cycle, and the process exit code.
Exit codes: `0` nothing reproduced and the fallback path ran, `1` at least one check reproduced, `2` fatal error,
`3` inconclusive (the fallback path never ran and nothing reproduced).

## Expected (correct) behavior to state in the bug report

- Reconnecting the control connection after all hosts were DOWN shouldn't create a second `Host` object
  for an existing endpoint, or should shut the old one down.
- `_setHealthListeners` should run once per (host, connection), so there's only ever one `_refresh` loop.
- A failure inside `_refresh` should always reschedule (or at least log), not be discarded silently.
- Connections opened in `_initializeConnection` that fail post-handshake setup should be closed.
- `client.shutdown()` should release every socket and timer the client created.

## Output format for the bug report

1. Title: `ControlConnection fallback reconnect (NODEJS-632 path) orphans Host pools and duplicates health listeners`
2. Environment table (above).
3. Steps: See `Running the tests` for steps to perform,
4. Trimmed log excerpt for each reproduced defect, plus the summary table.
5. Code references (file and approximate line, as listed above).
6. Expected vs. actual behavior.
7. Note on the read-only instrumentation used.

## Summary table columns

The "Cycles" table in `results/results-<variant>.md` has one row per stop/start cycle. The values are measured in `test.ts`:

| Column | Meaning |
|---|---|
| Cycle | Cycle number, 1 to `CYCLES`. |
| Reconnect loops (expected 1) | Estimated number of concurrent ControlConnection reconnect loops: reconnect attempts logged during the outage × 2000 ms ÷ outage time. A value of 1.5 or more is reported as REPRODUCED. |
| Fallback attempts | Count of `Refreshing contact points and retrying` log lines in this cycle (the NODEJS-632 fallback path being entered). |
| Fallback recoveries | Count of successful `_initializeConnection()` calls after the first connect in this cycle. Zero means the fallback path never ran. |
| Host replaced | `yes` if `client.hosts` got a new `Host` object for an address it already had during this cycle. |
| Alive replaced Hosts | Cumulative count of replaced `Host` objects (from all cycles so far) whose pool is not closing and still has connections or a scheduled reconnect. |
| 'socketClose' listeners | `socketClose` listeners on the ControlConnection's connection, after the cycle settles. Baseline is in the Snapshots table. |
| 'down' listeners | `down` listeners on the ControlConnection's host, after the cycle settles. |
| Event handlers | `nodeTopologyChange` listeners on the ControlConnection's connection. More than the baseline means duplicate event handling (defect B2). |
| Open sockets | TCP sockets to the contact points among the process's active handles. |
| Recovered after | Time from `yugabyted start` returning to the first successful query, polled every 1 s. `not recovered` after 120 s. |
| Log (down / up) | Links to the log line of the "database down" snapshot and of the "database up again" snapshot. |

The "Snapshots" table uses the same metrics for two points: the baseline (connected, before the first outage) and the state after `client.shutdown()` returned. Only the baseline row is compared against the cycle values. The after-shutdown row shows what is still open after shutdown.

## Running the tests

Download and install yugabyte using:

```
cd
wget https://software.yugabyte.com/releases/2026.1.3.3/yugabyte-2026.1.3.3-b3-linux-x86_64.tar.gz
tar xvfz yugabyte-2026.1.3.3-b3-linux-x86_64.tar.gz && cd yugabyte-2026.1.3.3/

# wget https://software.yugabyte.com/releases/2026.1.3.3/yugabyte-2026.1.3.3-b3-el8-aarch64.tar.gz
# tar xvfz yugabyte-2026.1.3.3-b3-el8-aarch64.tar.gz && cd yugabyte-2026.1.3.3/

./bin/post_install.sh

cd && ln -sf ~/yugabyte-2026.1.3.3 yugabyte
```

The following command should be available: `~/yugabyte/bin/yugabyted`.

Afterwards, run the following commands in the yugabytedb-test folder:

```
npm install
npm run start-db
npm run test:stock
npm run setup-patched-driver
npm run test:patched
npm run stop-db
```

Stock driver results are written to `results/results-stock.md`, `results/results-stock.json` and `results/results-stock.console-output.log`.

Patched driver results are written to `results/results-patched.md`, `results/results-patched.json` and `results/results-patched.console-output.log`.

`npm run test:patched` runs the same `test.ts` script against a **modified** driver built from `patches/`
(one commit per fix: 0001 for A, 0002 for B/B2, 0003 for C, 0004 for D, on top of tag `v4.10.0`). 

The "No behavior changes to the driver" rule applies to the stock run, which is the reproduction. The
patched run deliberately changes the driver and is only evidence that the proposed fixes work.

### Patches folder

`patches/` holds one commit per fix on top of tag `v4.10.0` of <https://github.com/apache/cassandra-nodejs-driver> (the tag is identical to the npm package 4.10.0). All changes are in `lib/control-connection.js`:

| Patch | Fixes |
|---|---|
| `0001` | A: reuse the existing `Host` when reconnecting through `_initializeConnection()`, and call `host.checkIsUp()` so its pool reconnects and re-prepares at once |
| `0002` | B: skip the repeated `_refreshHosts()` / `_registerToConnectionEvents()` / `_setHealthListeners()` after the fallback; only one set of health listeners can exist |
| `0003` | C: one `_refresh()` at a time, a single reconnect timer (cleared on shutdown), no null dereference, unexpected errors are logged and rescheduled |
| `0004` | D: close the connection when the setup in `_initializeConnection()` fails |

### setup-patched-driver script

Running `npm run setup-patched-driver` invokes `setup-patched-driver.sh`.

`setup-patched-driver.sh` is safe to re-run; `--force` deletes the clone and starts again.

To change a fix, commit in `vendor/cassandra-nodejs-driver` and re-export with `git format-patch v4.10.0 -o ../../patches`.

### Exit codes

`test.ts` exit codes: `0` nothing reproduced and the fallback path ran, `1` at least one check reproduced, `2` fatal error, `3` inconclusive (the fallback path never ran and nothing reproduced). Before this change, the earlier stock run (`results/results-stock.md`) exited `0` even though no fallback recovery happened.

## config.json

The `config.json` file has the following structure:

```js
{
    "servers": [
        {
            "yugabyted_path": "~/yugabyte/bin/yugabyted",
            "advertise_address": "127.0.0.101",
            "port": 9042,
            "base_dir": "./database1"
        }
    ]
}
```

The server parameters are shown below:

| Parameter | Description |
|----------|-------------|
| yugabyted_path | Path to the `yugabyted` binary file |
| advertise_address | The ip address of the database node |
| port | The port the database node |
| base_dir | The data folder for the database node |


## Optional environment variables

| Variable | Default | Description |
|---|---|---|
| `CYCLES` | `3` | Number of stop/start cycles |
| `OUTAGE_MS` | `15000` | How long the database stays stopped per cycle |
| `PREPARED_STATEMENTS` | `500` | Number of distinct prepared statements the workload uses (1–500). More statements are re-prepared when the host comes back UP, which widens the window in which the control connection can take the fallback path |
| `REPREPARE_ON_UP` | `true` | `false` sets the driver's `rePrepareOnUp` to false, as a control. The host is marked UP right after its connection opens, so the window closes and the fallback should stop appearing |
| `VERBOSE` | not set | `VERBOSE=1` prints all driver logs |
| `DRIVER` | `stock` | `stock`: `node_modules/cassandra-driver`; `patched`: the modified driver |
| `DRIVER_PATH` | `vendor/cassandra-nodejs-driver` | Directory of the patched driver |
| `RESULTS_FILE` | `results/results-<variant>.md` | Results file (the JSON file goes next to it) |
| `LOG_FILE` | `results/results-<variant>.console-output.log` | Log file |

## Known limitations

- Single node (`config.json`, one server at `127.0.0.101`): A and B are timing dependent. In the stock run
  (`results/results-stock.md`, 3 cycles), 7 fallback recoveries happened (1, 2 and 4 per cycle). Defects A, B, B2 and
  the shutdown leak were reproduced, and 2 or more concurrent reconnect loops were seen. C was not seen.
  The host pool still wins most races, so the fallback is taken only some of the time. D needs fault injection.
  E needs several nodes.
- `config.multi_node.json` lists three nodes (`127.0.0.101`–`103`). `start-db.ts` starts the extra nodes with
  `--join` from the first node. `test.ts` reads only `config.json`, so the multi-node config is not used for
  the repro yet. Use it to test E.
- If no cycle goes through the fallback path, the script prints a NOTE and exits `3` (inconclusive) instead of
  claiming nothing is wrong. Re-run it.



