# 003. Execution authority and dispatch

Status — proposed. Single-use consumption and membership checks have fixture evidence. Grant expiry, offline freshness and revocation ordering still require qualification.

## Authority

A capability provider controls access to its workspace. A paired transport identity establishes who is asking. Before starting work, the executor resolves that identity to a current member and checks the grant for the requested capability. Relays and coordinators can deliver a request or cancellation but cannot confer execution rights.

Checking only at enrollment would allow a long-lived connection to outlive membership. Checking only when a request joins a queue would allow a queued operation to start after authorization changes. Use a final dispatch decision, and record the accepted request and single-use grant consumption together. Keep the terminal receipt available to an authorized retry even after that grant has been consumed.

## Evidence and limits

The [local worker fixture](../../experiments/authorization/test_single_use.py) serializes acceptance by authenticated member and Request ID. Two competing requests consume one grant and produce one child start. A matching retry recovers the receipt. The [relay fixture](../../experiments/peer-connectivity/examples/relayed_grants.rs) exercises membership removal and rotation on established connections. Membership alone yields zero starts. These experiments use a fixed workspace and capability.

## Qualification before acceptance

Exercise an independently expiring membership lease and task grant. Delay a queued request until each boundary in turn. The worker must record zero starts once either deadline has passed. Deliver a newer revocation before and after an older grant update, restart the worker and verify the older revision cannot restore eligibility.

For an online-only grant, disconnect the authority before dispatch and measure the start count until fresh confirmation arrives. For an offline lease, bound the interval between confirmation and start and exercise a clock rollback. Reconcile after reconnect before releasing queued requests. Specify how local revocation is serialized with starting work, and test both orders. Cancellation of an already-running task requires separate confirmation from the executor.
