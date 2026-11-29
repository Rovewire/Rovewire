# 003. Execution authority and dispatch

Status — proposed. Single-use consumption, membership resolution and the independent member-lease versus task-grant expiry matrix have fixture evidence. Offline lease expiry and revision ordering hold across a restart in a bounded fixture. Clock rollback between decisions, pruning and reason precedence remain open.

## Authority

A capability provider controls access to its workspace. A paired transport identity establishes who is asking. Before starting work, the executor resolves that identity to a current member and checks the grant for the requested capability. Relays and coordinators can deliver a request or cancellation but cannot confer execution rights.

Checking only at enrollment would allow a long-lived connection to outlive membership. Checking only when a request joins a queue would allow a queued operation to start after authorization changes. Use a final dispatch decision, and record the accepted request and single-use grant consumption together. Keep the terminal receipt available to an authorized retry even after that grant has been consumed.

## Decision order

Two independent deadlines gate one dispatch, and either rejects the request on its own. The fixture fixes the following order so a refusal reason is reproducible: resolve the member, require a fresh authority check when the grant is online-only, validate the member lease, then validate the task grant. Only the last check spends the grant. A refusal therefore never consumes authority, and the requester can retry once the missing condition holds.

Deadlines are half-open: a record is live while `issued_at <= now < expires_at`. At the expiry tick the request is refused; one tick earlier it is admitted.

## Evidence and limits

The [worker fixture](../../experiments/authorization/test_single_use.py) serializes acceptance by authenticated member and Request ID. Two competing requests consume one grant and produce one child start. A matching retry recovers the receipt. The [relay fixture](../../experiments/peer-connectivity/examples/relayed_grants.rs) exercises membership removal and rotation on established connections. Membership alone yields zero starts. These experiments use a fixed workspace and capability.

The [authority fixture](../../experiments/authorization/authority_store.py) adds a durable member lease, an online-only confirmation mode, an offline cached lease and a revision-ordered revocation record. Revision order, not delivery order, decides which authority record is current, and the stored revision is durable so a reordered older update stays refused after a restart.

## Qualification results

- [Independent expiry](../../experiments/authorization/test_authority_leases.py): a live lease does not rescue an expired grant and a live grant does not rescue an expired lease. Each deadline is rejected at its own boundary tick, and the member lease survives the expiry of one grant for the same member.
- Observed expiry is durable. Once a decision evaluates a record at or after its deadline, the refusal persists through a clock step backwards and through a worker restart, because the observation is stored with the record.
- [Online-only disconnect](../../experiments/authorization/test_authority_channel.py): while the authority check is unreachable, every admission of an online-only member is refused as disconnected, no grant is spent and no process starts. The same request is admitted once fresh confirmation exists.
- Offline cached lease: work is admitted until the cached deadline and refused at it, even though the authority remains unreachable. A reconnect reconciles the authoritative record before further work; a revoked member outranks a locally expired lease.
- Revocation ordering: a revocation at a newer revision stays in force when an older grant update arrives late, including after the worker restarts. A newer grant update likewise stays in force when an older revocation arrives late. Only a strictly newer revision changes the decision, so a re-issued lease or grant is a deliberate authority action rather than an artifact of delivery order.

## Remaining gaps

- Clock rollback between decisions is undetected. Expiry is observed only when a decision runs, so a grant that lapsed while the worker performed no admission can still be spent after the clock steps backwards. A persisted boot-time clock floor would bound this; the fixture records the current behaviour.
- Natural expiry and operator revocation are rendered in the same record by the earlier worker fixture, which stores an expired grant in its revoked set. A consumer cannot then tell a revocation from an expiry, and the grant identifier is effectively blacklisted. The authority fixture keeps the two facts apart; the older fixture should follow.
- Reason precedence is a fixture decision, not a protocol rule. Lease before grant and disconnect before lease must be specified, or two implementations will report different refusals for one request.
- Member and grant revisions are independent counters. Ordering between a membership revocation and a grant revocation is undefined, and nothing in the fixture relates them.
- Cancellation of an already-running task still requires separate confirmation from the executor.
