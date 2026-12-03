# DSH Session capability

Iroh's authenticated endpoint identity establishes the device principal. Enable
`dsh_session_v1` on the accepting Gateway by configuring its local DSH adapter.
The capability uses the existing `rovewire/gateway/1` ALPN and `native_api`
envelope. A `dsh_session` request contains a `request` object with one `op`.

| Operation | Fields | Reply data |
| --- | --- | --- |
| `catalog` | None | Existing DSH sessions and registered workspaces, with the peer's `can_create` flag on each workspace |
| `create` | `workspace_id`, `request_id` | Authoritative DSH `session_id` |
| `read` | `session_id`, optional inclusive `after` cursor | Ordered DSH `events`, `cursor`, `more`, and `running` |
| `submit` | `session_id`, `request_id`, `prompt` | DSH prompt admission result |

The Gateway checks the paired device allowlist at negotiation and dispatch.
`create` also checks the workspace's creation grant for that device. The DSH
adapter resolves the registered workspace itself and admits submissions through
the original DSH Session Controller. Ordinary existing Sessions can be listed,
read, observed, and continued by a paired device. Workspace registration and
execution-policy changes are outside this capability.

The CLI config accepts a `dsh_host` object containing a loopback `address`, a
`token_file` containing 64 hexadecimal characters, and `creation_grants` keyed
by DSH workspace ID with arrays of device endpoint IDs. Keep the token file
private to the local DSH and Gateway processes. The local bridge carries the
token and the authenticated peer identity in a bounded length-prefixed frame.
The adapter uses the peer identity to scope caller request IDs before sending
them to DSH. On a changed device allowlist, restart the P2 CLI so existing
connections close and new negotiations reflect that allowlist.
