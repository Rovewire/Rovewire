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

## Evidence required for acceptance

On separate residential and cellular networks, record selected paths before and after switching interfaces during an accepted task. Recover the receipt by Request ID and count worker starts. Exercise forced private relay with official discovery and relay endpoints blocked. Retain failed direct attempts and record which topology produced each result. Review those observations before accepting the transport choice.
