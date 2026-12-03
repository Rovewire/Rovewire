# Peer connectivity probe

For a direct connection with a fixed local UDP port, use `connect IP:PORT --bind IPv4:PORT`. The startup line reports the bound port.

Build the probe with `cargo build --locked -p peer-connectivity`. Run it without arguments to exchange two capability queries over a direct connection between ephemeral endpoints in one process. The endpoint that accepted the connection sends the first query. Each response must carry the expected request identifier and capability.

When deploying the `relayed_grants` probe to another worker, copy the
`identity-rotation` and `authorization` directories together. Set
`ROVEWIRE_WORKER_ADAPTER` on the worker to the absolute path of its
`identity-rotation/relay-fixture.mjs`. By default the probe resolves the
adapter from the build checkout. The worker requires Node.js with
`node:sqlite` and Python.

## Receipt recovery across a WAN

At revision `e1e4218`, a public Ubuntu requester and a WSL worker exercised
two recovery paths. Each row describes one run.

| Transport | Interruption | Observed result |
|---|---|---|
| Direct QUIC | The Ubuntu listener submitted two request IDs against one grant, retried the accepted request, then reopened the connection for lookup. | One request was denied. The receipt matched before and after reconnection. The WSL dialer recorded one start and exit code 0. |
| Self-hosted relay | The relay ran on the Ubuntu requester host, admitted the two peer identities, and carried the WSL worker's WAN traffic. Both endpoints disabled direct IP transport. The worker dropped the submission reply after execution. | Lookup on a newly negotiated connection returned the original receipt. The worker recorded one start and exit code 0. Relay counters increased by 65,827 bytes received and 62,227 bytes sent. |

The byte counts include protocol traffic. Repeating these runs requires the
same receipt and start-count checks. Cellular interface changes and event
replay across independent processes require separate runs.

## Resume terminal events after disconnect

Run the paired probes in separate terminals against the same private relay.
Start the worker with an empty directory, then start the requester.

```sh
relayed_grants serve-replay RELAY_URL EMPTY_DIRECTORY
relayed_grants resume-events RELAY_URL
```

Each process prints an endpoint ID. Paste the other endpoint's ID (the value
after `id=`) into each terminal. After recovering the receipt, the requester
disconnects at cursor 2 and opens a new connection to read the remaining exit
event. Check for `replayed_events=1` on the requester and
`receipt_matched=true starts=1` on the worker.

The `serve-events` fixture handles the initial event lookup and finishes when
that connection closes. Use `serve-replay` when the requester reconnects for
the suffix.

## Connect two processes

1. Start `peer-connectivity listen` on a host reachable over IPv4. Note the printed endpoint ID and UDP port.
2. On the other host, start `peer-connectivity connect IP:PORT` using the listener's reachable IP address and printed port. It prints its own endpoint ID.
3. Exchange the public IDs over a trusted channel. Enter the other process's ID on standard input at each terminal. Each invocation generates a new identity.
4. Check both exit codes and replies. To exercise rejection, repeat with a different expected ID at the listener. Neither process should receive a capability reply.

### Android emulator and Linux

Run the Android build in an interactive ADB shell with `listen`. On the emulator host, map an available host UDP port to the printed guest port with `adb -s SERIAL emu redir add udp:HOST_PORT:GUEST_PORT`. From Linux with access to the host loopback, run `peer-connectivity connect 127.0.0.1:HOST_PORT`. Exchange endpoint IDs as above. Remove the mapping afterward with `adb -s SERIAL emu redir del udp:HOST_PORT`.

On API 35 x86_64 with a WSL Linux peer, this topology delivered the Android-originated capability query followed by the Linux-originated query over the same QUIC connection. In the opposite dialing topology, the emulator's connection attempt to the WSL interface address timed out. Record the UDP forwarding setup alongside any latency measurement.

## Force a private relay

For an HTTPS relay using a private certificate authority, set `ROVEWIRE_RELAY_CA_DER` to its DER-encoded root certificate. The probe then trusts only that root for relay TLS and verifies the hostname in the URL. Omit the variable to use the default roots.

