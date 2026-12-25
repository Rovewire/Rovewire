# Desktop session service

The service maps local requests to [Host Session R3](../../../../docs/design/host-session-r3.md).
Use the service origin and the `X-Rovewire-Session` header from `GET /status`
for POST requests. Keep this value private. The session key in
`/api/sessions/{key}/` is the binding ID returned by create or bind.

## Session snapshot

`GET /api/sessions/{key}/snapshot` refreshes the bound state. Use
`capabilities.operations`, `controls` and `occupancy` to determine what
the user can do. The following fields have independent meanings.

| Field | Meaning |
| --- | --- |
| `mode` | Binding access, either `read` or `continue` |
| `executionMode` | Optional native `State.mode` with `mode_id`, `revision` and `source` |
| `permissions` | Native permission view with `current`, `live` and preset `items` |
| `submitModes` | Available ways to submit a message |

An omitted `executionMode` leaves the mode unknown. An older manifest can
still provide permission controls. A read-only binding can expose history
and a pending summary without exposing control directories or question details.

## Listing and selecting

POST `{}` to `/api/sessions/{key}/modes` to call `mode.list`. Use
`result.items` and `result.current`. While `result.has_more` is true, send
`result.next` as `page`. Preserve native IDs, labels, descriptions and
`selectable` flags. Only offer selection when the bound session also
enables `mode.select` and supplies a mode revision.

For example, if the agent offers `plan` and the user confirms it in an
idle, writable session, POST the following shape to the same endpoint.
Use a fresh request ID for each new choice.

```json
{
  "action": "select",
  "id": "plan",
  "scope": "session",
  "confirm": true,
  "requestId": "31b37be5-c218-4814-acb9-4a1af52f380e"
}
```

The service sends `mode_id` with the current profile epoch and mode revision.
For permission presets, POST `{}` to `/api/sessions/{key}/permissions`.
The service collects all `permission.list` pages at one revision into
`result.value`. Keep every preset, including those marked unselectable.
Use the same selection shape with the native preset ID. The service sends
`permission.select` with `selection.preset_id` and the permission revision.

Use each selector's own advertised scopes. Snapshot `scopeEffect` describes
the first `model.select` scope only. Read the refreshed snapshot after a
change. On `stale_revision`, refresh before asking for a new choice.

## Approvals and connection loss

On user action, POST to `/api/sessions/{key}/pending` to claim when required
and read native questions. Preserve the prompt and all offered decisions.
POST the user's answer fields with `interactionId`, `revision` and
`requestId` to `/api/sessions/{key}/respond`. The service adds any claim
ID. Only the agent decides whether to execute a tool.

If a write loses its reply, use `/api/sessions/{key}/lookup` with the
original `requestId` while the binding remains authorized. Never resend
the write or answer a question automatically. When an installation is
disabled, replaced or disconnected, stop using its controls. Follow
[managed host recovery](../../../../docs/managed-host-control.md#disable-and-recovery)
and obtain a new binding after registration changes.
