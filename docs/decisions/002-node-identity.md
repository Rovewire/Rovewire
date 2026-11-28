# 002. Node identity across transport key rotation

Status — proposed. Transport key rotation and receiver snapshot recovery have executable evidence. Recovery after loss of the owner signing key remains open.

## Identity and authority

Within one trust domain, an owner signs the association between a stable Node ID and the public key authenticated by the transport. A rotation names the node, its previous key, the replacement key and the next revision. The worker resolves the authenticated key for each request, including receipt lookups on existing connections. Task grants remain under the capability provider's control.

Using the transport public key as the permanent requester identifier would change receipt ownership on rotation. Keeping old transport keys as permanent aliases would let a retired credential retrieve receipts. A signed revision chain preserves the requester identifier while allowing the worker to reject the retired key.

## Removal and restoration

A signed removal applies to the node across transport revisions. Importing a snapshot creates a fresh recovery challenge before publishing the receiver database. Membership-dependent operations wait until an owner signature binds that challenge to the complete binding and removal projection. The owner must have an independently current view. Restoring both sides from the same stale backup would invalidate that assumption.

The [storage tests](../../experiments/identity-rotation/storage.test.mjs) cover reopening, late enrollment after removal and stale checkpoints. The [relay experiment](../../experiments/peer-connectivity/examples/relayed_grants.rs) checks that the retired connection loses access, the successor can recover the original receipt, and a retained member regains access after reconciliation while a removed member stays denied.

## Remaining decisions

Exercise enrollment on a second physical device and define who may authorize replacement after loss or compromise of the owner key. Verify membership expiry independently of task-grant expiry while disconnected. Measure when a remote worker learns of removal and what it permits before reconciliation. The current fixture applies administrative changes locally and assumes trusted out-of-band distribution of the owner public key.
