# R1-A Gateway wire and flow control

> Superseded for session integration on 2026-12-18. Use [the R3 handshake and file service](host-session-r3.md) and [local launch instructions](../../scripts/local-agents/README.md). Earlier negotiation, session methods, feature switches and acceptance examples below have no runtime support.

<details><summary>Historical design record</summary>

The Gateway is a symmetric Iroh 1.5.0 endpoint. Either side of an established
link can initiate Native API calls. Node Core owns the Session Log, task
admission, attempt outcomes and receipts.

## Identity and negotiation

- ALPN is `rovewire/gateway/1`. Iroh authenticates the endpoint public key.
  Both endpoints require the remote ID in their configured allowlist. When
  serving Core, the Gateway uses the authenticated ID's canonical string as
  the requester and checks it against Core's member list. Request bodies carry
  no requester field. Core applies workspace, profile and Session checks.
- The dialer opens the first bidirectional stream and writes a Hello using
  the existing Protocol negotiation fields. The acceptor replies with the
  accepted names in offer order. The supported names are `native_api` and
  `session_pull`. The default SDK offer requires both.
- Unknown required names and unsupported revisions return
  `unsupported_capability` and close the link without enabling RPC. Unknown
  optional names are omitted. Every RPC requires `native_api`, and event
  pulls and acknowledgements additionally require `session_pull`.
- Capabilities describe the wire contract. A Gateway-only node can make remote
  calls without a local Core. A node with a Core and no executor serves
  non-execution routes. Unavailable local services return
  `gateway_unavailable`.

Example Hello and acceptance:

```json
{"revision":"1","required":["native_api","session_pull"],"optional":[]}
{"status":"ok","body":["native_api","session_pull"]}
```

## Framing and Native API

Each stream direction contains a 4-byte unsigned big-endian JSON byte length,
one UTF-8 JSON object and FIN. The size excludes the length itself. The
Gateway authorizes and dispatches only after receiving the whole request and
FIN. Extra bytes are rejected. After negotiation, either endpoint can open a
fresh bidirectional stream for an RPC. The stream associates the response with
the request. A domain `request_id` is the Core idempotency or lookup key.
Replaying a create request requires the original `profile_json` string.

Every success is `{"status":"ok","body":{"method":"…","data":…}}`.
`ack_cursor` success contains only `method` inside `body`. An error is
`{"status":"error","body":{"code":"stale_cursor","message":"cursor is invalid"}}`.
Clients branch on the code. Transport failures can be reported locally with
the same typed error, including when a remote frame cannot arrive.

| Method | Request fields besides `method` | Success data |
| --- | --- | --- |
| `create_session` | `request_id`, `workspace_id`, `profile_json` (JSON text) | Core Session record |
| `submit_turn` | `request_id`, `session_id`, `prompt` | Core turn outcome |
| `events_after` | `session_id`, `saved_cursor`, `max_entries` | `entries`, `latest_cursor` |
| `ack_cursor` | `session_id`, `cursor` | Acknowledgement |
| `get_session_snapshot` | `session_id`, `after_cursor`, `max_entries` | `session`, `tasks`, `log`, `next_cursor`, `snapshot_cursor`, `has_more` |
| `get_detail` | `session_id`, `detail_ref` | Core-verified content string |
| `lookup` | `request_id` | `kind` of `session_created`, `task` or `not_found`, with `record` when present |

```json
{"method":"events_after","session_id":"<session-id>","saved_cursor":42,"max_entries":256}
{"status":"ok","body":{"method":"events_after","data":{"entries":[],"latest_cursor":42}}}
```

## Pull windows and bounds

- The server clamps the requested entry count to 1–256. A subscription is
  scoped to a Session on one negotiated link. A nonempty pull reserves one
  slot until a valid `ack_cursor` reaches the batch's last cursor or the link
  closes. A new pull on that subscription returns `backpressure` while it
  holds a slot. Acknowledgements covering a batch still being written also
  return `backpressure`. Empty pulls reserve no slot. The Gateway returns
  `stale_cursor` for cursors ahead of Core's watermark or outside the
  signed cursor range of the baseline SQLite store.
- A client acknowledges after durably applying the batch. Core records the
  acknowledgement as advisory bookkeeping. After reconnecting, the client
  pulls from its durable cursor. Acknowledgements never prune, admit, cancel
  or re-execute a Task. Live tail uses repeated bounded pulls.
- Limits are 16 simultaneous links per endpoint, eight incoming and eight
  outgoing RPCs per link, and 16 nonempty outstanding subscriptions per
  link. The Core worker accepts up to eight queued operations in addition
  to its running operation. Full admission returns `backpressure` where an
  RPC or local result can be sent.