Run `peer-connectivity relay URL` to start both endpoints with IP transports disabled and one configured relay. The probe checks the selected connection path after both replies. For a reproducible isolated test, build the Iroh 1.5.0 relay server with its `server` feature, then run the following in a Linux network namespace with permission to create network namespaces. Supply absolute paths to the two binaries.

```sh
unshare --net sh -ec 'ip link set lo up && exec python3 "$@"' sh \
  experiments/peer-connectivity/tests/isolated_relay.py "$RELAY_BINARY" "$PROBE_BINARY"
```

The fixture checks the relay's byte counters, stops the server and repeats the exchange from cold endpoints. The offline run must time out with zero replies.

To exercise task recovery during the same isolated run, build the
`relayed_grants` example and append `--receipt-probe "$RECEIPT_BINARY"` to the
fixture command. For each of two task outcomes (exit codes 0 and 17), a fresh
requester process looks up the lost receipt. The fixture compares the task
record to the worker database, checks for one start and records relay traffic
for each run before stopping the relay.

## Public relay measurements

Probe revision `c79a541` ran against a temporary self-hosted relay. Both peers
used the same relay URL. The relay accepted two pre-enrolled test identities
and used its development HTTP transport. Each run comprised one connection,
one initial capability query and ten sequential queries on the same connection.
The dialer checked the selected path after every measured query. Both peers
exited successfully in each run.

| Peer placement | Connect (ms) | Initial query (ms) | Warm median (ms) | Warm samples in order (µs) |
| --- | ---: | ---: | ---: | --- |
| Two local processes, relay on a public Ubuntu server | 6097.854 | 36.116 | 26.159 | 32400, 22899, 26205, 23412, 28561, 23752, 26113, 26848, 25506, 27329 |
| Local WSL dialer, Ubuntu peer colocated with the relay | 113.589 | 37.781 | 15.919 | 15951, 14724, 17288, 15887, 15035, 15623, 16246, 14960, 18005, 16548 |

Connection timing begins after endpoint readiness. Each row contains a single
connection sample. Comparing these rows cannot isolate the cause of the
difference in setup time.

In a separate exchange, Ubuntu dialed the WSL peer. WSL originated query 1
for `fixture.report`, then Ubuntu originated query 2 for `fixture.test` on the
same connection. Both replies matched the expected identity, query and
capability. The dialer reported a selected relay path and both processes
exited with status zero.

## Public HTTPS relay exchange

Two WSL endpoints on the same client host connected through an Iroh 1.5.0
relay on a separate public Ubuntu host. Both endpoints disabled IP transports
and trusted the ephemeral private CA for the relay's IP-address certificate.
The relay ran in TLS mode on TCP port 8765. Query 1 returned
`fixture.report`, query 2 returned `fixture.test`, and the selected route
was `relay`. The probe exited successfully. This exercise covers the public
relay path with a private trust anchor. Certificate renewal, deployment
persistence, and handover between physical access networks require separate tests.

## Direct single-use grant contention

Build with `cargo build --locked --example relayed_grants`. Run
`relayed_grants direct-contention BIND_IPV4:PORT` on the requester and
`relayed_grants direct-contention LISTENER_IPV4:PORT EMPTY_WORKSPACE` on the
worker. Exchange the printed endpoint identities over a trusted channel and
enter each peer's identity on the other process's standard input.

The worker dials the requester and issues a local single-use grant. The
requester submits two concurrent requests and retries the accepted one.
The worker checks its start ledger and the requester checks the replayed
receipt and the selected direct path. CI exercises both processes on loopback.

## Public UDP direct exchange

A WSL peer dialed a public Ubuntu listener bound with `listen --bind 0.0.0.0:8765`.
Both endpoints used direct mode, which disables relays. They exchanged ephemeral
endpoint IDs over a separate channel before opening one QUIC connection.

| Query | Initiator | Verified response |
| --- | --- | --- |
| 1 | Ubuntu listener | `fixture.report` |
| 2 | WSL dialer | `fixture.test` |

Both processes exited with status zero. This run covers one dialing direction
and application requests in both directions on the established connection.
Reverse dialing over public UDP, cellular handover and production relay TLS
remain open validation cases.

