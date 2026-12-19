# DSH Session capability

> Superseded for session integration on 2026-12-18. Use [the R3 handshake and file service](host-session-r3.md) and [local launch instructions](../../scripts/local-agents/README.md). Earlier negotiation, session methods, feature switches and acceptance examples below have no runtime support.

<details><summary>Historical design record</summary>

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

The direct-LAN `dsh_stdio_peer` example supplies the owned stdio process for
the DSH requester. Build it with `cargo build -p rovewire-gateway
--no-default-features --example dsh_stdio_peer`. For Android, also set the
NDK linker and the `x86_64-linux-android` target. Generate the device key on the
device using `keygen` and pair its public identity at the Gateway. Configure
the requester to launch `connect` with its key file, the PC Gateway's public
identity, and its reachable IPv4 UDP address.

</details>
