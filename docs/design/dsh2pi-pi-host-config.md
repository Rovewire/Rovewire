# dsh2pi Pi host Gateway configuration

Status: local configuration only. The Pi host-session wire and Core contract is
**not approved and not implemented**; this surface adds no Native API operation
and no advertised capability.

## Scope

`rovewire-gateway CONFIG.json` gains one optional top-level `pi_host` object.
It configures a local Pi adapter process, its filesystem roots, and the remote
grants of each registered workspace. It is not a second configuration system,
not a GUI, and not a remote management API.

The existing top-level `deny_unknown_fields` behavior is unchanged. A
configuration without `pi_host`, or with `"enabled": false`, behaves exactly as
before. The Gateway does not connect, spawn, attach, or reconnect while the
object is absent or disabled, and it never stops a user-run Pi process.

## Configuration shape

```json
{
  "allowed_peers": ["<endpoint-id>"],
  "pi_host": {
    "enabled": true,
    "instance_id": "pi-workstation",
    "mode": "spawn",
    "address": "127.0.0.1:39107",
    "token_file": "pi-host/token",
    "data_dir": "pi-host/data",
    "agent_dir": "pi-host/agent",
    "session_dir": "pi-host/sessions",
    "spawn": {
      "command": "pi-rovewire",
      "args": ["serve", "--pi-cli", "pi-host/pi-cli.js"],
      "cwd": "pi-host",
      "env": {
        "PI_CODING_AGENT_DIR": "pi-host/agent"
      }
    },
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

Attach mode instead of spawn:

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
| `enabled` | Defaults to `false`. Connection, process, and filesystem fields are validated only when true; secret-like spawn values are rejected even when false. |
| `instance_id` | Stable opaque host instance/profile ID, `[A-Za-z0-9][A-Za-z0-9._:-]{0,63}`. Changing it creates a new host identity. |
| `mode` | `attach` for an operator-run adapter, `spawn` for an adapter owned by the Gateway. |
| `address` | Nonzero loopback TCP address of the local adapter. Non-loopback and `0.0.0.0` are rejected. |
| `token_file` | Path to the adapter credential. The file must contain exactly 64 hexadecimal characters after trimming. The credential value is never part of the JSON. |
| `data_dir`, `agent_dir`, `session_dir` | Pi state roots. They are created when enabled and must be distinct. |
| `spawn.command`, `spawn.args`, `spawn.cwd`, `spawn.env` | Process to launch in spawn mode. The operator supplies the `serve` subcommand and optional Pi flags in `spawn.args`; the Gateway appends its own supervisor flags after them (see below). `cwd` defaults to `data_dir`; discovered provider credentials are inherited, not embedded in the file. |
| `workspaces.<id>.root` | An existing local directory registered by the PC owner. It is never created or registered by a remote peer. Roots must resolve to distinct directories. |
| `workspaces.<id>.title` | Human-readable workspace label passed to the adapter. Defaults to the workspace ID; must be non-empty, single-line text of at most 256 bytes. |
| `workspaces.<id>.read_peers` | Catalog, history, detail, and subscription reads. |
| `workspaces.<id>.continue_peers` | Continuation of an existing session. |
| `workspaces.<id>.create_peers` | Creation of a new session in this PC-registered workspace. |

Relative paths in `pi_host` resolve against the directory containing the
Gateway configuration file; absolute paths are used as given. This keeps the
new surface independent of the Gateway process working directory. Existing
`dsh_host.token_file` behavior is unchanged.

## Appended adapter argv (spawn mode)

In `spawn` mode the Gateway starts `spawn.command` with the operator's
`spawn.args` first, then appends the canonical `pi-rovewire serve` supervisor
arguments in exactly this order:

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

The bare `serve` subcommand and the optional Pi flags (`--pi-cli`,
`--pi-package`, `--provider`, `--model`, `--tools`) are supplied by the operator
in `spawn.args`; the Gateway does not add them. `spawn.args` must not contain any
supervisor-managed flag (`--address`, `--token-file`, `--instance-id`,
`--data-dir`, `--agent-dir`, `--session-dir`, `--workspaces-json`), written
either as `--flag value` or `--flag=value`; startup fails with `invalid_request`
if it does.

No token value, Gateway `secret_key`, or provider credential is ever placed in
the adapter argv. The adapter reads the token from `--token-file`, never reads a
Gateway config file, and writes diagnostics to stderr so stdout stays empty for
the Gateway readiness frame. The same invocation can be run by hand for
diagnostics (paths absolute in the emitted form):

```sh
pi-rovewire serve \
  --address 127.0.0.1:39107 \
  --token-file pi-host/token \
  --instance-id pi-workstation \
  --data-dir pi-host/data \
  --agent-dir pi-host/agent \
  --session-dir pi-host/sessions \
  --workspaces-json '[{"id":"project-a","title":"Project A","path":"/abs/workspaces/project-a","read_peers":["<endpoint-id>"],"continue_peers":["<endpoint-id>"],"create_peers":["<endpoint-id>"]}]' \
  --pi-cli pi-host/pi-cli.js
