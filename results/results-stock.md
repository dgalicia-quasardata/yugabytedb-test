# cassandra-driver ControlConnection reconnect test: results (stock driver)

- Driver: stock 4.10.0, unmodified npm package
- Started: 2026-12-27T07:23:51.442Z
- Duration: 0.5 s
- Status: **FATAL error, run aborted**
- Full log: [results-stock.console-output.log](results-stock.console-output.log) (`Lnnn` links below point to lines in this log)

## Fatal error

See [L11](results-stock.console-output.log#L11).

```
NoHostAvailableError: All host(s) tried for query failed. First host tried, 127.0.0.101:9042: Error: connect ECONNREFUSED 127.0.0.101:9042
    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1706:16)
    at TCPConnectWrap.callbackTrampoline (node:internal/async_hooks:130:17) {
  errno: -111,
  code: 'ECONNREFUSED',
  syscall: 'connect',
  address: '127.0.0.101',
  port: 9042
}. See innerErrors.
    at ControlConnection._borrowFirstConnection (/home/user1/VSCodeProjects/yugabytedb-test/node_modules/cassandra-driver/lib/control-connection.js:309:15)
    at process.processTicksAndRejections (node:internal/process/task_queues:104:5)
    at async ControlConnection._initializeConnection (/home/user1/VSCodeProjects/yugabytedb-test/node_modules/cassandra-driver/lib/control-connection.js:528:7)
    at async ControlConnection.init (/home/user1/VSCodeProjects/yugabytedb-test/node_modules/cassandra-driver/lib/control-connection.js:214:5)
    at async Client._connect (/home/user1/VSCodeProjects/yugabytedb-test/node_modules/cassandra-driver/lib/client.js:515:5)
    at async Client._execute (/home/user1/VSCodeProjects/yugabytedb-test/node_modules/cassandra-driver/lib/client.js:1002:5)
    at async main (/home/user1/VSCodeProjects/yugabytedb-test/test.ts:504:18)
```

## Process exit

Exit code: 2


## Cycles

"Fallback recoveries" counts reconnects through `_initializeConnection()` (the NODEJS-632 path that triggers the defects). "Event handlers" is the number of `nodeTopologyChange` listeners on the ControlConnection connection. "Recovered after" is measured from `yugabyted start` returning to the first successful query.

| Cycle | Reconnect loops (expected 1) | Fallback attempts | Fallback recoveries | Host replaced | Alive replaced Hosts | 'socketClose' listeners | 'down' listeners | Event handlers | Open sockets | Recovered after | Log (down / up) |
| ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| - | | | | | | | | | | | |

## Snapshots

| Snapshot | 'socketClose' listeners | 'down' listeners | Event handlers | Alive replaced Hosts | Open sockets | Log |
| --- | ---: | ---: | ---: | ---: | ---: | --- |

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