Three subsequent benchmark runs used the same WSL-to-Ubuntu topology with fresh
endpoints per run. Each dialer verified the response and selected direct path
after each of ten sequential warm queries. All six processes exited successfully.
Connection timing starts after endpoint readiness.

| Run | Connect (ms) | First query (ms) | Warm median (ms) | Warm samples in order (µs) |
| --- | ---: | ---: | ---: | --- |
| 1 | 27.764 | 26.435 | 13.894 | 16384, 14735, 13595, 14127, 13660, 15515, 13391, 13076, 16225, 13584 |
| 2 | 22.963 | 23.820 | 12.825 | 14949, 18192, 12111, 12857, 13446, 12419, 11185, 11596, 12887, 12793 |
| 3 | 23.776 | 23.476 | 13.062 | 17591, 18121, 13757, 13110, 12379, 13674, 12392, 12678, 13014, 12383 |

The earlier relay measurements were collected separately. A controlled estimate
of relay overhead would require interleaving both routes under the same conditions.

An x86_64 Android emulator also dialed the public Ubuntu listener directly.
Ubuntu originated query 1 and received `fixture.report`. Android originated
query 2 and received `fixture.test` on the same connection. A separate Android
benchmark connection took 37.023 ms to establish and 47.297 ms for the first
query. Its ten warm queries took 19290, 15550, 15657, 20133, 18424, 16108,
30076, 18814, 15485 and 19807 µs in order (median 18.619 ms).
Both peers exited successfully in each run. The Android executable ran under
the ADB shell identity on the emulator's host-backed network. DSH plugin
execution and physical cellular handover require separate device evidence.

### Receipt recovery after the submitting process exits

From the repository root, build the fixture and supply the URL of a running
development relay reachable by both peers:

```sh
cargo build --locked --example relayed_grants
python3 experiments/peer-connectivity/tests/restarted_requester.py \
  target/debug/examples/relayed_grants "$RELAY_URL"
```

The controller supplies one disposable identity to two requester processes over
standard input. The worker accepts the submission and drops the connection before
returning the receipt. After the first process exits, the second looks up the
original request ID. The controller compares the task ID with the worker's SQLite
record and checks the worker's confirmation that the receipts match and the child
started once.

| Requester processes | Route exercised at `a83fc42` | Result |
| --- | --- | --- |
| Linux | Local self-hosted relay | Original receipt recovered, one worker start |
| Android x86_64 shell | ADB reverse to a host-local relay | Original receipt recovered, one worker start |
| Android x86_64 shell | Remote self-hosted relay restricted to the two peer identities | Original receipt recovered, one worker start |

In the remote-relay run, the emulator and Linux worker shared a physical host.
Both used relay-only endpoints. The second Android process retained the requester
identity and returned the task ID from the worker's sole start record with exit
code zero. Recovery inside the running DSH plugin and physical Wi-Fi to cellular
handover require separate qualification.

## MuMu x86_64 requester across a private relay and a fault ladder

The requester runs inside a MuMu emulator (`SM-G9900`, API 35, `x86_64`) whose only
interface is `wlan0=10.0.2.15/24` behind QEMU user-mode networking. The worker runs in
WSL. Both peers use the same self-hosted relay with a private certificate authority,
so the requester trusts only `ROVEWIRE_RELAY_CA_DER` and every public root is rejected.

### Recorded topology

| Hop | Endpoint | Notes |
| --- | --- | --- |
| Emulator requester | `https://127.0.0.1:19101` | guest loopback, the port the fixture publishes |
| ADB reverse | `adb -s SERIAL reverse tcp:19101 tcp:HOST` | the fixtures remove only their own `tcp:191xx` tunnel |
| Host forwarding | Windows loopback to the WSL interface | a WSL listener on `0.0.0.0` is reachable from the host loopback |
| Fault gateway | `0.0.0.0:19102` to `127.0.0.1:19101` | byte-level TCP/TLS proxy, inserted for the ladder only |
| Private relay | `0.0.0.0:19101`, `cert_mode="Manual"` | manual certificate, address discovery disabled |
| WSL worker | relay-only endpoint | dials the relay directly, outside the gateway |

