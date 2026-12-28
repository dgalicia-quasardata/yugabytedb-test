# cassandra-driver ControlConnection reconnect test: results (patched driver)

- Driver: patched 4.10.0 (v4.10.0-4-ga67db06), **modified driver** (see Driver below)
- Started: 2026-12-28T20:25:20.521Z
- Duration: 99.2 s
- Status: **fix holds: no issue reproduced in 3 fallback recoveries**
- Full log: [results-patched.console-output.log](results-patched.console-output.log) (`Lnnn` links below point to lines in this log)

## Checks

| Result | Check |
| --- | --- |
| not seen | Host object replaced on reconnect; old Host pool not shut down (keeps reconnecting/connected) |
| not seen | client.shutdown() leaves sockets/pools of replaced Hosts open |
| not seen | ControlConnection health listeners registered more than once |
| not seen | ControlConnection connection event handlers (topology/status/schema) registered more than once |
| not seen | More than one concurrent ControlConnection reconnect loop |
| not seen | ControlConnection._refresh() rejected (error discarded or unhandled) |
| not seen | Client did not recover within 120 s after YugabyteDB restarted |
| not seen | ControlConnection has no connection and no reconnect scheduled after recovery (defect C signature) |
| not seen | Process does not exit by itself after client.shutdown() (still alive after 10 s) |

## Process exit

Exit code: 0

Process exited on its own after client.shutdown().

## Cycles

"Fallback recoveries" counts reconnects through `_initializeConnection()` (the NODEJS-632 path that triggers the defects). "Event handlers" is the number of `nodeTopologyChange` listeners on the ControlConnection connection. "Recovered after" is measured from `yugabyted start` returning to the first successful query.

| Cycle | Reconnect loops (expected 1) | Fallback attempts | Fallback recoveries | Host replaced | Alive replaced Hosts | 'socketClose' listeners | 'down' listeners | Event handlers | Open sockets | Recovered after | Log (down / up) |
| ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 1.1 | 11 | 1 | no | 0 | 2 | 2 | 1 | 2 | 1003 ms | [L152](results-patched.console-output.log#L152) / [L189](results-patched.console-output.log#L189) |
| 2 | 1.1 | 12 | 1 | no | 0 | 2 | 2 | 1 | 2 | 3004 ms | [L320](results-patched.console-output.log#L320) / [L370](results-patched.console-output.log#L370) |
| 3 | 1.1 | 11 | 1 | no | 0 | 2 | 2 | 1 | 2 | 1003 ms | [L498](results-patched.console-output.log#L498) / [L535](results-patched.console-output.log#L535) |

## Snapshots

| Snapshot | 'socketClose' listeners | 'down' listeners | Event handlers | Alive replaced Hosts | Open sockets | Log |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| baseline (connected) | 2 | 2 | 1 | 0 | 1 | [L24](results-patched.console-output.log#L24) |
| after client.shutdown() | 2 | 2 | 1 | 0 | 0 | [L543](results-patched.console-output.log#L543) |

## ControlConnection._refresh() rejections / unhandled rejections

None.

## Driver

- Variant: patched
- Directory: `/home/user1/VSCodeProjects/yugabytedb-test/vendor/cassandra-nodejs-driver`
- Version: 4.10.0
- Git: `v4.10.0-4-ga67db06`
- Changes on top of v4.10.0:

  - `a67db06 ControlConnection: close the connection when _initializeConnection() setup fails`
  - `3e29a3a ControlConnection: run one _refresh() at a time and always reschedule on failure`
  - `36751a9 ControlConnection: register health listeners and connection events once per reconnection`
  - `e12b7c6 ControlConnection: reuse the existing Host when reconnecting through _initializeConnection`

## Environment

| Setting | Value |
| --- | --- |
| Node.js | v24.18.0 |
| OS | Linux 6.19.3-edge-rockchip64 |
| cassandra-driver | 4.10.0 (v4.10.0-4-ga67db06) |
| Driver variant | patched |
| Driver directory | /home/user1/VSCodeProjects/yugabytedb-test/vendor/cassandra-nodejs-driver |
| Contact point | 127.0.0.101:9042 |
| yugabyted commands | /home/user1/VSCodeProjects/yugabytedb-test/database1 --base_dir=/home/user1/VSCodeProjects/yugabytedb-test/database1 |
| Cycles | 3 |
| Outage per cycle | 15000 ms (+2000 ms after yugabyted stop) |
| Reconnect delay (ConstantReconnectionPolicy) | 2000 ms |
| Settle time after recovery | 10000 ms |
| Prepared statements in the workload | 500 |
| rePrepareOnUp | true |
| YCQL release_version | 3.9-SNAPSHOT |
| YCQL data_center | datacenter1 |

yugabyted version:

```
----------------------------------------------------------------------
|                              Version                               |
----------------------------------------------------------------------
| Version        : 2026.1.3.3-b3                                     |
| Build Time     : 15 Dec 2026 01:09:54 UTC                          |
| Build Hash     : 5106bb324548a81ee3df3bbc939a70bc20e77e88          |
----------------------------------------------------------------------
```
