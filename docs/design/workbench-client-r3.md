# Workbench client contract

The application service projects [host session revision 3](host-session-r3.md) into client snapshots. A client renders this projection. Every operation remains subject to service-side authorization. Window management and service lifecycle are separate from the data channel.

## Connection

A connection owns one event stream. A new `hello` with revision 3 and a nonempty client id invalidates any previous transport session. Read status for this client and check `method: host_exchange`, `revision: 3`, `capability: host_session_v1_r3` and the service instance. A ready window does not imply a ready gateway. A missing handshake or incompatible revision prevents writes. Web clients use a same-origin event stream, the assigned client header and the server-issued session header on writes. The transport owns these headers. Credentials never form part of a UI snapshot or user-visible diagnostic.

| Operation | Scope and result | Client rule |
| --- | --- | --- |
| Status, catalog | Instance, gateway state, agent installations, directory grants, paged workspace and session lists | Check host, host reference, workspace and device grant together. Invalidate selections when a grant disappears. |
| Create, bind, snapshot | Host, workspace, native handle, binding key, session id, mode, view id and profile epoch | Prefer reading an existing binding. Never bind again to recover a running task. A read grant cannot resume as writable. |
| Subscriptions | One visible binding per connected client | Serialize transitions. Ignore late events from earlier connections. A change is an invalidation, not a message to append. |
| History | Ordered rows, cut, next cursor, hasMore | Keep cursor values as decimal strings. Discard pages from other views or profiles. Refresh a gap from a snapshot. |
| Submit, command, queue, cancel, answer | Unique request id and current session target, plus attempt, interaction or queue revision when required | Respect explicit disabled operations over feature names. Keep an unresolved request distinct from an editable draft. Never automatically repeat it. |
| Lookup | Original binding and request id, matching receipt and current snapshot | An admitted receipt means accepted. A completed and applied receipt confirms execution. A refresh failure is not a rejected write. |
| Model, reasoning, permission, execution mode | Selectable server directory, exact scope, current revision and explicit confirmation | Re-read the active selection. A pending setting is shown separately until reflected by the host. |
| Workspace, changes, resources | Subscribed session and authorized directory, resource identifier and digest | A path in generated text grants no access. Limit chunk size, total bytes and concurrent reads. Verify offsets and final digest. Cancel stale work. |

## Error and recovery rules

- `grant_denied`, revoked shares and `stale_binding` invalidate cached access. Re-read the directory. Require explicit selection if identity changed.
- `stale_cursor` and a changed view, profile or service instance require a fresh snapshot. Older generations cannot replace a newer state. A snapshot can include multiple rows with the same cursor.
- `stale_revision`, `session_busy`, `external_locked` and a read-only mode prevent writing through the affected action. Refresh current capabilities and preserve unsent text.
- A timeout, disconnection after dispatch or `outcome_unknown` requires lookup under the original identity. Explicit rejection without side effects keeps the draft editable. Unknown outcomes remain visible until resolved.
- Loss of focus or a hidden window never resolves a user decision. On resume, reconcile status, authorized catalog, subscription and snapshot in that order.

The anonymous [replay data](../../packages/ui/test/fixtures/r3.json) contains no viable endpoint or credentials. Run `node --test apps/desktop/shared/service/client-contract.test.mjs` from the repository root. The test uses the real session dispatcher and projection with a controlled gateway substitute. It checks the client boundary independently of any renderer.