The guest routes only `10.0.2.0/24`, yet it reached the WSL interface address over UDP
in the direct runs below, so QEMU user-mode networking hands traffic that leaves its
own subnet to the host stack. No inbound guest mapping (`emu redir`) was required, and
the emulator console rejected the redirection commands that were attempted.

### Receipt recovery under the fault ladder

The P1 fault gateway is read-only input: point `ROVEWIRE_FAULT_GATEWAY` at the script
and the fixture starts and stops it. Each profile runs with a fixed seed, a fresh
worker workspace and a fresh requester identity.

```sh
export ROVEWIRE_FAULT_GATEWAY=/path/to/fault-gateway/fault_gateway.py
cargo build --locked --target x86_64-linux-android --example relayed_grants
llvm-strip --strip-all target/x86_64-linux-android/debug/examples/relayed_grants
python3 experiments/peer-connectivity/tests/mumu_receipt_ladder.py \
  --worker target/debug/examples/relayed_grants \
  --android target/x86_64-linux-android/debug/examples/relayed_grants \
  --relay /path/to/iroh-relay \
  --profiles L0-Baseline L1-Throttle L2-Flaky L3-Chaos
```

The device leg is `adb -s 127.0.0.1:16672 reverse tcp:19101 tcp:19102`; the worker leg
is a direct `https://127.0.0.1:19101` connection. Each cycle negotiates `project.test`,
submits, loses the receipt because the worker withholds the reply and closes the
connection, and then looks the receipt up again by request ID in a second requester
process. Measured with seed `20251129`:

| Profile | Result | Cycles | Submit (ms) | Recovery (ms) | Starts | Gateway bytes up/down | FIN | RST | Blackholes | Outages | Relay bytes recv/sent |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| L0-Baseline | pass | 1 | 5746.3 | 3593.1 | 1 | 26062 / 28864 | 0 | 0 | 0 | 0 | 38563 / 38563 |
| L1-Throttle | pass | 1 | 5344.2 | 2390.5 | 1 | 26426 / 29218 | 0 | 0 | 0 | 0 | 38717 / 38717 |
| L2-Flaky | pass | 1 | 6930.8 | 3480.1 | 1 | 32970 / 49477 | 5 | 6 | 0 | 0 | 40056 / 39280 |
| L3-Chaos | pass | 2 | 25355.4 | 24475.4 | 1 | 105623 / 108745 | 0 | 17 | 4 | 391 | 136216 / 91310 |

Recovery is the second requester process only: `lookup-peer` in milliseconds of wall
clock including the ADB round trip and any lookup the fixture had to repeat, with the
probe's own successful `lookup_us` ranging from 0.79 s at L3 to 1.72 s at L0. The relay
counters moved by the same order as the gateway bytes, so the requester leg really
crossed the gateway and the private relay, and the L2 and L3 rows injected faults on
that leg.

At L3 the first cycle lost the worker itself: `serve-peer` exited with status one while
the relay socket was reset during admission, and the controller re-ran the whole cycle
in a fresh workspace. The recovered cycle kept exactly one worker start, so the retry
never duplicated execution. A repeat L3 run completed in a single cycle (submit 4.3 s,
recovery 41.5 s, 2 blackholes, 13 resets, 70 outages), so that first-cycle loss is
intermittent rather than systematic. Bounded transport retry covers connection
acquisition only; a withheld receipt still needs the explicit second lookup, which is
what the fixture measures.

### Live event cursor streaming

```sh
python3 experiments/peer-connectivity/tests/mumu_event_stream.py \
  --worker target/debug/examples/relayed_grants \
  --android target/x86_64-linux-android/debug/examples/relayed_grants \
  --relay /path/to/iroh-relay --profiles L0-Baseline L2-Flaky
```

The worker holds the child until a release file appears. The requester submits on one
connection, reads `accepted` and `started` on a second one, drops that connection
mid-stream, reconnects and resumes from the last cursor. It writes a device marker so
the controller releases the child only after the cursor is committed, then accepts the
replayed exit as the next cursor.