- Frame limits are 16 KiB for Hello and negotiation replies, 64 KiB for RPC
  requests, and 8 MiB for RPC replies. Serialized frames are capped during
  encoding. There are no per-subscription event buffers. A stream handler
  owns at most one encoded reply and writes it directly to QUIC, which
  has an initial stream receive window of 128 KiB, a connection receive
  window of 512 KiB and a send window of 512 KiB. Application payloads that
  exceed the frame cap return `payload_too_large`. For a multi-entry pull,
  retry with a smaller `max_entries`.
- Typical errors are `disconnected`, `timeout`, `authentication`,
  `revoked`, `grant_denied`, `stale_cursor`, `unsupported_capability`,
  `gateway_unavailable` and `backpressure`. Invalid messages, missing
  records, idempotency conflicts, execution failures and sized-out payloads
  have their own codes. The normative code list and the Core-to-wire mapping
  live in [the Native API freeze](r1-a-native-api-freeze.md).
- A snapshot reply is one bounded page: the server clamps `max_entries` to
  1-256, returns exactly the cursors `(after_cursor, next_cursor]`, and sets
  `has_more` only while entries past `next_cursor` exist. Clients resume with
  `after_cursor = next_cursor` until `has_more` is false. The Gateway
  re-validates the page against the shared contract and refuses to emit an
  inconsistent one.

## Execution and shutdown

Use the crate's default feature for a local Core via `Gateway::bind_with_core`.
Use `Gateway::bind` for an endpoint that makes remote calls. For a
library or headless executable that does not link Core, build with
`cargo build -p rovewire-gateway --no-default-features`.

Library users own a `Gateway` and can hand out cloneable `GatewayHandle`
attachments. Call `accept` to serve an incoming connection and obtain its
reverse-call peer. `GatewayHandle::detach` drops one attachment.
`Peer::detach` closes one link and leaves the endpoint available.
`Gateway::dispose` stops admission, closes the endpoint and waits for
admitted Core work within the shutdown deadline.

The headless binary takes a JSON configuration path and handles incoming
links. Configuration requires `allowed_peers` (public endpoint IDs). It can
also set `secret_key` to select an explicit identity, `bind_addr`, or `relay`
(defaults to false). A build with `node-core` also accepts `database` and `workspaces`
(objects with `id`, `root`, and `peers`). An optional `pi_host` object manages
a local Pi adapter and its per-workspace grants; it adds no wire capability and
does not change negotiation. See
[Pi host configuration](dsh2pi-pi-host-config.md). It announces its endpoint
address as one JSON line and exits on Ctrl-C. `OwnedGatewayProcess::spawn` starts the same binary in owned mode,
where readiness is a length-prefixed address object. Disposing the owned
process closes its stdin, waits for exit and uses a bounded kill fallback.
Peer detach works the same way with a separately running shared process.
The CLI stores a generated identity in `gateway-endpoint.json` under the Gateway
data directory when `secret_key` is omitted.

Request FIN lets the response direction drain. A truncated request is never
dispatched. Connection closure fails pending calls with `disconnected`,
while a deadline expires with `timeout`. If a call fails after admission,
Core retains ownership of the attempt. Reconnect and use the original
request ID with `lookup` to recover its state.

## Core integration

The Gateway targets the hardened Node Core API: every Session-scoped call
passes the current `Authority` alongside the requester, so revocation and
workspace grants are re-evaluated per call instead of once at admission.

Core commits admission and hands off execution to a separate bounded runner.
The runner sends events through an Attempt-scoped `DeliveryIngress` and Core
assigns and commits cursors. The Adapter uses `<attempt_id>/<sequence>`, so
replay of a committed event returns the original cursor. Read operations can
proceed while the first submission waits for its terminal reply. Shutdown
stops client admission and keeps ingress available while admitted work drains
within the shutdown deadline. See [Host Adapter lifecycle](r1-a-host-adapter.md).

Snapshots are paged. `get_session_snapshot` forwards
`Core::get_snapshot_page` bounded at 256 entries per page and carries
`next_cursor`, `snapshot_cursor` and `has_more` on the wire, so a log larger
than one page is a normal sequence of pages rather than a failure. The paging,
watermark and resume rules are frozen in
[the Native API freeze](r1-a-native-api-freeze.md).

The independent Attempt lifecycle is internal to the executor and Core. The
Native API keeps the existing seven client operations.

Core storage is one SQLite engine compiled from the bundled amalgamation on
every target (`rusqlite` with the `bundled` feature). No OS-provided engine,
`winsqlite3.dll` loader, FFI shim or per-OS compatibility layer is linked, so a
Core-backed build behaves the same on Linux and Windows. The Gateway-only build
simply omits the `node-core` feature.

</details>
