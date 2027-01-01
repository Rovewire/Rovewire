# Desktop session service

The service maps local requests to [Host Session R3](../../../../docs/design/host-session-r3.md).
Use the service origin and the `X-Rovewire-Session` header from `GET /status`
for POST requests. Keep this value private. The session key in
`/api/sessions/{key}/` is the binding ID returned by create or bind.

## Desktop pairing and access

Use [the pairing steps](../../../../README.md#connect-two-desktop-workbenches)
to join a personal device network. A computer can run its own agent,
control several other computers and serve authorized views of its local
workspaces at the same time. Each installation joins one active network
at a time. Switching networks closes the previous network's links.

The local browser uses `POST /api/pairing` through the existing service
origin, session header and event-stream client ID. Only the initiating
client can inspect its invitation. Leaving the pairing screen closes the
invitation. The browser never receives the device private key.

- Discovery uses IPv4 multicast at `239.255.82.87:41871` with TTL 1.
  While displaying an invitation the host answers a browse request with
  its public identity, name, platform, port and invitation identifier.
  Discovery provides candidates. Check the ID displayed on both computers.
- The Gateway opens a separate Iroh QUIC endpoint on a dynamic UDP port.
  It uses a dedicated protocol identifier and Ed25519 device identity.
  Relays, address lookup services and port mapping are disabled. The service
  restricts peers to on-link private or link-local addresses.
- The endpoints exchange HMAC-SHA256 proofs over the authenticated link.
  Each proof covers both device IDs, the invitation, a fresh request and the
  proving role. Five incorrect proofs block that invitation. A new code
  invalidates the previous code and pending approval. Successful pairing
  consumes the invitation. Existing connections use the saved peer identity
  and association independently of code rotation.
- The host starts with no shared directories. It checks the current local
  workspace grants and directory identity for each operation. Shared
  sessions use the same agent permissions and execution environment as
  local sessions. A workspace grant does not sandbox the agent. Keep
  privileged tools and approval settings appropriate for the paired user.
  Raw Gateway control, adapter management and local service administration
  stay on the owning computer.
- The active network carries membership updates and signed presence
  statements over authenticated links. Small networks attempt direct
  connections. Above four members automatic dialing targets two ring
  neighbours. A signed directory summary carries up to 50 authorized
  titles, agent and workspace identifiers, activity and running state.
  A relay can reuse unchanged rows from the previous summary. The receiver
  reconstructs the full payload and verifies the original signature before
  displaying it. When the baseline is missing the receiver requests a
  complete signed summary from that neighbour. Opening a row establishes a
  direct link and rechecks the current network, device, grant and session
  against the owner's catalog. Conversation text travels on the direct link.
  Removing a member invalidates its membership in this network. Other
  devices apply the change when they receive it.
- Each connection has an independent retry schedule. Following a failure or link loss
  the five retry delays are 1, 2, 4, 8 and 16 seconds. A verified incoming
  connection cancels the retry sequence, including during backoff. Exhaustion
  stops outgoing attempts only. A manual disconnect pauses the connection
  across restarts until the user resumes it locally.
- A subscription can reuse rows from its last snapshot, including rows
  that moved after a new message arrived. A different view, grant or
  owner epoch resets the baseline. The owner orders remote actions at
  admission and passes queue and steering choices to the agent. After a
  successful answer, an old approval revision cannot be submitted again.
- Merged networks require new owner authorization before any old text can
  be shown. Once the owner confirms the conversation, the client offers
  separate drafts labeled by their original networks. Selecting a draft
  inserts text into the editor without sending it.
- The controller stores per-association display metadata and up to 4 MiB
  of recent text per opened remote conversation. Previously cached text
  can be read offline. A pause in either control direction hides that
  text, and withdrawal of the grant prunes it when received. Cache
  management is scoped to the active network. Low disk space can evict
  older cached text across networks. Revocation cannot erase copies
  already made by the peer. For a write with an uncertain outcome, use
  the receipt lookup on the original binding before considering a retry.

To exercise the paired transport in the Node tests, build `rovewire-gateway`
and set `ROVEWIRE_GATEWAY_BIN` to the absolute executable path. The
service tests use isolated profiles and explicit loopback listeners.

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

## Opening and refreshing

Assign a fresh `requestId` to a create, bind or fork. Keep it until the
initial snapshot is available. If the Gateway confirmed an open but the
first refresh failed, repeat the same open with its original ID and inputs
while the binding is still present. The service checks the stored receipt
under the current grants before refreshing that binding. An unknown
outcome requires checking the session list or receipt before starting
another operation.

The service reserves one of eight Gateway slots for cancellation. Requests
waiting for a slot can receive `backpressure` after five seconds or when
the queue is full. A disconnected client loses its queued requests.
Once dispatched, a request keeps its slot until the Gateway call settles.
Check the receipt before repeating a write after disconnecting.

A confirmed rename or resume refreshes the title on other bindings to
the same native conversation in the same workspace. A catalog read that
started earlier cannot replace the updated title.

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

### Models and reasoning

Use the same POST convention for `models` and `reasoning`. An empty
request to `models` returns one page in `result.models`. Pass the
returned `next` as `page` for subsequent pages. To select a model, replace
`id` in the selection example with `model` containing `provider_id` and
`model_id`. Preserve the entire model name, including any slashes.

An empty request to `reasoning` finds the model selected for the next
turn across the model pages. It returns `result.efforts` and `result.current`.
When a host defers a model change, the snapshot retains the active model and
shows acknowledged choices in `pendingSettings`. The new model's effort list
has `current: null` until it becomes active. A deferred effort appears as
`result.pending`. Changing models clears the previous pending effort. Submit
`effort` instead of `id` to select one of those values for that model.
Re-read these choices after a model change. A model can return reasoning
text without offering an effort selector.

### Other session actions

Use only operations advertised for the current binding. Each write needs
a fresh `requestId`. Include `confirm: true` for rename, archive and compact.

| POST suffix | Native operation | Additional fields |
| --- | --- | --- |
| `release` | `session.release` | None |
| `resume` | `session.resume` | None |
| `rename` | `session.rename` | Nonempty `title` |
| `archive` | `session.archive` | Boolean `archived` |
| `compact` | `context.compact` | Optional `instructions` |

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

## Adapter lifecycle

Send a POST to `/api/connections` with `action` and `id`. For `connect`
or `offline`, use the installation ID returned by discovery. On a first
offline installation outside the bundled catalog, place the signed
`index.json` (x64) or `index-arm64.json` (ARM64) beside the ZIP. The native picker retains the ZIP path.
The service verifies the index with the desktop's release keys before the
launcher verifies and installs the selected package.

After switching desktop architectures, reconnect explicitly to replace an older
signed selection from the other architecture with the matching bundled adapter.
The old signature identifies the previous selection. Only the signed native
bundle can supply the new executable. Recovery never performs this migration,
and a newer selection cannot be downgraded.

For an existing selection use its agent ID with `disable`, `enable`,
`rollback` or `remove-adapter`. Disabling keeps the selection. Removing
it releases that generation, forgets the selection and asks the launcher
to clear the verified selected and rollback packages. The result reports
`cache` as `clean`, `retained` or `unsupported` and can include the count
`removed`. Changed files and packages without trusted receipts stay on disk.
Project grants, session data and the user's agent installation remain intact.
