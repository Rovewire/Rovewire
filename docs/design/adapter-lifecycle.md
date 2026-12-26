# adapter_lifecycle_v1 — local Gateway ↔ adapter lifecycle

The local lifecycle contract is independent of R3 session negotiation. The Gateway requires `host_session_v1_r3` for remote sessions.

These notifications apply to adapters in the local lifecycle registry.
The desktop owner manages selected installations through private pipes.
For disabled selections, disconnected hosts and generation changes, see
[managed host recovery](../managed-host-control.md#disable-and-recovery).

## Purpose

A local adapter (the Pi adapter today, any future adapter) needs to know when
the Gateway it was talking to stopped normally and when a new Gateway instance
is ready. The contract is informational only:

- `gateway_stopped` tells an adapter that the Gateway is shutting down in an
  orderly way. The Gateway sends it before closing adapter-facing connections.
- `gateway_recovered` tells an adapter that a Gateway instance finished
  starting and is ready. The adapter must run its own handshake again.

A lifecycle notification is **not** an authentication result. Delivery of
`gateway_recovered` does not mean the adapter has authenticated with the new
Gateway, does not grant a capability, and never causes a prompt or an attempt to
be replayed. Only the adapter's normal token-authenticated exchange establishes
its link state; until that succeeds it reports `offline` / `handshaking`.

## Frame

One lifecycle message is one local frame using the existing local framing:
a 4-byte big-endian length, then UTF-8 JSON, with the same 64-hex token and
peer label as the local RPC. The frame is bounded at 64 KiB.

```json
{
  "token": "<64 hex>",
  "peer": "<endpoint-id>",
  "lifecycle": {
    "version": "adapter_lifecycle_v1",
    "event": "gateway_stopped | gateway_recovered",
    "gateway_instance": "<stable Gateway instance label>",
    "gateway_endpoint": "<opaque endpoint text, optional>",
    "sent_at_unix_ms": 1700000000000
  }
}
```

The adapter acknowledges with:

```json
{
  "ok": true,
  "version": "adapter_lifecycle_v1",
  "event": "gateway_stopped | gateway_recovered",
  "rehandshake": true
}
```

`rehandshake: true` means "I will clear my cached Gateway link and run my own
handshake". It is a promise, not evidence: it is not proof that the handshake
succeeded.

## Behaviour

### Gateway normal shutdown

1. Stop accepting new remote links.
2. For every registered adapter that is enabled and authorized, send
   `gateway_stopped` with a bounded wait (500 ms per adapter).
3. Close Gateways and exit.

An abrupt exit (crash, kill) sends nothing. Adapters must treat a closed
connection as the signal; they must not assume `gateway_stopped` always
arrives.

### Gateway start / restart

After the Gateway is ready it reads the persistent adapter registry from the
data directory and sends `gateway_recovered` to every record that is still
running, enabled, and authorized. The registry stores, per adapter:

- adapter kind and instance ID,
- loopback address,
- token file path (never the token bytes),
- enabled state,
- authorized peer list,
- last online timestamp.

This is what lets a new Gateway contact an adapter whose previous connection
was lost. The adapter re-handshakes on its own. The Gateway does not mark the
adapter authenticated, does not retry a prompt, and does not resend an attempt
because of recovery.

### Adapter disabled

`pi_host.enabled: false` means `pi: disabled`. The adapter is never contacted,
never probed, and never enabled by status refresh or Gateway restart. A
previously enabled record is persisted as disabled so a restart does not
resurrect it.

## Versioning and compatibility

- The contract name is `adapter_lifecycle_v1`; the message carries `version`
  explicitly.
- An old adapter that does not implement the contract answers with an ordinary
  local-RPC error frame or closes the connection. The Gateway records this as
  "unsupported" and continues; it never fails a start or a shutdown because an
  adapter does not understand the message.
- A new adapter talking to an old Gateway never receives these frames and keeps
  its existing lazy-reconnect behaviour.
- Unknown future events in `adapter_lifecycle_v1` are ignored, not fatal.
- Lifecycle events stay local and grant no remote session permissions.

## Non-goals

- Remote adapter management or configuration.
- Enabling/disabling an adapter remotely.
- Re-authentication by notification.
- Prompt or attempt replay.
