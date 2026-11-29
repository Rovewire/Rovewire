# Peer connectivity probe

Build the probe with `cargo build --locked -p peer-connectivity`. Run it without arguments to exchange two capability queries over a direct connection between ephemeral endpoints in one process. The endpoint that accepted the connection sends the first query. Each response must carry the expected request identifier and capability.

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
