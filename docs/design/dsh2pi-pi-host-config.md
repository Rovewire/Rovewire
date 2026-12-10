# dsh2pi Pi host Gateway configuration

Status: implemented local configuration. The Pi host-session contract is
implemented in runtime [#253](https://github.com/Rovewire/Rovewire/pull/253);
the attach-only Gateway configuration described here landed with
[#255](https://github.com/Rovewire/Rovewire/pull/255). This surface adds no
remote Native API operation and is not a GUI or a remote management API.

## Scope

`rovewire-gateway start [--config PATH]` loads one optional top-level `pi_host`
object. `CONFIG.json [--owned]` remains a compatibility entry but is not the
documented path. The Gateway is **attach-only**: it never starts, restarts, or
stops a Pi adapter. It configures the connection to an operator-run local Pi
adapter, its filesystem roots, and the remote grants of each registered
workspace. It is not a second configuration system,
not a GUI, and not a remote management API.

The existing top-level `deny_unknown_fields` behavior is unchanged. A
configuration without `pi_host`, or with `"enabled": false`, behaves exactly as
before. The Gateway does not connect or reconnect while the object is absent or
disabled, and it never starts or stops a user-run Pi process. `"enabled": false`
stays disabled across status refresh and Gateway restarts.

## Configuration shape

```json
{
  "allowed_peers": ["<endpoint-id>"],
  "pi_host": {
    "enabled": true,
    "instance_id": "pi-workstation",
    "mode": "attach",
    "address": "127.0.0.1:39107",
    "token_file": "pi-host/token",
    "data_dir": "pi-host/data",
    "agent_dir": "pi-host/agent",
    "session_dir": "pi-host/sessions",
    "workspaces": {
      "project-a": {
        "root": "workspaces/project-a",
        "title": "Project A",
        "read_peers": ["<endpoint-id>"],
        "continue_peers": ["<endpoint-id>"],
        "create_peers": ["<endpoint-id>"]
      }
    }
  }
}
```

Start the adapter yourself before or after starting the Gateway:

```sh
pi-rovewire serve --address 127.0.0.1:39107 --token-file pi-host/token \
  --instance-id pi-workstation --data-dir pi-host/data \
  --agent-dir pi-host/agent --session-dir pi-host/sessions \
  --workspaces-json '[...]' --pi-cli pi-host/pi-cli.js
```

The minimal configuration is:

```json
{
  "pi_host": {
    "enabled": true,
    "instance_id": "pi-workstation",
    "mode": "attach",
    "address": "127.0.0.1:39107",
    "token_file": "pi-host/token",
    "data_dir": "pi-host/data",
    "agent_dir": "pi-host/agent",
    "session_dir": "pi-host/sessions"
  }
}
```

| Field | Meaning |
| --- | --- |
| `enabled` | Defaults to `false`. Connection and filesystem fields are validated only when true. A disabled host is never probed or connected and stays disabled across status refresh and restart. |
| `instance_id` | Stable opaque host instance/profile ID, `[A-Za-z0-9][A-Za-z0-9._:-]{0,63}`. Changing it creates a new host identity. |
| `mode` | Only `attach` is accepted. `spawn` fails at startup with a migration message; the Gateway never owns a Pi process. |
| `address` | Nonzero loopback TCP address of the local adapter. Non-loopback and `0.0.0.0` are rejected. |
| `token_file` | Path to the adapter credential. The file must contain exactly 64 hexadecimal characters after trimming. The credential value is never part of the JSON. |
| `data_dir`, `agent_dir`, `session_dir` | Pi state roots. They are created when enabled and must be distinct. |
| `workspaces.<id>.root` | An existing local directory registered by the PC owner. It is never created or registered by a remote peer. Roots must resolve to distinct directories. |
| `workspaces.<id>.title` | Human-readable workspace label passed to the adapter. Defaults to the workspace ID; must be non-empty, single-line text of at most 256 bytes. |
| `workspaces.<id>.read_peers` | Catalog, history, detail, and subscription reads. |
| `workspaces.<id>.continue_peers` | Continuation of an existing session. |
| `workspaces.<id>.create_peers` | Creation of a new session in this PC-registered workspace. |

Relative paths in `pi_host` resolve against the directory containing the
Gateway configuration file; absolute paths are used as given. This keeps the
new surface independent of the Gateway process working directory. Existing
`dsh_host.token_file` behavior is unchanged.

## Operator-run adapter argv

The operator runs `pi-rovewire serve` with these arguments:

| Position | Argument | Value |
| --- | --- | --- |
| 1 | `--address` | `pi_host.address` (`host:port`) |
| 2 | `--token-file` | resolved `pi_host.token_file` path (the path, never the token bytes) |
| 3 | `--instance-id` | `pi_host.instance_id` |
| 4 | `--data-dir` | resolved `pi_host.data_dir` path (the adapter's state dir) |
| 5 | `--agent-dir` | resolved `pi_host.agent_dir` path |
| 6 | `--session-dir` | resolved `pi_host.session_dir` path |
| 7 | `--workspaces-json` | compact JSON array of the validated workspaces |

`--workspaces-json` is a compact JSON array with no insignificant whitespace.
Each element is an object whose fields appear in this order: `id`, `title`,
`path`, `read_peers`, `continue_peers`, `create_peers` — the workspace ID, its
title (defaulting to the ID), the resolved absolute root, and the three peer
lists. Elements follow ascending workspace-ID order.

No token value, Gateway `secret_key`, or provider credential is ever placed in
the adapter argv. The adapter reads the token from `--token-file`, never reads a
Gateway config file, and writes diagnostics to stderr so stdout stays empty.

## Validation and secret handling

Startup fails with `invalid_request` when an enabled object has:

- a missing or malformed `instance_id`, workspace ID, workspace title, or workspace root;
- a non-loopback address or port zero;
- a missing, directory, or non-hex `token_file`;
- overlapping `data_dir`, `agent_dir`, or `session_dir`;
- two workspaces whose roots resolve to the same directory;
- `mode` other than `attach`, including the removed `spawn` mode;
- a `spawn` block (the Gateway no longer accepts process configuration);
- unknown or secret-like fields.

An unreachable attach target is not a startup error: the Gateway keeps running
and reports `pi: unavailable`. Credential bytes belong in the token file, never
in `CONFIG.json`. Unknown fields, including `token`, `api_key`, or other
secret-like names, are rejected by the existing `deny_unknown_fields` rule.

## Lifecycle

- **Disabled or absent**: no adapter connection, probe, or reconnect. Other
  Gateway configuration is unaffected. Disabled stays disabled across status
  refresh and Gateway restart.
- **Attach**: the Gateway never waits for the adapter to appear. An unreachable
  adapter is reported as `pi: unavailable` in `status`; the Gateway keeps
  running. Liveness probes are diagnostics only.
- **Shutdown**: no adapter process is touched. The Gateway sends
  `gateway_stopped` (see `docs/design/adapter-lifecycle.md`) with a bounded wait,
  then closes its connections.
- **Restart**: the Gateway sends `gateway_recovered` to adapters recorded in the
  persistent registry; the adapter re-handshakes. Recovery is not
  authentication and never replays a prompt.
- **Activation**: configuration is read once at Gateway start. There is no hot
  reload; edit the file and restart the Gateway.

The supervisor is internal to the Gateway binary. It does not add an
`ApiRequest` variant, Hello capability, Native API field, or Core state. The
Hello negotiation for a configuration with `pi_host` enabled is identical to
the same configuration without it. Actual Pi dispatch remains gated on
coordinator approval of the host-session wire contract.

## Grants and ownership

The three peer lists are independent. `create_peers` does not imply
`continue_peers`, `continue_peers` does not imply `read_peers`, and no list is
unioned into another. A peer that needs both read and continuation must appear
in both lists. Effective access is also bounded by the top-level
`allowed_peers`; a grant for an unpaired endpoint cannot establish a link.

Remote peers cannot mutate this file, enable the host, widen a grant, or
register a workspace. Those are local owner actions applied by editing the
configuration and restarting the Gateway. The configuration bytes are not
written by any Gateway or remote operation.

## Merge order

1. The `dsh2pi` Pi host adapter design and wire change request are reviewed.
2. This local configuration and supervisor surface may merge independently;
   it implements no wire capability.
3. Core/Gateway host-session operations and native binding may be implemented
   only after that review.
4. The DSH requester follows the approved wire implementation.

## Tests

`cargo test -p rovewire-gateway` covers old configurations, disabled and absent
inertness, spawn-mode rejection with the migration message, attach lifecycle,
and the exact `pi-rovewire serve` argv an operator must use. Disabled and attach
paths start nothing; an external adapter survives shutdown. Gateway lifecycle
tests cover single-instance reuse, status without spawning, `pi: unavailable`,
`gateway_stopped`, `gateway_recovered` with a simulated adapter re-handshake and
no prompt replay, and old-adapter compatibility. Further tests cover path
resolution, workspace title/root validation, distinct directories,
independent per-peer grants, unchanged Hello capabilities, and the absence of
any remote path that writes the configuration.