| Profile | Result | Initial events | Cursor on drop | Replayed | Duplicates and gaps | Connections | Starts | Reconnect (ms) | Exit replay (ms) |
| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |
| L0-Baseline | pass | 2 | 2 | 1 (`exited`) | 0 / 0, `accepted,started,exited` | 3 | 1 | 1151.8 | 2170.2 |
| L2-Flaky | pass | 2 | 2 | 1 (`exited`) | 0 / 0, `accepted,started,exited` | 3 | 1 | 1154.5 | 2171.5 |

The L2 row injected five clean closes and six resets on the same leg and still replayed
a single incremental event.

### Worker re-admission across relay resets

The L3 row of the receipt ladder recorded one lost worker: `serve-peer` exited with
status one when a relay reset landed while it was admitting the requester, so the
controller re-ran the whole cycle in a fresh workspace. The worker now parses the
request frame before it touches the task store and re-admits the requester inside the
same bounded transport budget the requester uses. A reset that happens before a frame
is complete therefore costs one connection instead of the worker process, and a retry
can never dispatch twice: the request ID alone decides whether a task starts.

### Continuous outage across the gateway

```sh
python3 experiments/peer-connectivity/tests/mumu_long_outage.py \
  --worker target/debug/examples/relayed_grants \
  --android target/x86_64-linux-android/debug/examples/relayed_grants \
  --relay /path/to/iroh-relay --profiles L0-Baseline L2-Flaky --outage-seconds 18
```

The fixture stops the P1 gateway process for the whole window and starts a new instance
afterwards, so the ADB-reversed port accepts nothing while the worker keeps its direct
relay connection. Each dial attempt is bounded at four seconds, so the requester's retry
loop owns the backoff instead of one blocking dial. Two cases run per profile:

* receipt recovery: the submission withholds its reply, the gateway is stopped, and the
  lookup requester starts inside the outage. It backs off until the relay is reachable
  and returns the original receipt;
* cursor streaming: the requester commits a cursor, the exit is written to history, and
  the requester is held offline until the gateway is already down. It resumes from the
  committed cursor once the relay returns.

Two runs per row, given as run 1 / run 2:

| Case | Profile | Gateway down (s) | Retries | Receipt or resume (s) | After the gateway returned (s) | Starts | Replay |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| Receipt | L0-Baseline | 18.105 / 18.007 | 3 / 3 | 21.04 / 20.48 | 2.93 / 2.48 | 1 | — |
| Receipt | L2-Flaky | 18.003 / 17.942 | 3 / 3 | 28.57 / 20.47 | 10.57 / 2.53 | 1 | — |
| Stream | L0-Baseline | 18.136 / 17.949 | 3 / 3 | 16.28 / 15.56 | — | 1 | 1 event, cursor 2 to 3, 0 duplicates, 0 gaps |
| Stream | L2-Flaky | 17.895 / 18.002 | 3 / 3 | 15.97 / 15.80 | — | 1 | 1 event, cursor 2 to 3, 0 duplicates, 0 gaps |

Both cases kept exactly one worker start and one task row per request; the stream rows
kept `accepted, started, exited` in cursor order across six worker connections. The
measured window is the interval during which the reversed port accepts nothing, so it
includes the new gateway's listener start. Gateway telemetry confirms the requester leg
crossed it: the L2 stream run injected five clean closes and six resets before the stop,
and one close and three resets after it.

### Concurrent requests from one emulator

```sh
python3 experiments/peer-connectivity/tests/mumu_concurrent.py \
  --worker target/debug/examples/relayed_grants \
  --android target/x86_64-linux-android/debug/examples/relayed_grants \
  --relay /path/to/iroh-relay --count 6 --profiles L0-Baseline L2-Flaky
```

Each requester is a separate emulator process with its own identity and single-use
grant. It races two submissions of the same request ID over two connections, then looks
the receipt up on a third, so every distinct request also carries a competing duplicate
retry. The worker serves all connections concurrently and reports how many frames it
served.