```

## Validation and secret handling

Startup fails with `invalid_request` when an enabled object has:

- a missing or malformed `instance_id`, workspace ID, workspace title, or workspace root;
- a non-loopback address, port zero, or an unreachable attach target;
- a missing, directory, or non-hex `token_file`;
- overlapping `data_dir`, `agent_dir`, or `session_dir`;
- two workspaces whose roots resolve to the same directory;
- `spawn` fields in attach mode, or a missing `spawn` block in spawn mode;
- an operator `spawn.args` entry that repeats a supervisor-managed serve flag;
- a spawn argument or environment name that carries a credential value.

Credential bytes belong in the token file or the inherited parent environment,
never in `CONFIG.json`. Unknown fields, including `token`, `api_key`, or other
secret-like names, are rejected by the existing `deny_unknown_fields` rule.
Secret-like spawn arguments and environment names are rejected even when the
object is disabled. Token-file path variables such as `PI_TOKEN_FILE` are
accepted because they are references, not values.

## Lifecycle

- **Disabled or absent**: no adapter connection, process spawn, attach attempt,
  or reconnect. Other Gateway configuration is unaffected.
- **Attach**: the supervisor verifies the loopback address is reachable before
  the Gateway announces readiness, then probes liveness for diagnostics. It
  neither owns nor stops the external process.
- **Spawn**: the supervisor starts the configured command with the appended
  supervisor arguments, the configured working directory, and environment
  additions, waits for the loopback address, and restarts the adapter after an
  unexpected exit. If shutdown begins while a replacement adapter is starting,
  the supervisor abandons the replacement immediately instead of waiting out the
  startup timeout. Adapter stdout is suppressed so it cannot corrupt the Gateway
  readiness frame; stderr remains visible.
- **Startup interrupt**: a Ctrl-C that arrives while the supervisor is still
  starting disposes the Gateway and drops the in-flight spawn, so a child started
  before readiness is not orphaned.
- **Shutdown**: the supervisor stops only a child it spawned. An attached,
  user-run adapter keeps running.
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
inertness, spawn and attach lifecycle, and the exact canonical argv a spawned
adapter receives. A dedicated fake adapter binary records its own `args_os()` to
a file, and the spawn test asserts the full vector — operator args followed by
the seven appended supervisor flags and the compact workspace JSON — while also
asserting that the token value, Gateway `secret_key`, and a provider credential
sentinel never appear and that no `--token`, `--secret-key`, `--api-key`, or
`--password` flag is passed. Disabled and attach paths spawn nothing and append
nothing; shutdown kills the owned child, while an external adapter survives.
Further tests cover path resolution, workspace title/root validation, distinct
directories, reserved-flag rejection, independent per-peer grants, unchanged
Hello capabilities, and the absence of any remote path that writes the
configuration.