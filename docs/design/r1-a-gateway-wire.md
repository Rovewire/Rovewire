# R1-A Gateway wire and flow control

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
| `get_session_snapshot` | `session_id` | `session`, `tasks`, `log`, `snapshot_cursor` |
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
  `grant_denied`, `stale_cursor`, `unsupported_capability`,
  `gateway_unavailable` and `backpressure`. Invalid messages, missing
  records, idempotency conflicts, execution failures and sized-out payloads
  have their own codes.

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
also set `secret_key` for a stable identity, `bind_addr`, `relay` (defaults to
false). A build with `node-core` also accepts `database` and `workspaces`
(objects with `id`, `root`, and `peers`). It announces its endpoint address as one JSON line and exits on
Ctrl-C. `OwnedGatewayProcess::spawn` starts the same binary in owned mode,
where readiness is a length-prefixed address object. Disposing the owned
process closes its stdin, waits for exit and uses a bounded kill fallback.
Peer detach works the same way with a separately running shared process.

Request FIN lets the response direction drain. A truncated request is never
dispatched. Connection closure fails pending calls with `disconnected`,
while a deadline expires with `timeout`. If a call fails after admission,
Core retains ownership of the attempt. Reconnect and use the original
request ID with `lookup` to recover its state.

## Baseline Core integration

On the `cb03de1` API, the embedded executor receives a `DeliveryIngress`
only within Core's admitted `submit_turn` call. It forwards classified
events into Core's event sink, inserts lazy details through Core, and
returns the terminal result through the same call. Core allocates cursors,
finalizes the attempt and produces the lookup receipt.

A separate remote executor needs public Core APIs for admission independent
of execution, and for idempotent, authorized delivery against an admitted
Attempt ID. The synchronous callback also occupies the single Core worker
until the executor returns. Incremental read access during a long-running
turn will need Core to separate admission, event append and finalization or
otherwise expose a concurrent read interface. A Core snapshot currently
fails when the retained log exceeds 256 entries. The Gateway forwards Core's
snapshot and watermark and needs a paginated or bounded consistent snapshot
API for larger histories.

The baseline Core SQLite loader links `kernel32` and loads
`winsqlite3.dll`. Core-backed native Linux builds require a portable
SQLite loader in Core. The Gateway-only build does not link that loader.
