# Peer connectivity probe

Build the probe with `cargo build --locked -p peer-connectivity`. Run it without arguments to exchange two capability queries over a direct connection between ephemeral endpoints in one process. The endpoint that accepted the connection sends the first query. Each response must carry the expected request identifier and capability.

## Connect two processes

1. Start `peer-connectivity listen` on a host reachable over IPv4. Note the printed endpoint ID and UDP port.
2. On the other host, start `peer-connectivity connect IP:PORT` using the listener's reachable IP address and printed port. It prints its own endpoint ID.
3. Exchange the public IDs over a trusted channel. Enter the other process's ID on standard input at each terminal. Each invocation generates a new identity.
4. Check both exit codes and replies. To exercise rejection, repeat with a different expected ID at the listener. Neither process should receive a capability reply.

## Force a private relay

Run `peer-connectivity relay URL` to start both endpoints with IP transports disabled and one configured relay. The probe checks the selected connection path after both replies. For a reproducible isolated test, build the Iroh 1.5.0 relay server with its `server` feature, then run the following in a Linux network namespace with permission to create network namespaces. Supply absolute paths to the two binaries.

```sh
unshare --net sh -ec 'ip link set lo up && exec python3 "$@"' sh \
  experiments/peer-connectivity/tests/isolated_relay.py "$RELAY_BINARY" "$PROBE_BINARY"
```

The fixture checks the relay's byte counters, stops the server and repeats the exchange from cold endpoints. The offline run must time out with zero replies.
