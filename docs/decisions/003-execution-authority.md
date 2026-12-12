# 003. Execution authority and dispatch

Status — proposed. Single-use consumption, membership resolution, the independent member-lease versus task-grant expiry matrix and the documented refusal order have fixture evidence. Offline lease expiry, revision ordering and a monotonic decision clock hold across a restart in a bounded fixture. The relayed worker fixture distinguishes a stop acknowledgement from a confirmed attempt exit. ADR 004 bounds replay-window retention.

## Authority

A capability provider controls access to its workspace. A paired transport identity establishes who is asking. Before starting work, the executor resolves that identity to a current member and checks the grant for the requested capability. Relays and coordinators can deliver a request or cancellation but cannot confer execution rights.

Checking only at enrollment would allow a long-lived connection to outlive membership. Checking only when a request joins a queue would allow a queued operation to start after authorization changes. Use a final dispatch decision, and record the accepted request and single-use grant consumption together. Keep the terminal receipt available to an authorized retry even after that grant has been consumed.

## Decision order

Two independent deadlines gate one dispatch, and either rejects the request on its own. The fixture fixes the following order so a refusal reason is reproducible: resolve the member, require a fresh authority check when the grant is online-only, validate the member lease, then validate the task grant. Only the last check spends the grant. A refusal therefore never consumes authority, and the requester can retry once the missing condition holds.

Deadlines are half-open: a record is live while `issued_at <= now < expires_at`. At the expiry tick the request is refused; one tick earlier it is admitted.

### Online dispatch window

The fixed `project.test` worker allows at most five seconds from its local
sample before the signed challenge to the last check before writing the start
record. The exchange, queueing, process creation and opening the log all use
that budget. The member lease, task grant and wall-clock cutoff can shorten it.
The local adapter passes an absolute monotonic deadline between Python
processes on the same host. It never accepts a requester-supplied clock.

An expired confirmation before acceptance spends no grant. After acceptance,
expiry before the start write commits a `dispatch_denied` event for the original
attempt. Lookup and replay return that receipt. A delayed open can leave an
empty log. Only a complete start record counts as a workload start.

The check governs permission to issue the first write. Scheduling and the
filesystem can delay the write itself. The cutoff gives no bound on storage
completion or propagation of a remote revocation. Already running attempts
follow their separate stop protocol.

The [dispatch window tests](../../experiments/authorization/test_dispatch_window.py)
exercise both sides of acceptance and the write boundary. The [signed worker
test](../../experiments/authorization/online-worker.test.mjs) exercises the local
handoff with elapsed time advancing independently of the wall clock.

### Refusal precedence

Every refusal carries the first condition that fails, in this order. The order is
a protocol rule rather than a fixture preference, so two implementations report
the same reason for the same request:

1. `member_unknown` — the identity has no member record.
2. `authority_disconnected` — an online-only member cannot be confirmed now.
3. `member_revoked` — the newest membership revision revoked the identity.
4. `lease_expired` — the member lease deadline has passed.
5. `grant_unknown` — the named grant does not belong to this member.
6. `capability_mismatch` — the grant covers a different capability.
7. `grant_revoked` — a newer revision revoked the grant.
8. `grant_consumed` — the grant was already spent.
9. `grant_not_yet_valid` — the grant window has not opened.
10. `grant_expired` — the grant deadline has passed.

Only an admitted request spends the grant, so no refusal writes a consumption or
an admission, and the requester can retry once the missing condition holds.

### Monotonic decision clock

A decision runs at the greater of its wall-clock reading and a persisted floor.
The floor is the greatest value any earlier decision or heartbeat stored, so a
rollback between decisions cannot resurrect a lease or grant whose deadline
passed after the last observation: the clamp reports the expiry instead. Each
clamped decision increments a durable counter, which tells a rollback from
ordinary time passing. Only operations that carry a clock reading advance the
floor, which is why decisions and heartbeats are its two writers, and the floor
is stored with the authority state so a restart cannot lose it.

## Evidence and limits

The [worker fixture](../../experiments/authorization/test_single_use.py) serializes acceptance by authenticated member and Request ID. Two competing requests consume one grant and produce one child start. A matching retry recovers the receipt. The [relay fixture](../../experiments/peer-connectivity/examples/relayed_grants.rs) exercises membership removal and rotation on established connections. Membership alone yields zero starts. These experiments use a fixed workspace and capability.

The [authority fixture](../../experiments/authorization/authority_store.py) adds a durable member lease, an online-only confirmation mode, an offline cached lease and a revision-ordered revocation record. Revision order, not delivery order, decides which authority record is current, and the stored revision is durable so a reordered older update stays refused after a restart.

## Qualification results

- [Independent expiry](../../experiments/authorization/test_authority_leases.py): a live lease does not rescue an expired grant and a live grant does not rescue an expired lease. Each deadline is rejected at its own boundary tick, and the member lease survives the expiry of one grant for the same member.
- Observed expiry is durable. Once a decision evaluates a record at or after its deadline, the refusal persists through a clock step backwards and through a worker restart, because the observation is stored with the record.
- Monotonic decision clock: a lease and a grant that lapsed while no admission ran are still refused after the clock steps backwards. The clamp is stored with the authority state, survives a restart and increments the rollback counter, so a rollback the worker never observed cannot re-admit either window.
- Refusal precedence: a coincident lease and grant expiry reports the lease, a revoked member outranks a locally expired lease, and a disconnected online-only member is refused before either deadline is read.
- [Online-only disconnect](../../experiments/authorization/test_authority_channel.py): while the authority check is unreachable, every admission of an online-only member is refused as disconnected, no grant is spent and no process starts. The same request is admitted once fresh confirmation exists.
- Offline cached lease: work is admitted until the cached deadline and refused at it, even though the authority remains unreachable. A reconnect reconciles the authoritative record before further work; a revoked member outranks a locally expired lease.
- Revocation ordering: a revocation at a newer revision stays in force when an older grant update arrives late, including after the worker restarts. A newer grant update likewise stays in force when an older revocation arrives late. Only a strictly newer revision changes the decision, so a re-issued lease or grant is a deliberate authority action rather than an artifact of delivery order.

The relayed worker records observed expiry against the peer, grant ID and deadline.
Clock rollback cannot reopen that grant window. Explicit revocations remain in a
separate table. Legacy revocation entries retain their original denial behavior
because their provenance cannot be recovered.

## Linux attempt lifetime

Set `ROVEWIRE_PID_NAMESPACE=1` on a Linux fixture worker with util-linux
`unshare` and unprivileged user and PID namespaces available. Each
`project.test` workload becomes the initial process of its own PID namespace.
When it exits, the kernel terminates the remaining processes in that namespace,
including descendants that created a new session. The launcher waits for the
initial process before the worker records its numeric exit status.

A missing launcher records dispatch denial. A launcher exit without a workload
start event leaves the outcome unknown. Both receipts survive request replay.
This mode controls process lifetime. Filesystem access and resource limits
require separate policies.

## Remaining gaps

- Member and grant revisions are independent counters. Ordering between a membership revocation and a grant revocation is undefined, and nothing in the fixture relates them.
- The [relayed worker fixture](../../experiments/peer-connectivity/examples/relayed_grants.rs) polls the executor after requesting a stop. The targeted attempt exits with code 125 while a second attempt continues. This covers the fixture process. Process-tree termination for general workloads still needs qualification.
