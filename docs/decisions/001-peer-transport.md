# 001. Transport for authenticated peer exchanges

Status — proposed, pending network handover evidence.

## Decision under evaluation

Use Iroh endpoints for QUIC streams. Either authenticated endpoint can open a stream and originate a request. Keep request identifiers, capability authorization and receipts independent of the selected route. A relay forwards traffic. Execution authority stays with the capability provider.

## Alternatives

Direct-only operation removes the relay dependency for reachable peers but leaves pairs without a usable direct path disconnected. A relay-only configuration provides a reproducible isolation test and a fallback for restrictive networks, at the cost of routing every byte through the relay. Keep both routes available for evaluation. Select a transport for the product after observing path changes during a live task.

## Observations

The [connectivity experiment](../../experiments/peer-connectivity/README.md) records bidirectional exchanges, endpoint placement and public relay measurements. Dialing from the emulator toward the WSL interface timed out in the documented topology. In a loopback-only namespace, cold peers configured solely with the private relay received no replies after it stopped.

The [bulk transfer experiment](../../experiments/peer-connectivity/examples/control_under_load.rs) verifies payload bytes while a separate stream carries a status query. It checks the selected relay path and the sender's cancellation code. In one public-relay run with both endpoints on one workstation, 32 MiB took 21.153 seconds, the status exchange took 26.946 ms and cancellation confirmation took 692.848 ms. These observations include relay and endpoint queues.

A direct-only WAN run paired a WSL dialer on Wi-Fi with a public Ubuntu listener bound to the designated UDP port. Both endpoints timed out at the 30-second exchange deadline, yielding zero latency samples. An independent datagram check on the same port then sent a single nonce from WSL. The bound Ubuntu socket received no matching datagram within seven seconds, and the dialer received no echo within four seconds. This topology did not establish UDP reachability. The observations do not identify where packets were lost.

Windows on the same Wi-Fi network received a TCP echo from the same server and port. The UDP listener passed a server-local loopback control. In a subsequent nine-second inbound capture on the server network interface, the TCP exchange produced four matching packets. The three UDP probes produced zero matching packets. Both capture filters reported zero kernel drops. This places the observed loss before delivery to the server socket. The cloud ingress policy and the client network remain possible causes.

After the server operator opened UDP ingress, the WSL dialer and Ubuntu listener
exchanged requests in both directions on one direct QUIC connection. Three
fresh benchmark connections took 22.963–27.764 ms to establish. All 30 warm
queries returned the expected response on the selected direct path. An Android
x86_64 emulator on the same workstation independently completed the bidirectional
exchange and ten warm queries against Ubuntu. These results qualify this public
listener topology. The earlier packet captures describe the preceding network
configuration. Neither run switched interfaces during a task.

### Private HTTPS relay with isolated peers

The [split-network experiment](../../experiments/peer-connectivity/tests/split_network_relay.py)
accepts `--https` to run a TLS relay with a private CA. The peers occupy separate
subnets with routes to the relay and no route to each other or the Internet.
Each peer originated one query and verified the reply from the other identity.
The dialer reported the relay path. The relay counted 14,949 bytes sent and
16,193 bytes received. The HTTP control also returned both replies.

### Receipt recovery through a public HTTPS relay

At `4ef1367`, the requester and worker ran on one WSL host and used a
temporary HTTPS relay on a separate public Ubuntu server. Both peers disabled
direct transport and verified the relay certificate against the private CA.
The worker withheld the submission reply. A fresh requester process used
the original credential and Request ID to retrieve the task record.

| Test fixture | Recovered exit code | Worker starts |
| --- | ---: | ---: |
| Passing | 0 | 1 |
| Deliberately failing | 17 | 1 |

In both runs the JavaScript adapter decoded the Rust requester's response.
Its task ID, attempt ID, submission digest and exit code matched the worker's
persisted row. The public listener closed after the experiment. Both peers
used the same fixed uplink throughout.

### Interruption before the first capability offer

At `a03609e`, two paired processes communicated through a private relay in
a loopback-only Linux network namespace. The requester connected and closed
the connection before sending its first offer. On a new connection, the
same worker rejected an unsupported capability. It then accepted the
supported task on a third connection and disconnected before delivering
the submission reply.

A subsequent lookup returned exit code 0. The worker compared that receipt
with its original result and counted one child start. Both processes exited
successfully. This run exercised negotiation recovery on a fixed route.

### Receipt recovery through a private WAN relay

At `6baeb58`, a Linux worker on a workstation and a requester on the remote
relay host used separate peer identities. After the submission reply was
lost, lookup by Request ID returned exit code 0 and replay delivered one
event. The worker matched the recovered receipt to the original and recorded
one child start. Reconnection through receipt recovery took 465,462 µs in
this sample. The relay's receive and send counters each increased by 73,193
bytes. Both peers kept their original network interfaces throughout.

## Evidence required for acceptance

On separate residential and cellular networks, record selected paths before and after switching interfaces during an accepted task. Recover the receipt by Request ID and count worker starts. Exercise forced private relay with official discovery and relay endpoints blocked. Retain failed direct attempts and record which topology produced each result. Review those observations before accepting the transport choice.