| Profile | Requests | Tasks | Starts | Consumed grants | Served frames | Connections | Submission retries | Elapsed (s) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| L0-Baseline | 6 | 6 | 6 | 6 | 18 | 24 | 6 | 14.02 |
| L2-Flaky | 6 | 6 | 6 | 6 | 17 | 20 | 2 | 15.59 |

All six receipts in each run were distinct, each matched the task row for its own
request, and all three receipts per request (first submission, racing duplicate, lookup)
carried the same task. The L2 gateway injected 24 clean closes and 24 resets across 63
connections without changing the outcome. A second run repeated it: 23 and 21
connections, 18 served frames on both profiles, and six tasks, six starts and six
consumed grants per profile.

The retries exist because the R0 fixture's SQLite adapter reports `database is locked`
when twelve adapter processes run at once. That is a limitation of the single-writer
fixture store, not of the transport or task semantics: the retried submission returned
the prior receipt, consumed no extra grant and started no extra task.

### Direct path versus private relay

Both directions use the same relay and the same probe. Warm queries are ten sequential
queries on one established connection; the direct path disables relays entirely.

| Path | Connect (ms) | First query (ms) | Warm median (ms) |
| --- | ---: | ---: | ---: |
| WSL loopback, direct UDP | 120.7, 123.3, 196.1 | 20.7, 28.2, 24.6 | 2.09 |
| WSL loopback, private TLS relay | 81.8, 92.8, 111.3 | 14.1, 19.8, 28.3 | 3.82 |
| Emulator to WSL, direct UDP | 112.9 | 56.3 | 7.74 |
| Emulator to WSL, private TLS relay | 79.9, 90.4, 91.6 | 29.1, 42.7, 73.4 | 30.61 |

The relay costs about 1.7 ms per warm query on loopback and about 23 ms on the emulator
path, where every query crosses the ADB reverse tunnel twice. Connection setup does not
grow with the relay in these samples. Receipt recovery is only available over the relay:
the paired fixture binds relay-only endpoints, so the direct column has no equivalent
recovery row. A full local recovery cycle over the same private relay took 4.75 s,
4.81 s and 5.80 s, while the emulator lookup leg took 0.70-1.72 s once the worker was
already running.

```sh
python3 experiments/peer-connectivity/tests/mumu_topology.py \
  --benchmark target/debug/peer-connectivity \
  --worker target/debug/examples/relayed_grants \
  --android target/x86_64-linux-android/debug/peer-connectivity \
  --relay /path/to/iroh-relay
```

The fixtures default to ADB serial `127.0.0.1:16672` and device directory
`/data/local/tmp/rovewire-r0-p2`; override with `ROVEWIRE_ADB_SERIAL` and
`ROVEWIRE_DEVICE_DIR`. They remove their own reverse tunnels and that directory on
exit, and never clear the shared ADB forwarding table.

### Paired task receipt timing

Run `relayed_grants benchmark-tasks ROUTE EMPTY_DIRECTORY` on the worker and
`relayed_grants benchmark-tasks ROUTE` on the requester. Exchange the printed
endpoint IDs on standard input. For direct UDP use the worker's reachable IPv4
address and port. To force relay transport use the self-hosted relay URL.

Each of the eleven samples measures submission through successful receipt on
one established connection, after provisioning a separate workspace and grant.
Report the first sample separately from the ten subsequent samples. Elapsed
time includes authority retries, whose count appears on each sample. Three
unsuccessful retries leave the request pending and end the run without a
successful timing sample. These measurements include worker execution time.

### Rotate a requester key over direct UDP

Start `relayed_grants rotation-worker BIND_IP:PORT EMPTY_WORKSPACE` and supply
its printed worker ID to `relayed_grants rotation-requester PUBLIC_IP:PORT WORKER_ID REQUEST_ID`
on the other host. Use a fresh 32-character lowercase hexadecimal request ID.
Copy the two public IDs after `peers=` into the worker's standard input over
the trusted provisioning channel. The fixture provisions one project-test grant.

In a two-host run with relay transport disabled, the original requester read its
task record before rotation. Its existing connection then received a denial for
the same record. The replacement authenticated on a new connection and read the
original receipt and task record. The worker recorded one workload start.
