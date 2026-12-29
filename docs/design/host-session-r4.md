# Host Session v1 revision 4

## Negotiation

R4 is a capability of the authenticated Gateway link. The transport stays at Hello revision `"1"`. The default offer is

```json
{"revision":"1","required":["host_session_v1_r3"],"optional":["host_session_v1_r4"]}
```

| Dialer | Acceptor | Selected capabilities | Exchange revision |
| --- | --- | --- | --- |
| R3 | R3 or R4 | `host_session_v1_r3` | 3 |
| R4 | R3 | `host_session_v1_r3` | 3 |
| R4 | R4 | `host_session_v1_r3`, `host_session_v1_r4` | 4 |

Check the selected list on every new link. A Rust client can use `Peer::session_revision()` when constructing the exchange. `HelloOffer::with_r3()` explicitly requests the legacy profile. Both directions of a link use the selected revision. A missing R3 capability or unsupported Hello revision fails negotiation. A mismatched operation revision fails before admission. Never retry a write to probe a different revision.

## Peer envelope

Each `host_exchange` request carries numeric `revision: 4` on an R4 link. The response retains the usual transport wrapper. Its `body.data` carries the same revision, operation and request ID on success and on operation errors. Only the following successful results also carry `projection` alongside `result`.

| Operation | Source | Response variants |
| --- | --- | --- |
| `history.page` | `gateway` | History page or history reset |
| `sync.pull` | `gateway` | Delta or history reset |
| `live.baseline` | `connector` | Active or idle baseline |
| `live.pull` | `connector` | Frames or a request for a new baseline |

The projection has exactly four fields. Its `version` is the integer 1. Both identifiers must equal the requested, authorized `target` values. Empty or missing identifiers are invalid. Only the Gateway supplies this envelope. An example request and idle response are shown below.

```json
{
  "method": "host_exchange",
  "revision": 4,
  "request_id": "00000000-0000-4000-8000-000000000001",
  "op": "sync.pull",
  "target": {"binding_id":"b","session_id":"s"},
  "body": {"view_id":"v","after":"7"}
}
```

```json
{
  "status": "ok",
  "body": {
    "method": "host_exchange",
    "data": {
      "revision": 4,
      "request_id": "00000000-0000-4000-8000-000000000001",
      "op": "sync.pull",
      "projection": {"version":1,"binding_id":"b","session_id":"s","source":"gateway"},
      "result": {"view_id":"v","events":[],"latest_cursor":"7","has_more":false}
    }
  }
}
```

All other operations, including `sync.snapshot`, and all errors omit `projection`. For example, an operation error for this request has the following `body.data`.

```json
{
  "revision": 4,
  "request_id": "00000000-0000-4000-8000-000000000001",
  "op": "sync.pull",
  "error": {
    "code": "stale_binding",
    "stage": "authorization",
    "message": "stale_binding",
    "effect": "none",
    "retryable": false
  }
}
```

A malformed exchange with an unambiguous method, operation and request ID can still receive a correlated validation error. Framing failures, ambiguous JSON, failed handshakes and streams without a usable correlation header remain transport failures.

## Validation and recovery

1. Apply the [R4 envelope delta](../schemas/host-session-r4.schema.json) to the request and to `body.data`. Check the matching identifiers, source and operation against the original request.
2. For structural validation only, set the exchange revision to 3 and remove the validated response projection. Apply the [R3 request schema](../schemas/host-session-r3-request.schema.json) and [R3 response schema](../schemas/host-session-r3-response.schema.json) to the request and complete response respectively. Reject extra members, duplicate keys and invalid operation payloads. The delta alone cannot validate operation-specific records or bind one packet to another.
3. Validate the read against the cursor and binding before publishing any content. Verify the peer, workspace, grant and current binding again after asynchronous reads. A read binding or loss of write permission withholds tool arguments, output, text and detail references. Discard content from a revoked grant or an obsolete view.

### History and synchronization

The first history read supplies no range. A continuation repeats the original `view_id` and `through` cut, with an exclusive `before` equal to the previous `next`. Rows are ascending, consecutive and end at `before - 1` or the initial cut. When older rows exist, `next` equals the first returned cursor. Every record belongs to the requested session and the returned view.

A delta starts at `after + 1` and ends at `latest_cursor`. Empty deltas retain `after`. A successful reset carries only `resync_required: true`, the reason, a fresh view ID, the source head and `restart: "history.page"`. A known retired view can receive a reset without records. An unrelated view is rejected. A head can be opaque, including `"unknown"`. Discard old pages, pending reads and live state on reset, then load fresh history, state and baseline.

### Live data

Read a baseline on the current link before pulling. An active baseline identifies the epoch, turn and attempt, with `after` covering all frames already reflected in its blocks. Within an epoch the turn and attempt stay fixed and the covered index cannot decrease. An idle baseline has a null epoch, `after: "0"`, no turn or attempt and no blocks. The Gateway retains cursor metadata for up to 64 active bindings per link. Reconnects, eviction, permission changes and view changes can invalidate a cut. On `stale_cursor` reacquire the baseline.

Use the issued epoch and `after`. Each frame matches the epoch, turn and attempt. Its `index` follows the previous covered index, and `through_index` may include coalesced updates. The final covered index equals `next`. An empty poll keeps the same cursor and reports no further frames. A gap carries only `rebaseline_required: true` and a reason of `epoch_changed`, `ring_overflow` or `turn_ended`. Discard the live preview and obtain a new baseline. Live frames do not carry durable event identities. The Gateway checks the binding and view outside the connector payload.

## Persistence and compatibility

The Gateway normalizes requests to [R3](host-session-r3.md) before routing, hashing, reserving or recovering writes. The private connector Hello and RPC, manifests, package format, journal and stored receipts retain their existing versions. A previously saved receipt is returned in the negotiated peer envelope. Keep the original request ID and client message ID across reconnects. If confirmation is lost, use `request.lookup` under the original peer identity. An unknown outcome does not authorize another submission.
