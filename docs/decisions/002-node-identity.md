# 002. Node identity across transport key rotation

Status — proposed. Transport key rotation and receiver snapshot recovery have executable evidence. Loss or suspected compromise of the owner signing key requires fresh pairing and grants.

## Identity and authority

Within one trust domain, an owner signs the association between a stable Node ID and the public key authenticated by the transport. A rotation names the node, its previous key, the replacement key and the next revision. The worker resolves the authenticated key for each request, including receipt lookups on existing connections. Task grants remain under the capability provider's control.

Using the transport public key as the permanent requester identifier would change receipt ownership on rotation. Keeping old transport keys as permanent aliases would let a retired credential retrieve receipts. A signed revision chain preserves the requester identifier while allowing the worker to reject the retired key.

## Pair a receiver with its owner

Use Node.js with `node:sqlite` support. From the repository root, the owner
displays the fingerprint of the Ed25519 **public** key:

```sh
node experiments/identity-rotation/pair-owner.mjs fingerprint owner-public.pem
```

The receiver obtains the public PEM and confirms the entire fingerprint with
the owner over an independently trusted channel. Substitute the confirmed
value for `TRUSTED_THUMBPRINT`, then run:

```sh
node experiments/identity-rotation/pair-owner.mjs pair owner-public.pem TRUSTED_THUMBPRINT membership.sqlite
```

A mismatched fingerprint exits before creating a database. A match creates a
store or reopens one bound to that owner. Pairing with another owner's valid
fingerprint cannot replace the owner of an existing store. Node enrollment
and workspace capability grants are separate steps.

At runtime revision `e69c1c1`, ten Windows trials raced two CLI processes with
different owners against a fresh database. Every trial produced one owner row,
one successful pairing and one rejection. The winner reopened the database,
the other owner was refused again, and SQLite's integrity check passed.
On an API 35 emulator the CLI ran under the DSH app UID. Separate processes
displayed the reference fingerprint, rejected a mismatch before file creation,
created the store and reopened it. First contact between independent operators
on separate physical devices remains open.

## Removal and restoration

A signed removal applies to the node across transport revisions. Importing a snapshot creates a fresh recovery challenge before publishing the receiver database. Membership-dependent operations wait until an owner signature binds that challenge to the complete binding and removal projection. The owner must have an independently current view. Restoring both sides from the same stale backup would invalidate that assumption.

The [storage tests](../../experiments/identity-rotation/storage.test.mjs) cover reopening, late enrollment after removal and stale checkpoints. The [relay experiment](../../experiments/peer-connectivity/examples/relayed_grants.rs) checks that the retired connection loses access, the successor can recover the original receipt, and a retained member regains access after reconciliation while a removed member stays denied.

## Pair a replacement owner

After owner-key loss or suspected compromise, the receiving operator retires the old pairing locally. Create a new identity, confirm its fingerprint independently
and pair it with a fresh receiver database. Enroll each intended node under the new
owner before switching that receiver. Receivers still using the original database
continue to apply its memberships. Preserve that store for auditing. Execution
grants require fresh authorization for each scope. Preserve original identities on historical receipts. The [authority tests](../../experiments/authorization/test_authority_channel.py) check grant isolation across receiver restarts for distinct peer identities.

The [replacement pairing test](../../experiments/identity-rotation/re-pair.test.mjs)
exercises both stores with the same node and transport key. It verifies rejection
of the old enrollment signature in the new domain and reopens the original store
after enrollment under the replacement owner.

## Remaining decisions

Exercise enrollment on a second physical device and qualify the complete replacement workflow with independently operated peers. Verify membership expiry independently of task-grant expiry while disconnected. Measure when a remote worker learns of removal and what it permits before reconciliation. The current fixture applies administrative changes locally and assumes trusted out-of-band distribution of the owner public key.
