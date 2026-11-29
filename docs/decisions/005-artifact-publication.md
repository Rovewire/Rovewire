# 005. Artifact verification, resumption and publication

Status — proposed. A small task report has been resumed and verified against a terminal manifest over an authenticated relay connection. The 4 MiB fixture also has authenticated public-relay evidence. Production receiver limits remain open.

## Publication contract

The executor should attach a logical output name, byte length and digest to the authenticated task receipt. The receiver selects a private staging location using the digest and resumes at its own contiguous byte count. A sender-provided filename conveys display metadata only. Publishing a verified artifact makes it available under its content digest.

Publishing directly at the final path would expose partial bytes. Accepting ranges out of order requires a durable record of verified extents. The first single-writer receiver uses a contiguous prefix and rejects overlapping, gapped and oversized writes. It rereads the full file to check length and SHA-256 before replacing the destination. A digest mismatch discards the partial file and permits a clean download.

## Observed behavior

The [receiver fixture](../../experiments/artifacts/test_resume.py) reopens a 262,144-byte transfer at byte 70,001, checks the final bytes and rejects a corrupt suffix. This covers reopening a private directory on the same filesystem. The [relay load probe](../../experiments/peer-connectivity/examples/control_under_load.rs) verifies 32 MiB in transit and measures an independent status exchange and stream cancellation. These two experiments exercise separate paths.

A Windows receiver and a remote Linux sender ran the [range fixture](../../experiments/artifacts/test_connection_resume.py) over TCP forwarded through SSH. For both a valid and a corrupted 4 MiB output, the sender observed offsets 0 and 70,001 on separate connections. The reopened receiver requested the remaining 4,124,303 bytes. The valid output matched the original bytes and SHA-256 digest. Changing the final byte prevented publication and removed the partial file. This run exercised SSH transport authentication and a receiver-supplied manifest.

The [authenticated report experiment](../../experiments/peer-connectivity/examples/relayed_grants.rs) at `9649781` ran two endpoints on one Linux host through an allowlisted public relay on another host. The worker persisted the successful task's report name, length and SHA-256 with its exit status. The requester saved 39 bytes, disconnected, reconnected under the same node identity and requested the remaining 39 bytes. It verified all 78 bytes against the manifest before publication. A separate read of the published file confirmed its digest matched its content-addressed filename. The task started once. That revision capped reports at 64 KiB.

With `ROVEWIRE_LARGE_REPORT=1`, the worker produced a 4,194,304-byte JSON report. The same public-relay topology delivered ranges of at most 65,536 bytes. The requester synchronized its partial file, closed its connection at byte 70,001, reopened the file on reconnection and requested the remaining 4,124,303 bytes. It streamed the file through SHA-256 before publication. An independent read verified the published file's length and digest. The report task started once. The byte counts describe artifact payload, excluding encoding and transport overhead.

At `6baeb58`, the worker and requester ran on separate hosts. The requester
shared a host with the private relay. With `ROVEWIRE_LARGE_REPORT=1`, the
requester reopened the transfer at byte 70,001 and published 4,194,304 bytes.
Independent reads of the worker's report and the published file produced the
same SHA-256, `fe061f4e8119fb8fcbce1d89cb844cbf788e190e76c60579e5767b6a362c6052`.
The worker recorded one task start. Each relay byte counter increased by
8,662,439 bytes across the exchange, including protocol traffic. This
cross-host run covered a valid report over a fixed uplink.

## Evidence required for acceptance

Transfer a receipt-identified output between separate peers. Interrupt the connection after a persisted prefix, reconnect and record the requested offset and total bytes resent. Compare the published output digest with the executor receipt. Repeat with an altered suffix and a conflicting manifest. Check that failed publication leaves existing verified content accessible. Establish storage and transfer limits, concurrent writer behavior, cleanup policy and power-loss durability before qualifying a production receiver.
