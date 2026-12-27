# cassandra-driver ControlConnection reconnect test: results (patched driver)

- Driver: patched 4.10.0 (v4.10.0-4-ga601294), **modified driver** (see Driver below)
- Started: 2026-12-27T07:11:41.751Z
- Duration: 127.6 s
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
| 1 | 0.9 | 13 | 1 | no | 0 | 2 | 2 | 1 | 2 | 4007 ms | [L152](results-patched.console-output.log#L152) / [L215](results-patched.console-output.log#L215) |
| 2 | 0.9 | 17 | 1 | no | 0 | 2 | 2 | 1 | 2 | 2002 ms | [L408](results-patched.console-output.log#L408) / [L458](results-patched.console-output.log#L458) |
| 3 | 0.9 | 18 | 1 | no | 0 | 2 | 2 | 1 | 2 | 4008 ms | [L651](results-patched.console-output.log#L651) / [L714](results-patched.console-output.log#L714) |

## Snapshots

| Snapshot | 'socketClose' listeners | 'down' listeners | Event handlers | Alive replaced Hosts | Open sockets | Log |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| baseline (connected) | 2 | 2 | 1 | 0 | 1 | [L24](results-patched.console-output.log#L24) |
| after client.shutdown() | 2 | 2 | 1 | 0 | 0 | [L722](results-patched.console-output.log#L722) |

## ControlConnection._refresh() rejections / unhandled rejections

None.

## Driver

- Variant: patched
- Directory: `/home/user1/VSCodeProjects/yugabytedb-test/vendor/cassandra-nodejs-driver`
- Version: 4.10.0
- Git: `v4.10.0-4-ga601294`
- Changes on top of v4.10.0:

  - `a601294 ControlConnection: close the connection when _initializeConnection() setup fails`
  - `e0e13cf ControlConnection: run one _refresh() at a time and always reschedule on failure`
  - `3677294 ControlConnection: register health listeners and connection events once per reconnection`
  - `de19db5 ControlConnection: reuse the existing Host when reconnecting through _initializeConnection`

## Environment

| Setting | Value |
| --- | --- |
| Node.js | v24.18.0 |
| OS | Linux 6.19.3-edge-rockchip64 |
| cassandra-driver | 4.10.0 (v4.10.0-4-ga601294) |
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
