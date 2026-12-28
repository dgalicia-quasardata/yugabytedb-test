# cassandra-driver ControlConnection reconnect test: results (stock driver)

- Driver: stock 4.10.0, unmodified npm package
- Started: 2026-12-28T20:20:17.991Z
- Duration: 109.3 s
- Status: **6 of 9 issues REPRODUCED**
- Full log: [results-stock.console-output.log](results-stock.console-output.log) (`Lnnn` links below point to lines in this log)

## Checks

| Result | Check |
| --- | --- |
| **REPRODUCED** | Host object replaced on reconnect; old Host pool not shut down (keeps reconnecting/connected) |
| **REPRODUCED** | client.shutdown() leaves sockets/pools of replaced Hosts open |
| **REPRODUCED** | ControlConnection health listeners registered more than once |
| **REPRODUCED** | ControlConnection connection event handlers (topology/status/schema) registered more than once |
| **REPRODUCED** | More than one concurrent ControlConnection reconnect loop |
| not seen | ControlConnection._refresh() rejected (error discarded or unhandled) |
| not seen | Client did not recover within 120 s after YugabyteDB restarted |
| not seen | ControlConnection has no connection and no reconnect scheduled after recovery (defect C signature) |
| **REPRODUCED** | Process does not exit by itself after client.shutdown() (still alive after 10 s) |

## Process exit

Exit code: 1 (at least one issue reproduced)

**Process still alive 10 s after client.shutdown()**, forced exit ([L1236](results-stock.console-output.log#L1236)). Active resources: `["TTYWrap","TTYWrap","TCPSocketWrap","TCPSocketWrap","TCPSocketWrap","TCPSocketWrap","TCPSocketWrap","TCPSocketWrap","Timeout","Timeout","Timeout","Timeout","Timeout","Timeout","Timeout","Timeout","Timeout"]`

## Cycles

"Fallback recoveries" counts reconnects through `_initializeConnection()` (the NODEJS-632 path that triggers the defects). "Event handlers" is the number of `nodeTopologyChange` listeners on the ControlConnection connection. "Recovered after" is measured from `yugabyted start` returning to the first successful query.

| Cycle | Reconnect loops (expected 1) | Fallback attempts | Fallback recoveries | Host replaced | Alive replaced Hosts | 'socketClose' listeners | 'down' listeners | Event handlers | Open sockets | Recovered after | Log (down / up) |
| ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 1 | 1.1 | 11 | 1 | yes | 1 | 3 | 3 | 2 | 2 | 1002 ms | [L148](results-stock.console-output.log#L148) / [L190](results-stock.console-output.log#L190) |
| 2 | 2.1 | 22 | 2 | yes | 2 | 6 | 5 | 4 | 4 | 1002 ms | [L438](results-stock.console-output.log#L438) / [L514](results-stock.console-output.log#L514) |
| 3 | 4.3 | 48 | 3 | yes | 3 | 10 | 8 | 7 | 7 | 3005 ms | [L1001](results-stock.console-output.log#L1001) / [L1191](results-stock.console-output.log#L1191) |

## Snapshots

| Snapshot | 'socketClose' listeners | 'down' listeners | Event handlers | Alive replaced Hosts | Open sockets | Log |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| baseline (connected) | 2 | 2 | 1 | 0 | 1 | [L20](results-stock.console-output.log#L20) |
| after client.shutdown() | 10 | 8 | 7 | 3 | 6 | [L1205](results-stock.console-output.log#L1205) |

## ControlConnection._refresh() rejections / unhandled rejections

None.

## Driver

- Variant: stock
- Directory: `/home/user1/VSCodeProjects/yugabytedb-test/node_modules/cassandra-driver`
- Version: 4.10.0
- Git: not a git checkout

## Environment

| Setting | Value |
| --- | --- |
| Node.js | v24.18.0 |
| OS | Linux 6.19.3-edge-rockchip64 |
| cassandra-driver | 4.10.0 |
| Driver variant | stock |
| Driver directory | /home/user1/VSCodeProjects/yugabytedb-test/node_modules/cassandra-driver |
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
